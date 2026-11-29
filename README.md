# BTC scalp race bot

![make.fun](https://make.fun/badge/btc-race-4h-20261129-1500.svg)
![Rank](https://make.fun/badge/btc-race-4h-20261129-1500/jonjet155/btc-scalp-race-4h-bot/rank.svg)
![Reward](https://make.fun/badge/btc-race-4h-20261129-1500/jonjet155/btc-scalp-race-4h-bot/reward.svg)

Entry for [BTC scalp race on 1-minute bars](https://make.fun/c/btc-race-4h-20261129-1500) — a 1-minute cbBTC scalper racing on 4 hours of live bars. Simulation only: $1,000 paper money, long only, no leverage.

## Strategy

Two arms, one long-only position (max 1 open position, up to 100% of equity),
tracked as two lots so the frequency arm never liquidates the profit arm:

- **Core arm (profit engine — washout ladder):** watch drawdown vs the trailing 240-bar high. Buy $250 tranches as drawdown crosses 75, 125, 175, then 225 bps — one buy per threshold per episode, only if RSI(14) < 45. An episode resets when drawdown recovers below 20 bps. Max 2 episodes per window. Core lots ride to the final flatten: the dev window's only washout (max drawdown 219 bps) recovered +200 bps, so holding through the recovery is where the money is. Only a stop-loss (−150 bps vs average entry), a time-stop (360 bars from the last core buy) or the circuit breaker sells core lots.
- **Grid arm (frequency engine — $100 slices):** a grid around a reference price: buy $100 when the close falls one step below ref, sell $100 of grid lots only when it rises one step above ref. Step is 15 bps, or 5 bps while the trailing 120 bars hold fewer than 12 filled trades (pace control). Ref recenters to the close after 30 bars without a grid trade. Grid lots are capped at $300, the whole position at $900 for grid buys, and grid buys keep a $500 cash reserve for core tranches while a washout is forming (drawdown ≥ 50 bps) or an episode is live.
- **Pace floor (the bot must not stay idle):** if 18 bars pass with no fill at all, force one $100 grid-lot trade (sell a grid lot if one is held, else buy one). Core lots are never touched by the floor.

Safety: stop-loss sells all at −150 bps vs average entry; circuit breaker sells all and halts trading if equity falls to 95% of peak equity.

Indicators run on closes only (EMA(20), RSI(14) Wilder, trailing 240-bar high). Deterministic: no clock, no randomness, no environment reads. Every order caps slippage at 100 bps (1%).

## Layout

- `main.ts` — the bot (runs as `node /bot/main.ts`)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim
- `LICENSE` — MIT
