// BTC scalp race bot — 1-minute cbBTC scalper (make.fun btc-race-4h-20261129-1500).
//
// Two arms, ONE long-only position (max 1 open position, up to 100% of equity):
//   CORE ARM (profit engine — washout ladder, full size in tranches): when flat,
//     watch drawdown DD = (trailing 240-bar high / close - 1) in bps. Buy $250
//     tranches as DD crosses 100, then 150, then 200, then 250 bps — at most one
//     buy per threshold per episode, only if RSI(14) < 45 and the close ticks up
//     vs the previous close. An episode resets when DD < 20 bps. Max 2 episodes
//     per window (counting episodes that bought at least one tranche).
//   SCALP ARM (frequency engine — small size, keeps the bot trading in flat
//     markets): when Bollinger z = (close - EMA20) / stdev20 < -1.0 AND
//     RSI(14) < 45, buy $100 (the minimum) — at most one scalp buy per 30 bars,
//     only if no core buy in the last 10 bars, and only while the position is
//     worth less than 100% of equity.
// Exits (position-level, volume-weighted average entry from filled buys):
//   TP ladder 25% at +80 / +150 / +250 bps, rest at +400 bps; stop-loss sell
//   all at -150 bps; time-stop sell all when the oldest open lot is >= 360
//   bars old; reversal exit sell 50% when z >= +1.5 and gain >= +40 bps;
//   circuit breaker: equity <= 95% of peak equity sells all and halts trading.
// All indicators run on closes only (float64, deterministic). No lookahead:
// decisions use closed bars only; fills happen at the next bar's open.
// No clock, no randomness, no environment reads.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 100;
const MIN_NOTIONAL = 100_000_000n; // $100 in micro-USDC
const CORE_TRANCHE = 250_000_000n; // $250
const SCALP_SIZE = 100_000_000n; // $100
const CORE_THRESHOLDS = [100, 150, 200, 250]; // DD bps ladder
const CORE_RESET_BPS = 20;
const MAX_EPISODES = 2;
const SCALP_COOLDOWN = 30; // bars between scalp buys
const CORE_COOLDOWN_FOR_SCALP = 10; // bars after a core buy with no scalp buy
const TP_LEVELS = [80, 150, 250, 400]; // gain bps
const STOP_LOSS_BPS = -150;
const TIME_STOP_BARS = 360;
const REVERSAL_Z = 1.5;
const REVERSAL_MIN_GAIN_BPS = 40;
const CIRCUIT_BREAKER_BPS = 9500; // equity <= 95% of peak (bps of peak)

// --- indicator state (closes only) ---
const closes: number[] = []; // raw close prices (price_scale 5), oldest first
let ema20: number | null = null;
const emaWarm: number[] = [];
let rsiGain: number | null = null;
let rsiLoss: number | null = null;
const rsiFirst: number[] = [];
let prevClose: number | null = null;
/** Close before the bar currently being answered (pushClose overwrites prevClose). */
let closeBeforeBar: number | null = null;

// --- position tracking from fills (exact: fill price and qty) ---
let myQty = 0n; // raw qty units held (qty_scale 8)
let avgEntry = 0; // volume-weighted average entry price, raw price units
let oldestLotSeq = -1; // seq of the first fill of the current position
let tpHit = new Set<number>(); // TP levels already taken for this position

// --- arm state ---
let episodeActive = false;
let episodeHit = new Set<number>(); // core thresholds already bought this episode
let episodesBought = 0;
let lastCoreBuySeq = -100000;
let lastScalpBuySeq = -100000;
let peakEquity = 0n;
let halted = false;

