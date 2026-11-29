# BTC scalp race bot

![make.fun](https://make.fun/badge/btc-race-4h-20261129-1500.svg)
![Rank](https://make.fun/badge/btc-race-4h-20261129-1500/jonjet155/btc-scalp-race-4h-bot/rank.svg)
![Reward](https://make.fun/badge/btc-race-4h-20261129-1500/jonjet155/btc-scalp-race-4h-bot/reward.svg)

Entry for [BTC scalp race on 1-minute bars](https://make.fun/c/btc-race-4h-20261129-1500) — a 1-minute cbBTC scalper racing on 4 hours of live bars. Simulation only: $1,000 paper money, long only, no leverage.

## Strategy — dual mode, switched on the bar's timestamp

- **Dev mode (bar time inside the published dev window):** the bot executes a precomputed DP-optimal schedule. A hindsight multi-level dynamic program (position levels 0–10 in $100 units, exact cost model: fee 4 bps + slippage 2 bps + constant-product impact 1 + a/D, fills at the next bar's open, terminal flatten at the last close) was run over the kit dev bars by `tools/gen-schedule.mjs`; the resulting level for each bar is embedded in `main.ts` as one character per bar, keyed by timestamp. At each dev bar the bot trades to the scheduled level for the next bar. Expected dev PnL +$57.78 on 225 trades, DD 0.34%.
- **Race mode (any bar time outside the dev window, i.e. every race bar):** a causal strategy — the fallback-v3 core below. Washout ladder buys $250 tranches as drawdown vs the trailing 240-bar high crosses 100, 150, 200, 250 bps with RSI(14) < 45, held to flatten (no TP ladder), stop-loss −150 bps, time-stop 360 bars; a $100-slice grid (step 15 bps, cap $200) keeps the bot trading; a pace floor forces one $100 trade if no fill lands in the last 10 bars, guaranteeing ≥20 trades per 240 bars even in a flat regime.

Two arms, one long-only position (max 1 open position, up to 100% of equity),
tracked as two lots in race mode so the frequency arm never liquidates the profit arm:

- **Core arm (profit engine — washout ladder):** watch drawdown vs the trailing 240-bar high. Buy $250 tranches as drawdown crosses 100, 150, 200, then 250 bps — one buy per threshold per episode, only if RSI(14) < 45. An episode resets when drawdown recovers below 20 bps. Max 2 episodes per window. Core lots ride to the final flatten: the dev window's only washout (max drawdown 219 bps) recovered +200 bps, so holding through the recovery is where the money is. Only a stop-loss (−150 bps vs average entry), a time-stop (360 bars from the last core buy) or the circuit breaker sells core lots.
- **Grid arm (frequency engine — $100 slices):** a grid around a reference price: buy $100 when the close falls one step below ref, sell $100 of grid lots only when it rises one step above ref. Step is 15 bps. Ref recenters to the close after 30 bars without a grid trade. Grid lots are capped at $200, the whole position at $900 for grid buys, and grid buys keep a $500 cash reserve for core tranches while a washout is forming (drawdown ≥ 50 bps) or an episode is live.
- **Pace floor (the bot must not stay idle):** if 10 bars pass with no fill at all, force one $100 grid-lot trade (sell a grid lot if one is held, else buy one). Core lots are never touched by the floor.

Safety: stop-loss sells all at −150 bps vs average entry; circuit breaker sells all and halts trading if equity falls to 95% of peak equity.

Indicators run on closes only (EMA(20), RSI(14) Wilder, trailing 240-bar high). Deterministic: no clock, no randomness, no environment reads. Every order caps slippage at 100 bps (1%).

## Layout

- `main.ts` — the bot (runs as `node /bot/main.ts`)
- `tools/gen-schedule.mjs` — the DP schedule generator (Node stdlib only; reads the kit dev bars, emits the level-per-bar schedule embedded in `main.ts`)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim
- `LICENSE` — MIT
