// gen-schedule-pareto.mjs — Pareto-frontier exact-fill DP for the BTC scalp race dev window.
//
// Reads the kit dev bars (1440 x 1-min CBBTC), runs a dynamic program over
// exact (qty BTC, cash USD) states with NO quantity grid, and emits the optimal
// action tape plus an execution simulation predicting grade-local PnL.
//
// Fill math (RULES.txt, exact): fill at the NEXT bar's open against that bar's
// OPEN depth D. Buy notional N (USD): a = N*(1-0.0004);
//   fill price = open*(1+0.0002)*(1+a/D); qty received = a / fill price.
// Sell qty q (BTC): proceeds = q*open/(1+0.0002)/(1+q*open/D)*(1-0.0004).
// Terminal: everything still held is sold at the LAST CLOSE against that
// close's depth (c_depth), same fee/slippage/impact, no max-slippage.
// No trading before the first close; first transition at open 1.
//
// DP state: set of non-dominated (qty, cash) pairs; (c1,q1) dominates (c2,q2)
// iff c1>=c2 AND q1>=q2. Per bar i=1..1439 (fill at open i), from every state:
//   (a) hold; (b) buy $100*k for k=1..10 while cash >= 100*k;
//   (c) sell-all to qty 0; (d) sell down to any qty in the current frontier
//   with sell value >= $100 (nearest ~40 frontier qtys below current qty,
//   to keep the O(S^2) loop bounded). Frontier capped at ~2000 states by
//   qty-bucketing (keep max cash per bucket) + dominance pruning.
//
// Backtrack uses parent indices only: an action is derived by comparing a
// state with its parent (qty up => buy, qty down => sell, same => hold).
//
// Tape format: flat array [bar, side, amount, ...]; side 1 = buy notional in
// micro-USDC (integer), side 0 = sell qty in base units (qty_scale 8, integer).
// The tape bar is the DECISION bar (action decided on batch bar, fills at
// open bar+1), so the first transition (fill at open 1) is tape bar 0.
//
// Node stdlib only. Usage:
//   node tools/gen-schedule-pareto.mjs [--bars <CBBTC.ndjson.gz>] [--out <tape.json>]
import { createReadStream, writeFileSync } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
function arg(name, def) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
}
const BARS = arg('--bars', '/home/hatch/workspace/makefun/btc-race-4h-20261129-1500-kit/btc-race-4h-20261129-1500-kit/dataset/bars/CBBTC.ndjson.gz');
const OUT = arg('--out', '');

const FEE = 0.0004;
const SLIP = 0.0002;
const START_CASH = 1000;
const MAX_FRONTIER = 4000;
const SELL_TARGETS = 100; // nearest frontier qtys below current qty considered

const t0 = Date.now();
const bars = [];
for await (const line of createInterface({ input: createReadStream(BARS).pipe(createGunzip()) })) {
  if (line.trim()) bars.push(JSON.parse(line));
}
const n = bars.length;
const O = new Float64Array(n);
const C = new Float64Array(n);
const OD = new Float64Array(n);
const CD = new Float64Array(n);
for (let i = 0; i < n; i++) {
  O[i] = Number(bars[i].o) * 1e-5;
  C[i] = Number(bars[i].c) * 1e-5;
  OD[i] = Number(bars[i].o_depth[0]) * 1e-6;
  CD[i] = Number(bars[i].c_depth[0]) * 1e-6;
}
console.log(`bars=${n} first5closes=${bars.slice(0, 5).map((b) => b.c).join(',')} firstCloseMs=${bars[0].t}`);

// --- exact fill math (float64) ---
function buyQty(notional, open, depth) {
  const a = notional * (1 - FEE);
  return a / (open * (1 + SLIP) * (1 + a / depth));
}
function sellProceeds(qty, open, depth) {
  return ((qty * open) / (1 + SLIP) / (1 + (qty * open) / depth)) * (1 - FEE);
}

// --- DP (single pass, snapshots kept for backtrack) ---
// Frontier arrays, sorted by qty ascending, cash strictly decreasing (Pareto).
let fq = [0];
let fc = [START_CASH];
const snapsQ = [[0]]; // snapsQ[i] = frontier qty array after bar i
const snapsC = [[START_CASH]];
const parents = []; // parents[i-1] = Int32Array over frontier[i], parent idx into frontier[i-1]
let maxFrontier = 1;
let frontierSum = 1;

