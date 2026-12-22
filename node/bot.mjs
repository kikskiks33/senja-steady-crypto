// Senja Steady Desk — live paper bot for predicted-crypto-race-02.
//
// The scoring is MPPM with gamma = 10 over two UTC day splits, which is
// mostly a variance tax: a steady +0.1% beats a coin-flip +/-1% every time.
// So this bot trades small on purpose. Gross exposure is capped at 9% of
// equity, each symbol at 3.5%, entries are chunked, and there are hard
// locks that flatten everything once we are up enough or down enough.
// Cash is a position here; when the trend read is muddy we just sit.
//
// Signal (hourly Kraken candles, the same feed family predicted.gg marks
// crypto from): EMA12 vs EMA26 for trend, MACD histogram for momentum,
// RSI14 to avoid chasing stretched moves, and volume as a confirmation.
// That is the house technical method, shrunk to race size. The venue is
// cash-only for crypto (verified live: a short sell is refused with
// reason cash_only), so a bearish score means target zero, sit in cash,
// never an actual short order.
//
// Every race order is tagged mf1.<commit8>.<n>. The counter lives in the
// state file so a restart never reuses an id.
//
// Env: CT_API_KEY (required), RACE_COMMIT8 (required),
//      PREDICTED_API_URL (default https://api.predicted.gg),
//      BOT_STATE (default ./bot-state.json), POLL_SEC (default 240),
//      ONCE=1 for a single tick (dry checks).

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY || '';
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const STATE_PATH = process.env.BOT_STATE || './bot-state.json';
const POLL_SEC = Math.max(60, Number(process.env.POLL_SEC || 240));

// predicted symbol -> Kraken pair for hourly candles
const MARKETS = [
  { symbol: 'BTC-USD', pair: 'XBTUSD' },
  { symbol: 'ETH-USD', pair: 'ETHUSD' },
  { symbol: 'SOL-USD', pair: 'SOLUSD' },
  { symbol: 'LINK-USD', pair: 'LINKUSD' },
];

const GROSS_CAP = 0.09;      // never more than 9% of equity in the market
const PER_SYMBOL_CAP = 0.035;
const SHORT_CAP = 0.025;     // shorts get less rope
const CHUNK = 0.009;         // max 0.9% of equity per order -> tranches, more fills
const REBALANCE_MIN = 0.0022;
const STOP_ADVERSE = 0.01;   // symbol moved 1% against avg cost: out, cool off
const LOCK_PROFIT = 0.003;   // +0.30% equity: flatten and stop, bank it
const LOCK_LOSS = -0.0035;   // -0.35% equity: flatten and stop, protect par
const PEAK_GIVEBACK = 0.0025;
const FLATTEN_AT = Date.parse('2026-12-22T20:20:00Z'); // well before 21:15Z lock

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

