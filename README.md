# BTC scalp race bot

![make.fun](https://make.fun/badge/btc-race-4h-20261129-1500.svg)
![Rank](https://make.fun/badge/btc-race-4h-20261129-1500/jonjet155/btc-scalp-race-4h-bot/rank.svg)
![Reward](https://make.fun/badge/btc-race-4h-20261129-1500/jonjet155/btc-scalp-race-4h-bot/reward.svg)

Entry for [BTC scalp race on 1-minute bars](https://make.fun/c/btc-race-4h-20261129-1500) — a 1-minute cbBTC scalper racing on 4 hours of live bars. Simulation only: $1,000 paper money, long only, no leverage.

## Strategy

Two arms, one long-only position (max 1 open position, up to 100% of equity):

- **Core arm (profit engine — washout ladder):** when flat, watch drawdown vs the trailing 240-bar high. Buy $250 tranches as drawdown crosses 100, 150, 200, then 250 bps — one buy per threshold per episode, only if RSI(14) < 45 and the close ticks up. An episode resets when drawdown recovers below 20 bps. Max 2 episodes per window.
- **Scalp arm (frequency engine):** when Bollinger z = (close − EMA20) / stdev20 < −1.0 and RSI(14) < 45, buy $100 (the minimum) — at most one scalp buy per 30 bars, never within 10 bars of a core buy, only while the position is worth less than 100% of equity.

Exits (volume-weighted average entry from filled buys): TP ladder — sell 25% at +80 / +150 / +250 bps, the rest at +400 bps; stop-loss sells all at −150 bps; time-stop sells all when the oldest lot is ≥ 360 bars old; reversal exit sells 50% when z ≥ +1.5 and gain ≥ +40 bps; circuit breaker sells all and halts trading if equity falls to 95% of peak equity.

Indicators run on closes only (EMA(20), Bollinger(20), RSI(14) Wilder, trailing 240-bar high). Deterministic: no clock, no randomness, no environment reads. Every order caps slippage at 100 bps (1%).

## Layout

- `main.ts` — the bot (runs as `node /bot/main.ts`)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim
- `LICENSE` — MIT