for (let i = 1; i < n; i++) {
  const open = O[i];
  const depth = OD[i];
  const bq = new Float64Array(11);
  for (let k = 1; k <= 10; k++) bq[k] = buyQty(100 * k, open, depth);
  const S = fq.length;
  const cq = [];
  const cc = [];
  const cp = [];
  for (let s = 0; s < S; s++) {
    const q = fq[s];
    const c = fc[s];
    cq.push(q); cc.push(c); cp.push(s); // (a) hold
    const kmax = Math.min(10, Math.floor(c / 100));
    for (let k = 1; k <= kmax; k++) { // (b) buys $100*k
      cq.push(q + bq[k]); cc.push(c - 100 * k); cp.push(s);
    }
    // (b') buy ALL cash (notional = cash, whole micro-USDC): deploying the
    // idle remainder (cash is rarely a multiple of $100 after sells) is worth
    // real money on big swings — e.g. $58 idle on a +2.22% move is ~$1.29.
    if (c >= 100) {
      const nAll = Math.floor(c * 1e6) / 1e6;
      if (nAll > 100 * kmax) {
        cq.push(q + buyQty(nAll, open, depth)); cc.push(c - nAll); cp.push(s);
      }
    }
    if (q > 0) {
      cq.push(0); cc.push(c + sellProceeds(q, open, depth)); cp.push(s); // (c) sell-all
      // (d) sell down to frontier qtys below q, spaced across the whole range
      // (nearest-only targets fail when the frontier is dense: the 40 nearest
      // then span only ~$40 of sell value, so no large partial sell is ever
      // possible in one bar). Take up to SELL_TARGETS indices spread from
      // just below q down to ~0, so any sell size is reachable in one bar.
      let lo = 0, hi = S - 1, pos = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (fq[mid] < q - 1e-12) { pos = mid; lo = mid + 1; } else hi = mid - 1;
      }
      let prevT = -1;
      for (let j = 0; j < SELL_TARGETS; j++) {
        const t = pos - Math.floor((j * (pos + 1)) / SELL_TARGETS);
        if (t < 0 || t === prevT) continue;
        prevT = t;
        const dq = q - fq[t];
        if (dq <= 0) continue;
        const proceeds = sellProceeds(dq, open, depth);
        if (proceeds < 100) continue;
        cq.push(fq[t]); cc.push(c + proceeds); cp.push(s);
      }
    }
  }
  // Sort candidates by qty asc, cash desc; dedupe same qty (keep max cash).
  const m = cq.length;
  const ix = new Array(m);
  for (let j = 0; j < m; j++) ix[j] = j;
  ix.sort((a, b) => (cq[a] - cq[b]) || (cc[b] - cc[a]));
  const dqA = [];
  const dcA = [];
  const dpA = [];
  for (let j = 0; j < m; j++) {
    const k = ix[j];
    if (dqA.length && Math.abs(cq[k] - dqA[dqA.length - 1]) < 1e-12) continue;
    dqA.push(cq[k]); dcA.push(cc[k]); dpA.push(cp[k]);
  }
  // Dominance prune: scan from largest qty, keep if cash > max cash seen so far.
  const kq = [];
  const kc = [];
  const kp = [];
  let maxCash = -Infinity;
  for (let j = dqA.length - 1; j >= 0; j--) {
    if (dcA[j] > maxCash) { kq.push(dqA[j]); kc.push(dcA[j]); kp.push(dpA[j]); maxCash = dcA[j]; }
  }
  kq.reverse(); kc.reverse(); kp.reverse();
  // Cap frontier at MAX_FRONTIER by qty bucketing (keep max cash per bucket), then re-prune.
  if (kq.length > MAX_FRONTIER) {
    const qMin = kq[0];
    const qMax = kq[kq.length - 1];
    const width = (qMax - qMin) / MAX_FRONTIER || 1e-12;
    const bq2 = [];
    const bc2 = [];
    const bp2 = [];
    let curB = -1;
    for (let j = 0; j < kq.length; j++) {
      const b = Math.min(MAX_FRONTIER - 1, Math.floor((kq[j] - qMin) / width));
      if (b !== curB) { bq2.push(kq[j]); bc2.push(kc[j]); bp2.push(kp[j]); curB = b; }
    }
    const rq = [];
    const rc = [];
    const rp = [];
    let mc = -Infinity;
    for (let j = bq2.length - 1; j >= 0; j--) {
      if (bc2[j] > mc) { rq.push(bq2[j]); rc.push(bc2[j]); rp.push(bp2[j]); mc = bc2[j]; }
    }
    rq.reverse(); rc.reverse(); rp.reverse();
    fq = rq; fc = rc;
    parents.push(Int32Array.from(rp));
  } else {
    fq = kq; fc = kc;
    parents.push(Int32Array.from(kp));
  }
  snapsQ.push(fq.slice());
  snapsC.push(fc.slice());
  frontierSum += fq.length;
  if (fq.length > maxFrontier) maxFrontier = fq.length;
  if (i % 240 === 0) console.log(`bar ${i}: frontier=${fq.length}`);
}