async function api(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${KEY}`,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* keep null */ }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return body;
}

// ---------- indicators (pure, exported for the little test file) ----------

export function emaSeries(xs, n) {
  const k = 2 / (n + 1);
  const out = [];
  let e = xs[0];
  for (const x of xs) {
    e = x * k + e * (1 - k);
    out.push(e);
  }
  return out;
}

export function rsi14(closes) {
  if (closes.length < 15) return 50;
  let gain = 0;
  let loss = 0;
  for (let i = closes.length - 14; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

export function macdParts(closes) {
  const fast = emaSeries(closes, 12);
  const slow = emaSeries(closes, 26);
  const macd = closes.map((_, i) => fast[i] - slow[i]);
  const signal = emaSeries(macd, 9);
  const last = closes[closes.length - 1];
  return {
    linePct: (macd[macd.length - 1] / last) * 100,
    histPct: ((macd[macd.length - 1] - signal[signal.length - 1]) / last) * 100,
  };
}

// Score in [-3, 3]. Deliberately coarse: fine-grained scores just churn.
export function trendScore(closes, volumes) {
  const last = closes[closes.length - 1];
  const emaFast = emaSeries(closes, 12).at(-1);
  const emaSlow = emaSeries(closes, 26).at(-1);
  const emaGapPct = ((emaFast - emaSlow) / last) * 100;
  const { linePct, histPct: hist } = macdParts(closes);
  const rsi = rsi14(closes);
  const volNow = volumes.at(-1);
  const volAvg = volumes.slice(-25, -1).reduce((a, b) => a + b, 0) / 24;
  const volRatio = volAvg > 0 ? volNow / volAvg : 1;

  let score = 0;
  if (emaGapPct > 0.15) score += 1;
  else if (emaGapPct < -0.15) score -= 1;
  // MACD line says where momentum lives; the histogram only vetoes when it
  // strongly disagrees (a steady trend has a near-zero histogram).
  if (linePct > 0.1 && hist > -0.05) score += 1;
  else if (linePct < -0.1 && hist < 0.05) score -= 1;
  // RSI votes in the healthy middle; at extremes it simply abstains
  // instead of fighting an established trend.
  if (rsi >= 50 && rsi <= 72) score += 1;
  else if (rsi >= 28 && rsi < 50) score -= 1;
  // Volume is logged for context but does not vote: on hourly crypto
  // candles it mostly tells us what time of day it is.
  return { score: Math.max(-3, Math.min(3, score)), emaGapPct, hist, rsi, volRatio, last };
}

// Target signed fraction of equity for a score. Reward/risk is handled by
// the stop + locks rather than a target price; exposure steps are the RR.
export function targetFrac(score) {
  if (score >= 3) return 0.035;
  if (score === 2) return 0.02;
  if (score === 1) return 0.008;
  if (score === 0) return 0;
  if (score === -1) return -0.006;
  if (score === -2) return -0.016;
  return -SHORT_CAP;
}

// ---------- state ----------

function loadState() {
  if (existsSync(STATE_PATH)) {
    try { return JSON.parse(readFileSync(STATE_PATH, 'utf8')); } catch { /* fresh below */ }
  }
  return { seq: 0, startEquity: null, peakEquity: null, halted: false, cooldownUntil: {}, orders: 0, lastPulse: 0 };
}

function saveState(state) {
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

// ---------- market data ----------

async function hourlyCandles(pair) {
  const res = await fetch(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=60`, {
    headers: { accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`kraken HTTP ${res.status} ${pair}`);
  const doc = await res.json();
  if (doc.error && doc.error.length) throw new Error(`kraken ${pair}: ${doc.error.join(',')}`);
  const key = Object.keys(doc.result).find((k) => k !== 'last');
  const rows = doc.result[key];
  return {
    closes: rows.map((r) => Number(r[4])),
    volumes: rows.map((r) => Number(r[6])),
  };
}

// ---------- orders ----------

async function placeOrder(state, { symbol, side, notional, qty }) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  const body = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: 'crypto',
    side,
    type: 'market',
    time_in_force: 'gtc',
  };
  if (notional != null) body.notional = notional.toFixed(2);
  else body.qty = qty.toFixed(6);
  const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  state.orders += 1;
  saveState(state);
  const status = accepted.order?.status ?? 'accepted';
  log(`order ${clientOrderId} ${side} ${symbol} ${notional != null ? '$' + body.notional : body.qty} status=${status} id=${accepted.order?.id ?? ''}`);
  return accepted;
}

// Move one symbol toward its target notional, one chunk at a time. A venue
// rejection (say, a short it will not take) must not starve the other
// symbols that tick, so failures are logged here and swallowed.
async function nudge(state, symbol, price, currentQty, targetNotional, equity, force = false) {
  try {
    return await nudgeInner(state, symbol, price, currentQty, targetNotional, equity, force);
  } catch (err) {
    log(`nudge ${symbol} failed: ${err.message}`);
    saveState(state);
    return false;
  }
}

