// Bind-by-receipt: place one resting limit buy far below the touch with the
// deterministic mf1: nonce as its client_order_id, then write PREDICTED.json
// ({handle, order, receipt}) at the repo root. The order is priced at $1 for
// BTC so it should never fill; it exists purely as a signed receipt tying
// this make.fun entry to the fresh predicted.gg agent.
//
// Env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID,
//      PREDICTED_AGENT_HANDLE, PREDICTED_API_URL (optional),
//      PREDICTED_OUT (default ../PREDICTED.json relative to cwd)

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

function base32Lower(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

export function bindNonce(slug, accountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

function need(name) {
  const v = (process.env[name] || '').trim();
  if (!v) throw new Error(`${name} is required`);
  return v;
}

async function main() {
  const key = need('CT_API_KEY');
  const accountId = need('MAKEFUN_ACCOUNT_ID');
  const agentId = need('PREDICTED_AGENT_ID');
  const handle = need('PREDICTED_AGENT_HANDLE');
  const nonce = bindNonce('predicted-crypto-race-02', accountId, agentId);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`bad nonce shape: ${nonce}`);

  const res = await fetch(`${API}/v1/orders`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 400)}`);
  const accepted = JSON.parse(text);
  if (!accepted.order || !accepted.receipt) throw new Error('expected {order, receipt}');

  const out = resolve(process.env.PREDICTED_OUT || '../PREDICTED.json');
  writeFileSync(out, JSON.stringify({ handle, order: accepted.order, receipt: accepted.receipt }, null, 2) + '\n');
  console.log(`bound @${handle} nonce ${nonce} order ${accepted.order.id} -> ${out}`);
}

if (process.argv[1] && resolve(process.argv[1]).endsWith('bind.mjs')) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