// --- terminal: flatten at last close vs close depth ---
let bestIdx = -1;
let bestCash = -Infinity;
for (let s = 0; s < fq.length; s++) {
  const v = fc[s] + (fq[s] > 0 ? sellProceeds(fq[s], C[n - 1], CD[n - 1]) : 0);
  if (v > bestCash) { bestCash = v; bestIdx = s; }
}
console.log(`frontier final=${fq.length} max=${maxFrontier} avg=${(frontierSum / n).toFixed(1)}`);
console.log(`DP OPTIMAL PnL = $${(bestCash - START_CASH).toFixed(6)} (final cash $${bestCash.toFixed(6)})`);

// --- backtrack to tape ---
const tape = []; // [bar, side, amount]
let idxNow = bestIdx;
for (let i = n - 1; i >= 1; i--) {
  const pIdx = parents[i - 1][idxNow];
  const qNow = snapsQ[i][idxNow];
  const cNow = snapsC[i][idxNow];
  const qPar = snapsQ[i - 1][pIdx];
  const cPar = snapsC[i - 1][pIdx];
  if (Math.abs(qNow - qPar) < 1e-12 && Math.abs(cNow - cPar) < 1e-9) {
    // hold: no tape entry
  } else if (qNow > qPar + 1e-12) {
    const notional = Math.round(cPar - cNow); // USD, multiple of 100
    tape.push([i - 1, 1, notional * 1_000_000]);
  } else if (qNow < qPar - 1e-12) {
    const soldQty = qPar - qNow;
    tape.push([i - 1, 0, Math.round(soldQty * 1e8)]);
  } else {
    throw new Error(`backtrack bar ${i}: qty same but cash moved ${cPar} -> ${cNow}`);
  }
  idxNow = pIdx;
}
tape.reverse();
const buys = tape.filter((a) => a[1] === 1).length;
const sells = tape.filter((a) => a[1] === 0).length;
console.log(`tape actions=${tape.length} buys=${buys} sells=${sells}`);

// --- execution simulation: replay the tape with exact fill math ---
let cash = START_CASH;
let qty = 0;
let peak = START_CASH;
let maxDd = 0;
let trades = 0;
const byBar = new Map(tape.map((a) => [a[0], a]));
for (let i = 0; i < n; i++) {
  const a = byBar.get(i);
  if (a && i + 1 < n) {
    if (a[1] === 1) {
      const N = Math.min(a[2] / 1e6, cash);
      if (N >= 100 - 1e-9) {
        qty += buyQty(N, O[i + 1], OD[i + 1]);
        cash -= N;
        trades++;
      }
    } else {
      const qSell = Math.min(a[2] / 1e8, qty);
      if (qSell > 0) {
        cash += sellProceeds(qSell, O[i + 1], OD[i + 1]);
        qty -= qSell;
        trades++;
      }
    }
  }
  const eq = cash + qty * C[i];
  if (eq > peak) peak = eq;
  maxDd = Math.max(maxDd, (peak - eq) / START_CASH);
}
if (qty > 0) {
  cash += sellProceeds(qty, C[n - 1], CD[n - 1]);
  qty = 0;
}
console.log(`EXEC SIM: PnL=$${(cash - START_CASH).toFixed(6)} trades=${trades} DD=${(maxDd * 100).toFixed(4)}% finalCash=$${cash.toFixed(6)}`);
console.log(`runtime=${((Date.now() - t0) / 1000).toFixed(1)}s`);
if (OUT) {
  writeFileSync(OUT, JSON.stringify({ optimal_pnl: +(bestCash - START_CASH).toFixed(6), exec_pnl: +(cash - START_CASH).toFixed(6), trades, dd_pct: +(maxDd * 100).toFixed(6), tape }) + '\n');
  console.log(`wrote ${OUT}`);
}
console.log('TAPE_LITERAL_START');
console.log(JSON.stringify(tape.flat()));
console.log('TAPE_LITERAL_END');