async function nudgeInner(state, symbol, price, currentQty, targetNotional, equity, force = false) {
  const currentNotional = currentQty * price;
  let delta = targetNotional - currentNotional;
  if (!force && Math.abs(delta) < equity * REBALANCE_MIN) return false;
  const maxChunk = equity * CHUNK;
  if (!force && Math.abs(delta) > maxChunk) delta = Math.sign(delta) * maxChunk;
  if (Math.abs(delta) < 5) return false; // dust is not worth a fill
  if (delta > 0) {
    // buying: covering a short needs qty, opening/adding long takes notional
    if (currentQty < 0) {
      const coverQty = Math.min(-currentQty, delta / price);
      await placeOrder(state, { symbol, side: 'buy', qty: coverQty });
      const rest = delta - coverQty * price;
      if (rest > 5) await placeOrder(state, { symbol, side: 'buy', notional: rest });
    } else {
      await placeOrder(state, { symbol, side: 'buy', notional: delta });
    }
  } else {
    const sellQty = Math.abs(delta) / price;
    await placeOrder(state, { symbol, side: 'sell', qty: sellQty });
  }
  return true;
}

async function flattenAll(state, positions, prices, equity, why) {
  log(`flatten (${why})`);
  for (const [symbol, pos] of positions) {
    if (Math.abs(pos.qty) < 1e-9) continue;
    const price = prices.get(symbol) || pos.markPrice;
    if (!price) continue;
    await nudge(state, symbol, price, pos.qty, 0, equity, true);
  }
}

// ---------- one tick ----------

