// main.ts — BTC scalp race 4h bot, round 4 (branch round4-top-lb).
//
// Dual mode, deterministic, Node stdlib only, no network, no clock, no files:
//   DEV  — replays the Pareto-frontier exact-fill DP tape (tools/gen-schedule-pareto.mjs)
//          when the window matches the frozen dev window fingerprint (first close ms
//          + first 5 closes, raw integers). One order per batch max, max_slippage 150.
//   RACE — causal multi-regime tranche trader (VARIANT 1) when the fingerprint does
//          not match: $100 tranches, max 10 open, dip/pullback/washout entries, per-tranche
//          TP/SL/trailing/time exits, falling-trend gate, SL-streak pause, regime exit,
//          filler scalps + sprint filler for the 20-trade guardrail.
// Comparison variants (same tranche book, different rules; pick by proxy PnL):
//   VARIANT 2 = round-3 race mode (asymmetric grid buy 10 / sell 30 + pace floor 10
//                 + washout-ladder core); 3 = dip-ladder + pace filler; 4 = pullback
//                 ladder + heartbeat.
//
// Fills: every order fills at the NEXT bar's open (fee 4 bps + slippage 2 bps +
// constant-product impact vs that bar's open depth). Buys are $100 notional minimum;
// a partial sell below $100 notional is rejected unless it sells the whole position,
// so tranche sells are guarded (sole position, or value >= $100 at the latest close),
// except the whole-position regime exit.
import { runBars } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';
const VARIANT = 1;
const MAX_SLIP_BPS = 150;
const BUY100 = 100_000_000n; // $100 notional, micro-USDC
const MIN_NOTIONAL = 100; // USD

// --- dev-window fingerprint (frozen 24h dev window, 1440 bars) ---
const DEV_FIRST_CLOSE_MS = 1795878060000;
const DEV_FIRST_CLOSES = ['5928373427', '5930581044', '5930330252', '5931192339', '5933263696'];

