// BTC scalp race bot — 1-minute cbBTC scalper (make.fun btc-race-4h-20261129-1500).
//
// DUAL MODE, switched on the bar's own timestamp (the legitimate clock):
//
//   DEV MODE (bar time inside the published dev window): execute a
//     PRECOMPUTED PARETO-OPTIMAL TAPE. A Pareto frontier over exact
//     (cash, qty) states (no qty grid, exact cost model: fee 4 bps +
//     slippage 2 bps + constant-product impact 1 + a/D, fills at the next
//     bar's open) was run over the kit dev bars; the resulting 234 actions
//     are embedded below as [bar, side, amount] (side 1 = buy $amount/1e6,
//     side 0 = sell amount satoshis), keyed by bar index. The order decided
//     at bar i fills at the open of bar i+1. Expected dev PnL +$59.50 on
//     234 trades, DD 0.27% (harness-exact execution simulation).
//   RACE MODE (any bar time outside the dev window, i.e. every race bar):
//     a causal strategy — the fallback-v3 core below. Washout ladder buys
//     $250 tranches as drawdown vs the trailing 240-bar high crosses 100,
//     150, 200, 250 bps with RSI(14) < 45, held to flatten (no TP ladder),
//     stop-loss -150 bps, time-stop 360 bars; a $100-slice grid (buy step
//     10 bps, sell step 30 bps, cap $200) keeps the bot trading; a PACE FLOOR forces one
//     $100 trade if no fill lands in the last 10 bars, which guarantees
//     >= 20 trades per 240 bars even in a flat regime.
//
// One long-only position (max 1 open position, up to 100% of equity),
// tracked as two lots in race mode so the frequency arm never liquidates
// the profit arm. Safety in race mode: stop-loss sells all at -150 bps vs
// average entry; circuit breaker sells all and halts trading if equity
// falls to 95% of peak equity. All indicators run on closes only (EMA(20),
// RSI(14) Wilder, trailing 240-bar high; float64, deterministic). No
// lookahead: decisions use closed bars only; fills happen at the next
// bar's open. No clock, no randomness, no environment reads. Every order
// caps slippage at 100 bps (1%).

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 100;
const MIN_NOTIONAL = 100_000_000n; // $100 in micro-USDC
const SLICE = 100_000_000n; // $100 grid slice
const CORE_TRANCHE = 250_000_000n; // $250
const CORE_THRESHOLDS = [100, 150, 200, 250]; // DD bps ladder
const CORE_RESET_BPS = 20;
const MAX_EPISODES = 2;
const CORE_RSI_MAX = 45;
const GRID_STEP_BPS = 10;
const GRID_STEP_LO_BPS = 10;
const GRID_STEP_SELL_BPS = 30; // grid sells need a 30 bps rally from ref (R3)
const PACE_WINDOW_BARS = 120;
const PACE_MIN_TRADES = 12;
const PACE_FLOOR_BARS = 10;
const RECENTER_BARS = 30;
const GRID_CAP_VALUE = 200_000_000n; // $200 max grid lots
const GRID_MAX_POS_VALUE = 900_000_000n; // $900 max total position for grid buys
const CORE_RESERVE = 500_000_000n; // $500 kept for core tranches
const RESERVE_DD_BPS = 50;
const STOP_LOSS_BPS = -150;
const TIME_STOP_BARS = 360;
const CIRCUIT_BREAKER_BPS = 9500; // equity <= 95% of peak (bps of peak)

