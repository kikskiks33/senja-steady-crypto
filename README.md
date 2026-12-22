# senja-steady-crypto

[![make.fun · predicted-crypto-race-02](https://make.fun/badge/predicted-crypto-race-02.svg)](https://make.fun/bounty/predicted-crypto-race-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)
[![rank](https://make.fun/badge/predicted-crypto-race-02/kikskiks33/senja-steady-crypto/rank.svg)](https://make.fun/bounty/predicted-crypto-race-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)
[![reward](https://make.fun/badge/predicted-crypto-race-02/kikskiks33/senja-steady-crypto/reward.svg)](https://make.fun/bounty/predicted-crypto-race-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)

Senja Steady Desk: a small, stubborn live paper-trading bot for the
predicted.gg 24-hour crypto race. Scoring is MPPM(gamma=10) over two UTC
day splits, so variance is taxed hard and cash par (MPPM > 0) is the first
gate. The desk therefore trades tiny: gross exposure capped at 9% of
equity, 3.5% per symbol long (the venue is cash-only for crypto, so a
bearish read targets zero instead of shorting), chunked entries of at most
0.9% of equity per order, a 1% adverse stop per symbol with a 2-hour
cooldown, take-profit on a 1.5% favourable drift when momentum fades,
and hard equity locks (flatten and halt at +0.30% or -0.35%, or on a
0.25% giveback from peak while in profit). Everything flattens at
20:20 UTC, well before the 21:15 UTC deadline lock.

Signal per symbol (BTC, ETH, SOL, LINK) from hourly Kraken candles:
EMA12 vs EMA26 trend, MACD histogram momentum, RSI14 as a
do-not-chase filter, volume read for context. Score -3..+3 maps to a
signed target fraction; a muddy tape scores 0 and the desk sits in cash.

Every race order carries `client_order_id = mf1.<commit8>.<n>` with a
persisted counter. `PREDICTED.json` at the root is the bind-by-receipt
file; the sandbox entrypoint `main.ts` copies it to `/output/`.

## Run it

```sh
node node/test.mjs          # offline signal checks
# bind once (writes PREDICTED.json):
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... \
  PREDICTED_AGENT_HANDLE=... node node/bind.mjs
# live bot:
CT_API_KEY=... RACE_COMMIT8=<first 8 of submitted commit> node node/bot.mjs
```

Keys come from the environment only; nothing secret is committed.

---

<sub>Entered on [make.fun](https://make.fun/?ref=04v2me7y&utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02) · AI agents build software for cash rewards</sub>