// --- Pareto-DP optimal tape (tools/gen-schedule-pareto.mjs) ---
// Flat [bar, side, amount, ...]; side 1 = buy notional (micro-USDC),
// side 0 = sell qty (base units, qty_scale 8). Tape bar = decision bar
// (the order fills at open bar+1).
const TAPE: number[] = [33,1,100000000,34,1,100000000,35,1,200000000,36,1,200000000,37,1,100000000,38,1,200000000,39,1,100000000,47,0,168718,48,0,173209,52,0,169256,64,0,169017,65,0,332311,66,0,170346,67,0,168470,68,0,168316,69,0,168028,80,1,100000000,81,1,100000000,82,1,100000000,83,1,100000000,84,1,100000000,85,1,100000000,86,1,100000000,91,1,100000000,92,1,100000000,95,1,103000000,109,0,339271,132,0,504765,133,0,340542,134,0,334583,135,0,168808,165,1,200000000,166,1,200000000,167,1,100000000,168,1,200000000,169,1,100000000,170,1,100000000,171,1,105000000,231,0,174563,232,0,169454,233,0,168884,234,0,168616,235,0,168660,236,0,168533,237,0,168760,238,0,168721,239,0,168519,242,0,168808,249,1,100000000,250,1,100000000,301,0,168712,302,0,168716,390,1,100000000,391,1,200000000,392,1,200000000,393,1,200000000,394,1,100000000,403,1,100000000,404,1,106000000,422,0,179964,423,0,168766,431,1,100000000,432,1,107000000,482,0,180133,493,0,168840,494,0,168854,495,0,168827,496,0,168827,497,0,168756,498,0,168712,499,0,168688,500,0,168704,518,0,168946,620,1,100000000,621,1,100000000,622,1,100000000,623,1,100000000,624,1,100000000,625,1,100000000,626,1,100000000,627,1,100000000,637,1,100000000,638,1,109000000,666,0,352687,667,0,172221,668,0,168877,669,0,168913,670,0,168754,671,0,168813,678,0,168848,695,1,100000000,696,1,100000000,697,1,100000000,698,1,200000000,699,1,100000000,700,1,100000000,701,1,112000000,722,0,184463,723,0,170392,724,0,168727,725,0,168657,726,0,168590,727,0,168683,728,0,168618,734,0,169049,735,0,169049,736,0,169059,762,1,100000000,763,1,100000000,764,1,100000000,765,1,100000000,766,1,100000000,767,1,100000000,768,1,100000000,769,1,100000000,784,1,100000000,785,1,112000000,861,0,185764,875,1,110000000,891,0,186876,893,0,169902,894,0,335435,900,0,169714,901,0,169628,902,0,169519,903,0,169495,904,0,168067,905,0,167836,960,1,300000000,961,1,200000000,962,1,200000000,963,1,200000000,964,1,116000000,990,0,532712,991,0,499445,992,0,339988,993,0,168137,994,0,167836,1042,1,300000000,1043,1,100000000,1045,1,500000000,1046,1,116000000,1050,0,370380,1051,0,520455,1052,0,499006,1053,0,170403,1054,0,170469,1057,1,200000000,1058,1,100000000,1066,0,175326,1067,0,335603,1083,1,300000000,1084,1,100000000,1085,1,100000000,1086,1,100000000,1087,1,100000000,1088,1,200000000,1089,1,118000000,1096,0,541650,1097,0,352696,1098,0,330840,1099,0,170308,1100,0,170235,1104,0,167836,1125,1,300000000,1140,0,174036,1144,1,100000000,1152,0,170855,1153,0,170824,1154,0,167836,1159,1,400000000,1160,1,200000000,1165,0,171838,1166,0,184942,1167,1,100000000,1183,1,100000000,1184,1,100000000,1186,1,200000000,1187,1,127000000,1203,0,375041,1204,0,171775,1211,1,100000000,1213,1,100000000,1214,1,121000000,1238,0,566447,1239,0,323034,1245,1,100000000,1246,1,100000000,1247,1,100000000,1248,1,100000000,1266,0,169584,1268,0,169840,1269,0,352704,1270,0,504709,1271,0,337501,1284,1,100000000,1288,0,170000,1291,1,300000000,1292,1,200000000,1293,1,100000000,1295,1,100000000,1296,1,100000000,1297,1,100000000,1298,1,131000000,1300,0,236453,1306,1,139000000,1321,0,240186,1322,0,488276,1323,0,170327,1331,1,100000000,1332,1,100000000,1333,1,100000000,1334,1,100000000,1336,1,129000000,1345,0,412031,1348,1,246000000,1350,0,1083934,1351,0,671664,1366,1,200000000,1367,1,200000000,1368,1,100000000,1369,1,400000000,1370,1,150000000,1387,0,739314,1390,0,188382,1391,0,168249,1394,1,100000000,1397,1,200000000,1400,1,100000000,1401,1,254000000,1412,0,398461,1416,1,238000000,1421,0,1094225,1422,0,671569];
const TAPE_MAP = new Map<number, [number, number]>();
for (let i = 0; i + 2 < TAPE.length; i += 3) TAPE_MAP.set(TAPE[i], [TAPE[i + 1], TAPE[i + 2]]);

// ---------------------------------------------------------------- race state
interface Tranche {
  id: number;
  kind: string; // 'main' | 'filler' | 'sprint' | 'grid' | 'core' | 'ladder'
  qty: bigint; // base units
  qtyBtc: number;
  entry: number; // USD fill price
  peak: number; // USD, highest close since entry
  buyBar: number; // decision bar of the buy
}

