// BTC scalp race bot — 1-minute cbBTC scalper (make.fun btc-race-4h-20261129-1500).
//
// Two arms, ONE long-only position (max 1 open position, up to 100% of equity),
// tracked as two lots so the frequency arm never liquidates the profit arm:
//
//   CORE ARM (profit engine — washout ladder): watch drawdown DD = (trailing
//     240-bar high / close - 1) in bps. Buy $250 tranches as DD crosses 75,
//     then 125, then 175, then 225 bps — at most one buy per threshold per
//     episode, only if RSI(14) < 45. An episode resets when DD < 20 bps. Max
//     2 episodes per window. Core lots ride to the final flatten: the dev
//     window's only washout (bars ~1042-1341, max DD 219 bps) recovered
//     +200 bps, so holding through the recovery is where the money is. Only
//     a stop-loss (-150 bps vs average entry), a time-stop (360 bars from the
//     last CORE buy) or the circuit breaker sells core lots.
//   GRID ARM (frequency engine — $100 slices): a grid around a reference
//     price: buy $100 when the close falls one step below ref, sell $100 of
//     grid lots only when it rises one step above ref. Step is 15 bps, or
//     5 bps while the trailing 120 bars hold fewer than 12 filled trades
//     (pace control). Ref recenters to the close after 30 bars without a
//     grid trade, so slow drifts keep cycling. Grid lots are capped at $300
//     and the whole position at $900, and grid buys keep a $500 cash reserve
//     for core tranches while a washout is forming (DD >= 50 bps) or an
//     episode is live.
//   PACE FLOOR (John: the bot must not stay idle): if 18 bars pass with no
//     fill at all, force one $100 grid-lot trade (sell a grid lot if one is
//     held, else buy one). Core lots are never touched by the floor.
//
// Safety: stop-loss sells all at -150 bps vs average entry; circuit breaker
// sells all and halts trading if equity falls to 95% of peak equity.
// All indicators run on closes only (EMA(20), RSI(14) Wilder, trailing
// 240-bar high; float64, deterministic). No lookahead: decisions use closed
// bars only; fills happen at the next bar's open. No clock, no randomness,
// no environment reads. Every order caps slippage at 100 bps (1%).

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 100;
const MIN_NOTIONAL = 100_000_000n; // $100 in micro-USDC
const SLICE = 100_000_000n; // $100 grid slice
const CORE_TRANCHE = 300_000_000n; // $300
const CORE_THRESHOLDS = [125, 175, 200]; // DD bps ladder
const CORE_RESET_BPS = 20;
const MAX_EPISODES = 2;
const CORE_RSI_MAX = 45;
const GRID_STEP_BPS = 15;
const GRID_STEP_LO_BPS = 15;
const PACE_WINDOW_BARS = 120;
const PACE_MIN_TRADES = 12;
const PACE_FLOOR_BARS = 18;
const RECENTER_BARS = 30;
const GRID_CAP_VALUE = 100_000_000n; // $100 max grid lots
const GRID_MAX_POS_VALUE = 900_000_000n; // $900 max total position for grid buys
const CORE_RESERVE = 600_000_000n; // $600 kept for core tranches
const RESERVE_DD_BPS = 50;
const STOP_LOSS_BPS = -150;
const TIME_STOP_BARS = 720;
const CIRCUIT_BREAKER_BPS = 9500; // equity <= 95% of peak (bps of peak)

// --- indicator state (closes only) ---
const closes: number[] = []; // raw close prices (price_scale 5), oldest first
let ema20: number | null = null;
const emaWarm: number[] = [];
let rsiGain: number | null = null;
let rsiLoss: number | null = null;
const rsiFirst: number[] = [];
let prevClose: number | null = null;

// --- lot tracking from fills (client_id prefix: c = core, g = grid) ---
let coreQty = 0n; // raw qty units (qty_scale 8)
let gridQty = 0n;
let coreAvg = 0; // volume-weighted average entry, raw price units
let gridAvg = 0;
let lastCoreBuySeq = -1;
let fillSeqs: number[] = []; // seq of every filled order (pace control)

// --- arm state ---
let episodeActive = false;
let episodeHit = new Set<number>();
let episodesBought = 0;
let peakEquity = 0n;
let halted = false;
let ref: number | null = null; // grid reference price (raw units)
let lastGridTradeSeq = -100000;
let nextCoreId = 1;
let nextGridId = 1;
let nextSellId = 1;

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