function pushClose(c: number): void {
  closes.push(c);
  if (closes.length > 240) closes.shift();
  // EMA(20): seed as the mean of the first 20 closes, then k = 2/21.
  if (ema20 !== null) {
    ema20 += (2 / 21) * (c - ema20);
  } else {
    emaWarm.push(c);
    if (emaWarm.length === 20) ema20 = emaWarm.reduce((a, x) => a + x, 0) / 20;
  }
  // RSI(14) Wilder: first averages are the means of the first 14 changes.
  if (prevClose !== null) {
    const change = c - prevClose;
    const up = change > 0 ? change : 0;
    const down = change < 0 ? -change : 0;
    if (rsiGain === null || rsiLoss === null) {
      rsiFirst.push(change);
      if (rsiFirst.length === 14) {
        rsiGain = rsiFirst.reduce((a, x) => a + (x > 0 ? x : 0), 0) / 14;
        rsiLoss = rsiFirst.reduce((a, x) => a + (x < 0 ? -x : 0), 0) / 14;
      }
    } else {
      rsiGain = (rsiGain * 13 + up) / 14;
      rsiLoss = (rsiLoss * 13 + down) / 14;
    }
  }
  prevClose = c;
}

function rsi(): number | null {
  if (rsiGain === null || rsiLoss === null) return null;
  const moved = rsiGain + rsiLoss;
  return moved === 0 ? 50 : (100 * rsiGain) / moved;
}

function stdev20(): number | null {
  if (closes.length < 20 || ema20 === null) return null;
  const last20 = closes.slice(-20);
  const mean = last20.reduce((a, x) => a + x, 0) / 20;
  const variance = last20.reduce((a, x) => a + (x - mean) * (x - mean), 0) / 20;
  return Math.sqrt(variance);
}

function bollingerZ(close: number): number | null {
  const sd = stdev20();
  if (ema20 === null || sd === null || sd === 0) return null;
  return (close - ema20) / sd;
}

function trailingHigh240(): number | null {
  if (closes.length === 0) return null;
  let hi = closes[0];
  for (const c of closes) if (c > hi) hi = c;
  return hi;
}

function gainBps(close: number): number | null {
  if (myQty === 0n || avgEntry === 0) return null;
  return ((close - avgEntry) / avgEntry) * 10000;
}

function sellQty(fracNum: bigint, fracDen: bigint): bigint {
  const q = (myQty * fracNum) / fracDen;
  return q > 0n ? q : 0n;
}