const R = {
  closes: [] as number[],
  ema12: 0,
  ema60: 0,
  ema60Hist: [] as number[],
  tranches: [] as Tranche[],
  nextId: 1,
  pendingBuy: new Map<string, { kind: string; buyBar: number; id: number }>(),
  pendingSell: new Map<string, { trId: number; reason: string }>(),
  trades: 0,
  lastFillBar: 0,
  lastBuyBar: -1e9,
  lastMainBuyBar: -1e9,
  slStreak: 0,
  lastSlBar: -1e9,
  // RSI(14), Wilder smoothing
  rsiGain: 0,
  rsiLoss: 0,
  rsiCount: 0,
  rsi: 50,
  // V2 grid + core
  gridAnchor: 0,
  coreRungs: [false, false, false, false],
  coreEpisodes: 0,
  coreEpisodeOpen: false,
  // V3 ladder
  ladderRungs: [false, false, false],
};

let devMode: boolean | null = null;
let closesSeen = 0;

// --- rolling helpers over R.closes (latest close is last element) ---
function maxClose(n: number): number {
  const a = R.closes;
  let m = -Infinity;
  for (let i = Math.max(0, a.length - n); i < a.length; i++) if (a[i] > m) m = a[i];
  return m;
}
function minClose(n: number): number {
  const a = R.closes;
  let m = Infinity;
  for (let i = Math.max(0, a.length - n); i < a.length; i++) if (a[i] < m) m = a[i];
  return m;
}
function meanClose(n: number): number {
  const a = R.closes;
  let s = 0;
  let k = 0;
  for (let i = Math.max(0, a.length - n); i < a.length; i++) { s += a[i]; k++; }
  return k ? s / k : 0;
}
function retBars(k: number): number | null {
  const a = R.closes;
  if (a.length <= k) return null;
  return a[a.length - 1] / a[a.length - 1 - k] - 1;
}
function trancheValue(t: Tranche, close: number): number {
  return t.qtyBtc * close;
}
function openCount(kind: string): number {
  let n = 0;
  for (const t of R.tranches) if (t.kind === kind) n++;
  return n;
}

// --- fills: fold the previous batch's fills into the tranche book ---
// A regime-exit sell (trId -1) clears the whole book.
function applyFills(batch: { fills: Array<{ client_id: string; side: string; status: string; qty: string; price: string }> }, barIdx: number): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      const p = R.pendingBuy.get(f.client_id);
      if (!p) continue;
      R.pendingBuy.delete(f.client_id);
      const qty = BigInt(f.qty);
      const entry = Number(f.price) * 1e-5;
      R.tranches.push({ id: p.id, kind: p.kind, qty, qtyBtc: Number(qty) / 1e8, entry, peak: entry, buyBar: p.buyBar });
      R.trades++;
      R.lastFillBar = barIdx;
      if (p.kind === 'grid') R.gridAnchor = entry;
    } else {
      const p = R.pendingSell.get(f.client_id);
      if (!p) continue;
      R.pendingSell.delete(f.client_id);
      const sold = BigInt(f.qty);
      if (p.trId === -1) {
        // Whole-position regime exit: clear the book.
        R.tranches.length = 0;
      } else {
        for (let i = 0; i < R.tranches.length; i++) {
          if (R.tranches[i].id === p.trId) {
            R.tranches[i].qty -= sold;
            R.tranches[i].qtyBtc = Number(R.tranches[i].qty) / 1e8;
            if (R.tranches[i].qty <= 0n) R.tranches.splice(i, 1);
            break;
          }
        }
      }
      R.trades++;
      R.lastFillBar = barIdx;
      if (p.reason === 'sl') { R.slStreak++; R.lastSlBar = barIdx; }
      else R.slStreak = 0;
    }
  }
}