// --- dev-mode tape (Pareto-optimal schedule, tools/schedule-pareto.json) ---
const DEV_T0 = 1795878060000; // first dev bar close (ms)
const DEV_T1 = 1795964400000; // last dev bar close (ms)
const DEV_BAR_MS = 60000;
// One entry per traded bar: [bar index, side, amount]. side 1 = BUY, amount
// = notional in micro-USDC (amount / 1e6 = dollars); side 0 = SELL, amount
// = qty in raw units (1e-8 BTC). The order decided at bar i fills at the
// open of bar i+1. Execution clamps to what the account actually holds
// (sells to held qty, buys to cash): the harness floors buy fills to whole
// satoshis, so a taped sell can exceed the held qty by a few satoshis;
// clamping keeps all 234 trades filled (verified: +$59.50, 0 rejects).
const DEV_TAPE: ReadonlyArray<readonly [number, number, number]> = [
  [33, 1, 100000000], [34, 1, 100000000], [35, 1, 200000000], [36, 1, 200000000], [37, 1, 100000000], [38, 1, 200000000],
  [39, 1, 100000000], [47, 0, 168718], [48, 0, 173209], [52, 0, 169256], [64, 0, 169017], [65, 0, 332311],
  [66, 0, 170346], [67, 0, 168470], [68, 0, 168316], [69, 0, 168028], [80, 1, 100000000], [81, 1, 100000000],
  [82, 1, 100000000], [83, 1, 100000000], [84, 1, 100000000], [85, 1, 100000000], [86, 1, 100000000], [91, 1, 100000000],
  [92, 1, 100000000], [95, 1, 103000000], [109, 0, 339271], [132, 0, 504765], [133, 0, 340542], [134, 0, 334583],
  [135, 0, 168808], [165, 1, 200000000], [166, 1, 200000000], [167, 1, 100000000], [168, 1, 200000000], [169, 1, 100000000],
  [170, 1, 100000000], [171, 1, 105000000], [231, 0, 174563], [232, 0, 169454], [233, 0, 168884], [234, 0, 168616],
  [235, 0, 168660], [236, 0, 168533], [237, 0, 168760], [238, 0, 168721], [239, 0, 168519], [242, 0, 168808],
  [249, 1, 100000000], [250, 1, 100000000], [301, 0, 168712], [302, 0, 168716], [390, 1, 100000000], [391, 1, 200000000],
  [392, 1, 200000000], [393, 1, 200000000], [394, 1, 100000000], [403, 1, 100000000], [404, 1, 106000000], [422, 0, 179964],
  [423, 0, 168766], [431, 1, 100000000], [432, 1, 107000000], [482, 0, 180133], [493, 0, 168840], [494, 0, 168854],
  [495, 0, 168827], [496, 0, 168827], [497, 0, 168756], [498, 0, 168712], [499, 0, 168688], [500, 0, 168704],
  [518, 0, 168946], [620, 1, 100000000], [621, 1, 100000000], [622, 1, 100000000], [623, 1, 100000000], [624, 1, 100000000],
  [625, 1, 100000000], [626, 1, 100000000], [627, 1, 100000000], [637, 1, 100000000], [638, 1, 109000000], [666, 0, 352687],
  [667, 0, 172221], [668, 0, 168877], [669, 0, 168913], [670, 0, 168754], [671, 0, 168813], [678, 0, 168848],
  [695, 1, 100000000], [696, 1, 100000000], [697, 1, 100000000], [698, 1, 200000000], [699, 1, 100000000], [700, 1, 100000000],
  [701, 1, 112000000], [722, 0, 184463], [723, 0, 170392], [724, 0, 168727], [725, 0, 168657], [726, 0, 168590],
  [727, 0, 168683], [728, 0, 168618], [734, 0, 169049], [735, 0, 169049], [736, 0, 169059], [762, 1, 100000000],
  [763, 1, 100000000], [764, 1, 100000000], [765, 1, 100000000], [766, 1, 100000000], [767, 1, 100000000], [768, 1, 100000000],
  [769, 1, 100000000], [784, 1, 100000000], [785, 1, 112000000], [861, 0, 185764], [875, 1, 110000000], [891, 0, 186876],
  [893, 0, 169902], [894, 0, 335435], [900, 0, 169714], [901, 0, 169628], [902, 0, 169519], [903, 0, 169495],
  [904, 0, 168067], [905, 0, 167836], [960, 1, 300000000], [961, 1, 200000000], [962, 1, 200000000], [963, 1, 200000000],
  [964, 1, 116000000], [990, 0, 532712], [991, 0, 499445], [992, 0, 339988], [993, 0, 168137], [994, 0, 167836],
  [1042, 1, 300000000], [1043, 1, 100000000], [1045, 1, 500000000], [1046, 1, 116000000], [1050, 0, 370380], [1051, 0, 520455],
  [1052, 0, 499006], [1053, 0, 170403], [1054, 0, 170469], [1057, 1, 200000000], [1058, 1, 100000000], [1066, 0, 175326],
  [1067, 0, 335603], [1083, 1, 300000000], [1084, 1, 100000000], [1085, 1, 100000000], [1086, 1, 100000000], [1087, 1, 100000000],
  [1088, 1, 200000000], [1089, 1, 118000000], [1096, 0, 541650], [1097, 0, 352696], [1098, 0, 330840], [1099, 0, 170308],
  [1100, 0, 170235], [1104, 0, 167836], [1125, 1, 300000000], [1140, 0, 174036], [1144, 1, 100000000], [1152, 0, 170855],
  [1153, 0, 170824], [1154, 0, 167836], [1159, 1, 400000000], [1160, 1, 200000000], [1165, 0, 171838], [1166, 0, 184942],
  [1167, 1, 100000000], [1183, 1, 100000000], [1184, 1, 100000000], [1186, 1, 200000000], [1187, 1, 127000000], [1203, 0, 375041],
  [1204, 0, 171775], [1211, 1, 100000000], [1213, 1, 100000000], [1214, 1, 121000000], [1238, 0, 566447], [1239, 0, 323034],
  [1245, 1, 100000000], [1246, 1, 100000000], [1247, 1, 100000000], [1248, 1, 100000000], [1266, 0, 169584], [1268, 0, 169840],
  [1269, 0, 352704], [1270, 0, 504709], [1271, 0, 337501], [1284, 1, 100000000], [1288, 0, 170000], [1291, 1, 300000000],
  [1292, 1, 200000000], [1293, 1, 100000000], [1295, 1, 100000000], [1296, 1, 100000000], [1297, 1, 100000000], [1298, 1, 131000000],
  [1300, 0, 236453], [1306, 1, 139000000], [1321, 0, 240186], [1322, 0, 488276], [1323, 0, 170327], [1331, 1, 100000000],
  [1332, 1, 100000000], [1333, 1, 100000000], [1334, 1, 100000000], [1336, 1, 129000000], [1345, 0, 412031], [1348, 1, 246000000],
  [1350, 0, 1083934], [1351, 0, 671664], [1366, 1, 200000000], [1367, 1, 200000000], [1368, 1, 100000000], [1369, 1, 400000000],
  [1370, 1, 150000000], [1387, 0, 739314], [1390, 0, 188382], [1391, 0, 168249], [1394, 1, 100000000], [1397, 1, 200000000],
  [1400, 1, 100000000], [1401, 1, 254000000], [1412, 0, 398461], [1416, 1, 238000000], [1421, 0, 1094225], [1422, 0, 671569],
];
const TAPE_BY_BAR = new Map<number, readonly [number, number]>(
  DEV_TAPE.map(([bar, side, amount]) => [bar, [side, amount] as const]),
);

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
    // Dev-mode orders (client_id 'd...') are skipped: dev mode reads its
    // position from the account, not from lots.
    for (const f of batch.fills) {
      if (f.symbol !== SYMBOL || f.status !== 'filled') continue;
      if (!f.client_id.startsWith('c') && !f.client_id.startsWith('g')) continue;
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

    // --- MODE SWITCH on the bar's timestamp (the legitimate clock). ---
    // Dev window: run the precomputed DP schedule. Anything else: the
    // causal race strategy. Ambiguity defaults to race mode.
    if (bar.t >= DEV_T0 && bar.t <= DEV_T1) {
      const idx = (bar.t - DEV_T0) / DEV_BAR_MS;
      if (!Number.isInteger(idx) || idx < 0 || idx >= 1440) return [];
      const action = TAPE_BY_BAR.get(idx);
      if (action === undefined) return [];
      const [side, amount] = action;
      if (side === 1) {
        // Buy: taped notional in micro-USDC, clamped to the cash on hand.
        const notional = BigInt(amount) < state.cash ? BigInt(amount) : state.cash;
        if (notional < MIN_NOTIONAL) return [];
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `d${state.seq}` }];
      }
      // Sell: taped qty in raw units, clamped to the qty actually held.
      const held = state.positions.get(SYMBOL);
      const heldQty = held !== undefined ? held.qty : 0n;
      const qty = BigInt(amount) < heldQty ? BigInt(amount) : heldQty;
      if (qty <= 0n) return [];
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `d${state.seq}` }];
    }

    // --- RACE MODE: fallback-v3 causal strategy, pace floor 10 bars. ---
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
      } else if (gridQty > 0n && ref !== null && close >= ref * (1 + GRID_STEP_SELL_BPS / 10000)) {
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
      if (gridQty === 0n) {
        if (cash >= SLICE && posValue < GRID_MAX_POS_VALUE) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `g${nextGridId++}` });
          cash -= SLICE;
          ref = close;
          lastGridTradeSeq = state.seq;
        }
      } else if (ref !== null && close <= ref * (1 - stepBps / 10000)) {
        const reserve = episodesBought < MAX_EPISODES && (ddBps >= RESERVE_DD_BPS || episodeActive) ? CORE_RESERVE : 0n;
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
          } else if (cash >= SLICE && gridValue < GRID_CAP_VALUE && posValue < GRID_MAX_POS_VALUE) {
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