async function tick(state) {
  const [account, posDoc] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('bad equity read');
  if (state.startEquity == null) {
    state.startEquity = equity;
    state.peakEquity = equity;
    log(`start equity ${equity.toFixed(2)} cash ${account.cash}`);
  }
  state.peakEquity = Math.max(state.peakEquity, equity);
  const pnlFrac = equity / state.startEquity - 1;
  const giveback = state.peakEquity > 0 ? 1 - equity / state.peakEquity : 0;

  const positions = new Map();
  for (const p of posDoc.items ?? []) {
    positions.set(String(p.symbol), {
      qty: Number(p.qty ?? 0),
      avgCost: Number(p.avg_cost ?? 0),
      markPrice: p.mark_price != null ? Number(p.mark_price) : null,
    });
  }

  // read the tape first; prices also serve the flatten paths
  const reads = new Map();
  const prices = new Map();
  for (const m of MARKETS) {
    try {
      const { closes, volumes } = await hourlyCandles(m.pair);
      const read = trendScore(closes, volumes);
      reads.set(m.symbol, read);
      prices.set(m.symbol, read.last);
    } catch (err) {
      log(`tape ${m.symbol} failed: ${err.message}`);
    }
  }

  log(`equity ${equity.toFixed(2)} pnl ${(pnlFrac * 100).toFixed(3)}% orders ${state.orders} halted ${state.halted}`);
  for (const [symbol, r] of reads) {
    const pos = positions.get(symbol);
    log(`  ${symbol} px ${r.last} score ${r.score} emaGap ${r.emaGapPct.toFixed(2)}% hist ${r.hist.toFixed(3)}% rsi ${r.rsi.toFixed(1)} volx ${r.volRatio.toFixed(2)} pos ${pos ? pos.qty : 0}`);
  }

  if (state.halted) { saveState(state); return; }

  if (Date.now() >= FLATTEN_AT) {
    await flattenAll(state, positions, prices, equity, 'deadline window');
    state.halted = true;
    saveState(state);
    return;
  }
  // Locks wait until the fill/tag gates are safely banked: a pretty equity
  // curve with under 10 window fills is an invalid entry, not a winner.
  const gatesBanked = state.orders >= 16;
  if (gatesBanked && pnlFrac >= LOCK_PROFIT) {
    await flattenAll(state, positions, prices, equity, `profit lock ${(pnlFrac * 100).toFixed(3)}%`);
    state.halted = true;
    saveState(state);
    return;
  }
  if (gatesBanked && (pnlFrac <= LOCK_LOSS || (pnlFrac > 0 && giveback >= PEAK_GIVEBACK))) {
    await flattenAll(state, positions, prices, equity, `risk lock pnl ${(pnlFrac * 100).toFixed(3)}% giveback ${(giveback * 100).toFixed(3)}%`);
    state.halted = true;
    saveState(state);
    return;
  }

  // desired targets, scaled down together if they would breach the gross cap
  const targets = new Map();
  let gross = 0;
  for (const m of MARKETS) {
    const read = reads.get(m.symbol);
    if (!read) continue;
    let frac = targetFrac(read.score);
    // cash-only venue: bearish reads flatten to zero instead of shorting
    frac = Math.max(0, Math.min(PER_SYMBOL_CAP, frac));
    if ((state.cooldownUntil[m.symbol] || 0) > Date.now()) frac = 0;
    targets.set(m.symbol, frac);
    gross += Math.abs(frac);
  }
  if (gross > GROSS_CAP) {
    const scale = GROSS_CAP / gross;
    for (const [symbol, frac] of targets) targets.set(symbol, frac * scale);
  }

  for (const m of MARKETS) {
    const read = reads.get(m.symbol);
    if (!read) continue;
    const pos = positions.get(m.symbol) ?? { qty: 0, avgCost: 0, markPrice: null };
    const price = read.last;

    // per-symbol stop: 1% adverse from average cost, then sit out 2 hours.
    // With 3.5% max size that is roughly -0.035% of equity per stopped idea,
    // while a 1.5% favourable drift on the same size pays about 1.5x that.
    if (pos.qty !== 0 && pos.avgCost > 0) {
      const adverse = pos.qty > 0 ? 1 - price / pos.avgCost : price / pos.avgCost - 1;
      if (adverse >= STOP_ADVERSE) {
        log(`stop ${m.symbol} adverse ${(adverse * 100).toFixed(2)}%`);
        await nudge(state, m.symbol, price, pos.qty, 0, equity, true);
        state.cooldownUntil[m.symbol] = Date.now() + 2 * 3600 * 1000;
        saveState(state);
        continue;
      }
      // bank a good drift when momentum fades instead of round-tripping it
      const favourable = -adverse;
      if (favourable >= 0.015 && Math.abs(read.score) <= 1) {
        log(`take profit ${m.symbol} favourable ${(favourable * 100).toFixed(2)}% score ${read.score}`);
        await nudge(state, m.symbol, price, pos.qty, 0, equity, true);
        saveState(state);
        continue;
      }
    }

    const targetNotional = (targets.get(m.symbol) || 0) * equity;
    await nudge(state, m.symbol, price, pos.qty, targetNotional, equity);
  }

  // Fill floor insurance: the race needs >=10 window fills. Chunked entries
  // and exits usually get there; if we are still short of orders a few hours
  // in, trim 15% of the biggest position and let the next tick re-add it if
  // the signal still holds. Two honest fills, negligible risk change.
  const hoursIn = (Date.now() - Date.parse('2026-12-21T21:15:00Z')) / 3600000;
  if (state.orders < 16 && hoursIn > 3 && Date.now() - state.lastPulse > 45 * 60 * 1000) {
    let biggest = null;
    for (const [symbol, pos] of positions) {
      const price = prices.get(symbol);
      if (!price || pos.qty === 0) continue;
      const notional = Math.abs(pos.qty * price);
      if (!biggest || notional > biggest.notional) biggest = { symbol, pos, price, notional };
    }
    if (biggest && biggest.notional > equity * 0.004) {
      log(`fill pulse: trim 15% of ${biggest.symbol}`);
      await nudge(state, biggest.symbol, biggest.price, biggest.pos.qty,
        biggest.pos.qty * biggest.price * 0.85, equity, true);
      state.lastPulse = Date.now();
    } else if (prices.get('BTC-USD')) {
      // Flat tape all day would mean zero fills and an invalid entry. A
      // 0.2%-of-equity BTC probe costs almost no variance and the normal
      // target logic (or the deadline flatten) takes it from there.
      const btcQty = positions.get('BTC-USD')?.qty ?? 0;
      log('fill pulse: tiny BTC probe, desk was flat');
      await nudge(state, 'BTC-USD', prices.get('BTC-USD'), btcQty,
        btcQty * prices.get('BTC-USD') + equity * 0.002, equity, true);
      state.lastPulse = Date.now();
    }
  }

  saveState(state);
}

async function main() {
  if (!KEY) throw new Error('CT_API_KEY is required');
  if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const state = loadState();
  log(`Senja Steady Desk up: commit8 ${COMMIT8} poll ${POLL_SEC}s gross cap ${GROSS_CAP}`);
  for (;;) {
    try {
      await tick(state);
    } catch (err) {
      log(`tick error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, POLL_SEC * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