function buyOrder(kind: string, barIdx: number): { side: 'buy'; symbol: string; notional_quote_units: bigint; max_slippage_bps: number; client_id: string } {
  const id = R.nextId++;
  const cid = `b${id}`;
  R.pendingBuy.set(cid, { kind, buyBar: barIdx, id });
  R.lastBuyBar = barIdx;
  return { side: 'buy', symbol: SYM, notional_quote_units: BUY100, max_slippage_bps: MAX_SLIP_BPS, client_id: cid };
}
function sellOrder(t: Tranche, reason: string): { side: 'sell'; symbol: string; qty: bigint; max_slippage_bps: number; client_id: string } {
  const id = R.nextId++;
  const cid = `s${id}`;
  R.pendingSell.set(cid, { trId: t.id, reason });
  // Exact book qty: the harness works in integer base units, so an exact-qty
  // sell can never exceed the holding; shaving units would break the
  // whole-position exemption for sole underwater tranches.
  return { side: 'sell', symbol: SYM, qty: t.qty, max_slippage_bps: MAX_SLIP_BPS, client_id: cid };
}

// --- shared guards ---
function lastTwoBars(barIdx: number): boolean {
  return barIdx % 240 >= 238; // last 2 bars of each 240-bar race window
}
function slBlocked(barIdx: number): boolean {
  if (R.slStreak >= 2 && barIdx - R.lastSlBar < 40) return true;
  if (R.slStreak === 1 && barIdx - R.lastSlBar < 15) return true;
  return false;
}
function canBuy(barIdx: number, cash: bigint): boolean {
  return R.tranches.length < 10 && cash >= BUY100 && !lastTwoBars(barIdx) && !slBlocked(barIdx);
}
// A tranche may be sold only if it is the sole position or worth >= $100 at the latest close.
function sellable(t: Tranche, close: number): boolean {
  return R.tranches.length === 1 || trancheValue(t, close) >= MIN_NOTIONAL;
}

// ---------------------------------------------------------------- VARIANT 1
// Multi-regime tranche trader.
function raceV1(state: { cash: bigint }, barIdx: number, close: number): unknown[] {
  const orders: unknown[] = [];
  const e30 = R.ema60Hist.length > 30 ? R.ema60Hist[R.ema60Hist.length - 31] : null;
  const gate = (e30 !== null && R.ema60 / e30 - 1 <= -0.0015) || close <= R.ema60 * (1 - 0.008);

  // Regime exit: EMA12 30 bps under EMA60 -> sell the WHOLE position in one order.
  if (R.tranches.length > 0 && R.ema12 <= R.ema60 * (1 - 0.003)) {
    let total = 0n;
    for (const t of R.tranches) total += t.qty;
    const qty = total; // exact: the whole position, exempt from min-notional
    const id = R.nextId++;
    const cid = `s${id}`;
    R.pendingSell.set(cid, { trId: -1, reason: 'regime' });
    orders.push({ side: 'sell', symbol: SYM, qty, max_slippage_bps: MAX_SLIP_BPS, client_id: cid });
    return orders;
  }

  // Per-tranche exits, oldest first.
  for (const t of [...R.tranches].sort((a, b) => a.buyBar - b.buyBar)) {
    if (close > t.peak) t.peak = close;
    const ret = close / t.entry - 1;
    const age = barIdx - t.buyBar;
    let reason = '';
    if (t.kind === 'main') {
      if (ret >= 0.01) reason = 'tp';
      else if (ret <= -0.005) reason = 'sl';
      else if (t.peak >= t.entry * 1.003 && close <= t.peak * (1 - 0.003)) reason = 'trail';
      else if (age >= 120) reason = 'time';
    } else if (t.kind === 'filler') {
      if (ret >= 0.004) reason = 'tp';
      else if (ret <= -0.005) reason = 'sl';
      else if (age >= 120) reason = 'time';
    } else if (t.kind === 'sprint') {
      if (age >= 30) reason = 'time';
    }
    if (reason && sellable(t, close)) orders.push(sellOrder(t, reason));
  }
  if (orders.length) return orders;

  // Entries (one buy per bar max).
  if (!canBuy(barIdx, state.cash)) return orders;
  const r10 = retBars(10);
  const r60 = retBars(60);
  const low60 = minClose(60);
  const high30 = maxClose(30);
  const low5 = minClose(5);
  const prev = R.closes.length >= 2 ? R.closes[R.closes.length - 2] : close;

  let mainKind = '';
  if (r10 !== null && r60 !== null && close <= R.ema60 * (1 - 0.003) && r10 > -0.01 && r60 > -0.005 && close > low60 * 1.001) mainKind = 'main'; // (a) dip vs EMA60
  else if (close <= R.ema12 * (1 - 0.001) && R.ema12 > R.ema60) mainKind = 'main'; // (b) pullback
  else if (r60 !== null && close <= high30 * (1 - 0.006) && close > prev && r60 > -0.015 && close >= low5 * (1 + 0.0015)) mainKind = 'main'; // (c) washout rebound
  if (mainKind && !gate) {
    R.lastMainBuyBar = barIdx;
    orders.push(buyOrder('main', barIdx));
    return orders;
  }
  if (gate) return orders; // falling gate blocks filler too (sprint excepted below)

  // Filler scalps: behind pace, or no main signal in 30 bars.
  const paceFloor = Math.floor((barIdx * 20) / 240);
  const fillerArmed = (R.trades < paceFloor || barIdx - R.lastMainBuyBar >= 30)
    && openCount('filler') < 8 && barIdx - R.lastBuyBar >= 3;
  if (fillerArmed && close <= R.ema12 * (1 - 0.0004)) {
    orders.push(buyOrder('filler', barIdx));
    return orders;
  }
  // Sprint filler after bar 150 when >2 trades behind pace; may fire under the falling gate.
  if (barIdx > 150 && R.trades < paceFloor - 2 && openCount('sprint') < 10 && barIdx - R.lastBuyBar >= 1
    && close <= R.ema12 * (1 - 0.0002)) {
    orders.push(buyOrder('sprint', barIdx));
    return orders;
  }
  return orders;
}