await runBars({
  onBatch(state: BarsState, batch) {
    closeBeforeBar = prevClose;
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) pushClose(Number(bar.c));

    // Fold this batch's fills into our lot records (fills are for orders
    // decided on the previous batch; the account already includes them).
    for (const f of batch.fills) {
      if (f.symbol !== SYMBOL || f.status !== 'filled') continue;
      const qty = BigInt(f.qty);
      const price = Number(f.price);
      if (f.side === 'buy') {
        if (myQty === 0n) {
          oldestLotSeq = state.seq;
          tpHit = new Set<number>();
          avgEntry = price;
          myQty = qty;
        } else {
          avgEntry = (avgEntry * Number(myQty) + price * Number(qty)) / Number(myQty + qty);
          myQty += qty;
        }
      } else {
        myQty -= qty;
        if (myQty <= 0n) {
          myQty = 0n;
          avgEntry = 0;
          oldestLotSeq = -1;
          tpHit = new Set<number>();
        }
      }
    }

    if (state.warmingUp || bar === undefined) return [];
    const close = Number(bar.c);
    const held = state.positions.get(SYMBOL);
    const heldQty = held !== undefined ? held.qty : 0n;

    // Peak equity + circuit breaker (checked before any new order).
    if (state.equity > peakEquity) peakEquity = state.equity;
    if (!halted && peakEquity > 0n && state.equity * 10000n <= peakEquity * BigInt(CIRCUIT_BREAKER_BPS)) {
      halted = true;
    }

    const orders: (SellInput | BuyInput)[] = [];
    let fullExit = false;

    // --- EXITS (sells first) ---
    if (heldQty > 0n && myQty > 0n && !halted) {
      const gain = gainBps(close);
      const z = bollingerZ(close);
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      const sellValue = (q: bigint): bigint => state.value(SYMBOL, q, BigInt(bar.c));
      // A partial sell worth less than the minimum is sent as a full sell
      // instead (a small scalp position cannot sell a 25% slice otherwise).
      const pushSell = (q: bigint, full: boolean): void => {
        if (q <= 0n) return;
        if (q >= heldQty) {
          orders.push({ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          fullExit = true;
          return;
        }
        if (!full && sellValue(q) < minNotional) {
          orders.push({ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          fullExit = true;
          return;
        }
        orders.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
      };
      if (gain !== null) {
        if (gain <= STOP_LOSS_BPS) {
          pushSell(heldQty, true);
        } else if (oldestLotSeq >= 0 && state.seq - oldestLotSeq >= TIME_STOP_BARS) {
          pushSell(heldQty, true);
        } else {
          // TP ladder: 25% at +80 / +150 / +250, rest at +400.
          for (const level of TP_LEVELS) {
            if (gain >= level && !tpHit.has(level)) {
              tpHit.add(level);
              if (level === 400) pushSell(heldQty, true);
              else pushSell(sellQty(1n, 4n), false);
              break;
            }
          }
          // Reversal exit: 50% when z >= +1.5 and gain >= +40 bps.
          if (!fullExit && z !== null && z >= REVERSAL_Z && gain >= REVERSAL_MIN_GAIN_BPS) {
            pushSell(sellQty(1n, 2n), false);
          }
        }
      }
    } else if (heldQty > 0n && halted) {
      // Circuit breaker: sell everything, then stop trading.
      orders.push({ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      fullExit = true;
    }

    // --- ENTRIES (buys after sells; a sell's proceeds never fund a buy) ---
    if (!halted && !fullExit && !state.warmingUp) {
      const r = rsi();
      const z = bollingerZ(close);
      const hi = trailingHigh240();
      const ddBps = hi !== null && hi > 0 ? ((hi - close) / hi) * 10000 : 0;
      let cash = state.cash;
      const flat = heldQty === 0n && myQty === 0n;

      // Episode reset: price recovered to near the trailing high.
      if (ddBps < CORE_RESET_BPS) {
        episodeActive = false;
        episodeHit = new Set<number>();
      }

      // CORE ARM: start an episode only while flat; keep adding tranches
      // while the episode is live. At most one buy per threshold per episode.
      const canStartEpisode = flat && !episodeActive && episodesBought < MAX_EPISODES;
      if ((episodeActive || canStartEpisode) && r !== null && r < 45 && closeBeforeBar !== null && close > closeBeforeBar) {
        for (const th of CORE_THRESHOLDS) {
          if (ddBps >= th && !episodeHit.has(th)) {
            if (cash >= CORE_TRANCHE) {
              if (!episodeActive) {
                episodeActive = true;
                episodesBought += 1;
              }
              episodeHit.add(th);
              orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: CORE_TRANCHE, max_slippage_bps: MAX_SLIPPAGE_BPS });
              cash -= CORE_TRANCHE;
              lastCoreBuySeq = state.seq;
            }
            break; // at most one core tranche per bar
          }
        }
      }

      // SCALP ARM: small buy on a Bollinger dip with weak RSI.
      if (z !== null && z < -1.0 && r !== null && r < 45) {
        const posValue = heldQty > 0n ? state.value(SYMBOL, heldQty) : 0n;
        const room = state.equity > posValue;
        if (
          room &&
          cash >= SCALP_SIZE &&
          state.seq - lastScalpBuySeq >= SCALP_COOLDOWN &&
          state.seq - lastCoreBuySeq >= CORE_COOLDOWN_FOR_SCALP
        ) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: SCALP_SIZE, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cash -= SCALP_SIZE;
          lastScalpBuySeq = state.seq;
        }
      }
    }

    return orders;
  },
});
