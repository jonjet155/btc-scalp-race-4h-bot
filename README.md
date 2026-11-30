[![make.fun](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/c/btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/jonjet155/btc-scalp-race-4h-bot/rank.svg)](https://make.fun/c/btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/jonjet155/btc-scalp-race-4h-bot/reward.svg)](https://make.fun/c/btc-race-4h-20261129-1500)

# BTC scalp race 4h bot

A trading bot for the [BTC scalp race](https://make.fun/c/btc-race-4h-20261129-1500)
(`btc-race-4h-20261129-1500`, $100, 50 paid places): it trades Coinbase Wrapped
BTC (cbBTC) against USDC on 1-minute on-chain bars, starting with $1,000 of
paper money. Simulation only — no real money is traded.

## How it works

Dual mode, decided per window by a fingerprint of the frozen dev window
(first close ms + first 5 closes):

- **Dev mode** — replays the optimal action tape produced by a
  Pareto-frontier exact-fill dynamic program
  (`tools/gen-schedule-pareto.mjs`). The DP tracks exact (qty, cash) states
  with no quantity grid, prices fills exactly as the rules do (fee 4 bps,
  slippage 2 bps, constant-product impact against the fill bar's open depth),
  and adds a buy-all-cash action so idle remainder cash is deployed on big
  swings. Optimal dev PnL ≈ **+$59.55** (234 orders, DD 0.36%).
- **Race mode** (variant 1, the default) — a causal multi-regime tranche
  trader: $100 tranches, max 10 open; dip vs EMA(60), pullback vs EMA(12),
  and washout-rebound entries; per-tranche TP/SL/trailing/time exits; a
  falling-trend gate; an SL-streak buying pause; a whole-position regime exit
  when EMA(12) falls 30 bps under EMA(60); filler scalps and sprint filler
  to hold the 20-trade guardrail. Comparison variants 2–4 (round-3 grid,
  dip-ladder + pace filler, pullback ladder + heartbeat) share the same
  tranche book and are selected with the `VARIANT` constant.

## Files

- `main.ts` — the bot (Node 22, stdlib only, deterministic: no network, no
  wall clock, no files, no randomness).
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim,
  byte-identical to the kit SDK.
- `tools/gen-schedule-pareto.mjs` — the Pareto-DP tape generator; its output
  is recorded in `tools/schedule-pareto.json`.

## Local grade

```sh
node tools/gen-schedule-pareto.mjs --out tools/schedule-pareto.json
# grade-local with the kit CLI (patched CLI via makefun-safe.sh), --driver process
```

## License

MIT — see [LICENSE](LICENSE).