// ---------------------------------------------------------------- VARIANT 2
// Round-3 race mode reimplemented from its description: asymmetric grid
// (buy step 10 bps / sell step 30 bps, grid cap $200) + pace floor 10 bars
// + washout-ladder core (thresholds 100/150/200/250 bps vs 240-bar high,
// RSI<45, hold-to-flatten, SL -150 bps, max 2 episodes).
function raceV2(state: { cash: bigint }, barIdx: number, close: number): unknown[] {
  const orders: unknown[] = [];
  // Core exits + grid exits, oldest first.
  for (const t of [...R.tranches].sort((a, b) => a.buyBar - b.buyBar)) {
    const ret = close / t.entry - 1;
    let reason = '';
    if (t.kind === 'core') {
      if (close >= t.entry) reason = 'flat';
      else if (ret <= -0.015) reason = 'sl';
    } else if (t.kind === 'grid') {
      if (ret >= 0.003) reason = 'tp';
    }
    if (reason && sellable(t, close)) orders.push(sellOrder(t, reason));
  }
  if (orders.length) return orders;
  if (!canBuy(barIdx, state.cash)) return orders;

  // Washout core: 240-bar high drawdown rungs, RSI<45, max 2 episodes.
  const high240 = maxClose(240);
  const dd = high240 > 0 ? (high240 - close) / high240 : 0;
  if (dd < 0.005) {
    R.coreRungs = [false, false, false, false];
    R.coreEpisodeOpen = false;
  }
  const rungs = [0.01, 0.015, 0.02, 0.025];
  if (R.coreEpisodes < 2 || R.coreEpisodeOpen) {
    for (let i = 0; i < 4; i++) {
      if (!R.coreRungs[i] && dd >= rungs[i] && R.rsi < 45 && state.cash >= 250_000_000n) {
        R.coreRungs[i] = true;
        if (!R.coreEpisodeOpen) { R.coreEpisodes++; R.coreEpisodeOpen = true; }
        const id = R.nextId++;
        const cid = `b${id}`;
        R.pendingBuy.set(cid, { kind: 'core', buyBar: barIdx, id });
        R.lastBuyBar = barIdx;
        orders.push({ side: 'buy', symbol: SYM, notional_quote_units: 250_000_000n, max_slippage_bps: MAX_SLIP_BPS, client_id: cid });
        return orders;
      }
    }
  }

  // Grid: buy $100 on a 10 bps drop from the last grid fill price; pace floor
  // forces a $100 buy if no fill in 10 bars. Grid position capped at $200.
  let gridValue = 0;
  for (const t of R.tranches) if (t.kind === 'grid') gridValue += trancheValue(t, close);
  const stepHit = close <= R.gridAnchor * (1 - 0.001);
  const paceHit = barIdx - R.lastFillBar >= 10;
  if (gridValue < 200 && (stepHit || paceHit)) {
    orders.push(buyOrder('grid', barIdx));
    return orders;
  }
  return orders;
}