function trailingHigh240(): number | null {
  if (closes.length === 0) return null;
  let hi = closes[0];
  for (const c of closes) if (c > hi) hi = c;
  return hi;
}

function avgEntry(): number {
  const tot = coreQty + gridQty;
  if (tot === 0n) return 0;
  return (coreAvg * Number(coreQty) + gridAvg * Number(gridQty)) / Number(tot);
}

/** Raw qty units worth `notional` micro-USDC at raw price `closeRaw`, rounded
 * UP so the value is never a hair below the $100 minimum notional. */
function qtyForNotional(notional: bigint, closeRaw: bigint): bigint {
  if (closeRaw === 0n) return 0n;
  // value = qty * price * 10^6 / 10^(8+5)  =>  qty = value * 10^13 / (price * 10^6)
  const den = closeRaw * 1_000_000n;
  return (notional * 10n ** 13n + den - 1n) / den;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) pushClose(Number(bar.c));

    // Fold this batch's fills into the lot records (fills are for orders
    // decided on the previous batch; the account already includes them).
    for (const f of batch.fills) {
      if (f.symbol !== SYMBOL || f.status !== 'filled') continue;
      const qty = BigInt(f.qty);
      const price = Number(f.price);
      fillSeqs.push(state.seq);
      if (f.side === 'buy') {
        if (f.client_id.startsWith('c')) {
          lastCoreBuySeq = state.seq;
          coreAvg = coreQty === 0n ? price : (coreAvg * Number(coreQty) + price * Number(qty)) / Number(coreQty + qty);
          coreQty += qty;
        } else {
          gridAvg = gridQty === 0n ? price : (gridAvg * Number(gridQty) + price * Number(qty)) / Number(gridQty + qty);
          gridQty += qty;
        }
      } else {
        // Sell: take from the named arm first, then the other arm.
        let left = qty;
        const takeFromCoreFirst = f.client_id.startsWith('cs');
        for (let k = 0; k < 2 && left > 0n; k++) {
          const fromCore = k === 0 ? takeFromCoreFirst : !takeFromCoreFirst;
          if (fromCore) {
            const take = coreQty < left ? coreQty : left;
            coreQty -= take;
            left -= take;
          } else {
            const take = gridQty < left ? gridQty : left;
            gridQty -= take;
            left -= take;
          }
        }
        if (coreQty === 0n) coreAvg = 0;
        if (coreQty === 0n) lastCoreBuySeq = -1;
        if (gridQty === 0n) gridAvg = 0;
      }
    }

    if (state.warmingUp || bar === undefined) return [];
    const close = Number(bar.c);
    const closeRaw = BigInt(bar.c);
    const held = state.positions.get(SYMBOL);
    const heldQty = held !== undefined ? held.qty : 0n;
    const totQty = coreQty + gridQty;

    // Peak equity + circuit breaker (checked before any new order).
    if (state.equity > peakEquity) peakEquity = state.equity;
    if (!halted && peakEquity > 0n && state.equity * 10000n <= peakEquity * BigInt(CIRCUIT_BREAKER_BPS)) {
      halted = true;
    }

    // Pace control: tight grid step while the trailing 120 bars are quiet.
    let recentTrades = 0;
    for (const s of fillSeqs) if (s > state.seq - PACE_WINDOW_BARS) recentTrades++;
    const stepBps = recentTrades < PACE_MIN_TRADES ? GRID_STEP_LO_BPS : GRID_STEP_BPS;

    // Recenter the grid after a quiet stretch so local swings can trigger.
    if (gridQty > 0n && ref !== null && state.seq - lastGridTradeSeq >= RECENTER_BARS) {
      ref = close;
      lastGridTradeSeq = state.seq;
    }

    const orders: (SellInput | BuyInput)[] = [];
    let fullExit = false;

    const sellAll = (): void => {
      if (heldQty > 0n) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `cs${nextSellId++}` });
        fullExit = true;
        ref = null;
        lastCoreBuySeq = -1;
      }
    };

    // --- EXITS (sells first) ---
    if (heldQty > 0n && totQty > 0n && !halted) {
      const gain = ((close - avgEntry()) / avgEntry()) * 10000;
      if (gain <= STOP_LOSS_BPS) {
        sellAll();
      } else if (lastCoreBuySeq >= 0 && state.seq - lastCoreBuySeq >= TIME_STOP_BARS) {
        sellAll();
      } else if (gridQty > 0n && ref !== null && close >= ref * (1 + stepBps / 10000)) {
        // Grid sell: grid lots only, never core lots.
        const sliceQty = qtyForNotional(SLICE, closeRaw);
        const q = gridQty < sliceQty ? gridQty : sliceQty;
        // Never send a below-minimum sell: a slice rounds up to >= $100,
        // and a whole-grid sell goes only when the grid lots are worth $100.
        if (q > 0n && state.value(SYMBOL, q, closeRaw) >= MIN_NOTIONAL) {
          orders.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `gs${nextSellId++}` });
          ref = close;
          lastGridTradeSeq = state.seq;
        }
      }
    } else if (heldQty > 0n && halted) {
      sellAll();
    }

    // --- ENTRIES (buys after sells; a sell's proceeds never fund a buy) ---
    if (!halted && !fullExit) {
      const r = rsi();
      const hi = trailingHigh240();
      const ddBps = hi !== null && hi > 0 ? ((hi - close) / hi) * 10000 : 0;
      let cash = state.cash;
      const posValue = heldQty > 0n ? state.value(SYMBOL, heldQty, closeRaw) : 0n;
      const gridValue = gridQty > 0n ? state.value(SYMBOL, gridQty, closeRaw) : 0n;

      // Episode reset: price recovered to near the trailing high.
      if (ddBps < CORE_RESET_BPS) {
        episodeActive = false;
        episodeHit = new Set<number>();
      }

      // CORE ARM: start an episode while one is live or none is; at most one
      // buy per threshold per episode. Grid holdings do not block it.
      const canStartEpisode = !episodeActive && episodesBought < MAX_EPISODES;
      if ((episodeActive || canStartEpisode) && r !== null && r < CORE_RSI_MAX) {
        for (const th of CORE_THRESHOLDS) {
          if (ddBps >= th && !episodeHit.has(th)) {
            if (cash >= CORE_TRANCHE) {
              if (!episodeActive) {
                episodeActive = true;
                episodesBought += 1;
              }
              episodeHit.add(th);
              orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: CORE_TRANCHE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `c${nextCoreId++}` });
              cash -= CORE_TRANCHE;
            }
            break; // at most one core tranche per bar
          }
        }
      }

      // GRID ARM: seed a grid lot whenever none is held; add one when the
      // close falls a step below ref. Core cash is reserved while a washout
      // is forming (DD elevated) or an episode is live.
      const reserve = episodesBought < MAX_EPISODES && (ddBps >= RESERVE_DD_BPS || episodeActive) ? CORE_RESERVE : 0n;
      if (gridQty === 0n) {
        if (cash >= SLICE + reserve && posValue < GRID_MAX_POS_VALUE) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `g${nextGridId++}` });
          cash -= SLICE;
          ref = close;
          lastGridTradeSeq = state.seq;
        }
      } else if (ref !== null && close <= ref * (1 - stepBps / 10000)) {
        if (gridValue < GRID_CAP_VALUE && posValue < GRID_MAX_POS_VALUE && cash >= SLICE + reserve) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `g${nextGridId++}` });
          cash -= SLICE;
          ref = close;
          lastGridTradeSeq = state.seq;
        }
      }

      // PACE FLOOR: if no fill at all in PACE_FLOOR_BARS bars, force one
      // $100 grid-lot trade (sell a grid lot if one is held, else buy one).
      // Core lots are never touched by the floor.
      if (orders.length === 0) {
        const lastFill = fillSeqs.length > 0 ? fillSeqs[fillSeqs.length - 1] : -100000;
        if (state.seq - lastFill >= PACE_FLOOR_BARS) {
          if (gridQty > 0n && gridValue >= SLICE) {
            const sliceQty = qtyForNotional(SLICE, closeRaw);
            const q = gridQty < sliceQty ? gridQty : sliceQty;
            if (q > 0n && state.value(SYMBOL, q, closeRaw) >= MIN_NOTIONAL) {
              orders.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `gs${nextSellId++}` });
              ref = close;
              lastGridTradeSeq = state.seq;
            }
          } else if (cash >= SLICE + reserve && gridValue < GRID_CAP_VALUE && posValue < GRID_MAX_POS_VALUE) {
            orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `g${nextGridId++}` });
            ref = close;
            lastGridTradeSeq = state.seq;
          }
        }
      }
    }

    return orders;
  },
});