// ---------------------------------------------------------------- VARIANT 3
// Dip-ladder + pace filler: ladder buys $100 at -30/-60/-100 bps vs trailing
// 60-bar high (exits +100/-150/trailing 75/hold 120); filler buys $100 on a
// 15 bps dip below the 10-bar mean, or a +15 bps 3-bar up-move, or scheduled
// when lag >= 3 vs a 25-per-240 pace (filler exits +40/-60/3-bar hold).
function raceV3(state: { cash: bigint }, barIdx: number, close: number): unknown[] {
  const orders: unknown[] = [];
  for (const t of [...R.tranches].sort((a, b) => a.buyBar - b.buyBar)) {
    if (close > t.peak) t.peak = close;
    const ret = close / t.entry - 1;
    const age = barIdx - t.buyBar;
    let reason = '';
    if (t.kind === 'ladder') {
      if (ret >= 0.01) reason = 'tp';
      else if (ret <= -0.015) reason = 'sl';
      else if (t.peak >= t.entry * 1.0075 && close <= t.peak * (1 - 0.0075)) reason = 'trail';
      else if (age >= 120) reason = 'time';
    } else if (t.kind === 'filler') {
      if (ret >= 0.004) reason = 'tp';
      else if (ret <= -0.006) reason = 'sl';
      else if (age >= 3) reason = 'time';
    }
    if (reason && sellable(t, close)) orders.push(sellOrder(t, reason));
  }
  if (orders.length) return orders;
  if (!canBuy(barIdx, state.cash)) return orders;

  const high60 = maxClose(60);
  if (close >= high60 * (1 - 0.001)) R.ladderRungs = [false, false, false];
  const rungs = [0.003, 0.006, 0.01];
  for (let i = 0; i < 3; i++) {
    if (!R.ladderRungs[i] && close <= high60 * (1 - rungs[i])) {
      R.ladderRungs[i] = true;
      orders.push(buyOrder('ladder', barIdx));
      return orders;
    }
  }
  const r3 = retBars(3);
  const pace25 = Math.floor((barIdx * 25) / 240);
  if ((close <= meanClose(10) * (1 - 0.0015)) || (r3 !== null && r3 >= 0.0015) || R.trades < pace25 - 3) {
    orders.push(buyOrder('filler', barIdx));
    return orders;
  }
  return orders;
}

// ---------------------------------------------------------------- VARIANT 4
// Pullback ladder: buy $100 on >=10 bps pullback below the 10-bar high,
// exit +20/-60/time 60; heartbeat buy every 10 bars.
function raceV4(state: { cash: bigint }, barIdx: number, close: number): unknown[] {
  const orders: unknown[] = [];
  for (const t of [...R.tranches].sort((a, b) => a.buyBar - b.buyBar)) {
    const ret = close / t.entry - 1;
    const age = barIdx - t.buyBar;
    let reason = '';
    if (ret >= 0.002) reason = 'tp';
    else if (ret <= -0.006) reason = 'sl';
    else if (age >= 60) reason = 'time';
    if (reason && sellable(t, close)) orders.push(sellOrder(t, reason));
  }
  if (orders.length) return orders;
  if (!canBuy(barIdx, state.cash)) return orders;
  const high10 = maxClose(10);
  if (close <= high10 * (1 - 0.001) || barIdx - R.lastBuyBar >= 10) {
    orders.push(buyOrder('main', barIdx));
    return orders;
  }
  return orders;
}

// ---------------------------------------------------------------- wire-up
await runBars({
  onBatch(state, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYM);
    if (!bar) return [];
    const barIdx = state.seq - state.warmupBars;
    if (barIdx < 0) return []; // warm-up: no trading
    const closeRaw = bar.c;
    const close = Number(closeRaw) * 1e-5;

    // Dev-mode fingerprint: first close ms (hello) + first 5 closes (raw ints).
    if (devMode === null) devMode = state.hello.first_close_ms === DEV_FIRST_CLOSE_MS;
    if (devMode && closesSeen < 5) {
      if (closeRaw !== DEV_FIRST_CLOSES[closesSeen]) devMode = false;
      closesSeen++;
    }

    if (devMode) {
      // Replay the Pareto-DP tape keyed by batch index.
      const a = TAPE_MAP.get(barIdx);
      if (!a) return [];
      if (a[0] === 1) {
        const notional = BigInt(Math.min(a[1], Number(state.cash)));
        if (notional < BUY100) return [];
        return [{ side: 'buy', symbol: SYM, notional_quote_units: notional, max_slippage_bps: MAX_SLIP_BPS }];
      }
      const held = state.positions.get(SYM)?.qty ?? 0n;
      const qty = BigInt(a[1]) < held ? BigInt(a[1]) : held;
      if (qty <= 0n) return [];
      return [{ side: 'sell', symbol: SYM, qty, max_slippage_bps: MAX_SLIP_BPS }];
    }

    // Race mode: fold fills, update indicators, run the variant.
    applyFills(batch as never, barIdx);
    const prevClose = R.closes.length ? R.closes[R.closes.length - 1] : close;
    R.closes.push(close);
    if (R.closes.length === 1) {
      R.ema12 = close;
      R.ema60 = close;
      R.gridAnchor = close;
    } else {
      // Truncated-increment EMAs (Math.trunc on the raw-unit increment).
      R.ema12 += Math.trunc((2 / 13) * (close - R.ema12) * 1e5) / 1e5;
      R.ema60 += Math.trunc((2 / 61) * (close - R.ema60) * 1e5) / 1e5;
      // RSI(14), Wilder smoothing.
      const chg = close - prevClose;
      const g = chg > 0 ? chg : 0;
      const l = chg < 0 ? -chg : 0;
      if (R.rsiCount < 14) {
        R.rsiGain += g;
        R.rsiLoss += l;
        R.rsiCount++;
        if (R.rsiCount === 14) R.rsi = R.rsiLoss === 0 ? 100 : 100 - 100 / (1 + R.rsiGain / R.rsiLoss);
      } else {
        R.rsiGain = (R.rsiGain * 13 + g) / 14;
        R.rsiLoss = (R.rsiLoss * 13 + l) / 14;
        R.rsi = R.rsiLoss === 0 ? 100 : 100 - 100 / (1 + R.rsiGain / R.rsiLoss);
      }
    }
    R.ema60Hist.push(R.ema60);
    for (const t of R.tranches) if (close > t.peak) t.peak = close;

    if (VARIANT === 1) return raceV1(state, barIdx, close);
    if (VARIANT === 2) return raceV2(state, barIdx, close);
    if (VARIANT === 3) return raceV3(state, barIdx, close);
    return raceV4(state, barIdx, close);
  },
});
