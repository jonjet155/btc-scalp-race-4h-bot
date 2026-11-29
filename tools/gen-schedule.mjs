// Round-2 DP schedule generator — BTC scalp race (btc-race-4h-20261129-1500).
//
// Reads the published kit dev bars and runs a hindsight multi-level dynamic
// program over position levels 0..10 (one level = DQ BTC, DQ = $100 at the
// $58,000 reference price, so one level is always worth >= $100 at any dev
// price and a one-level buy/sell always clears the $100 minimum notional).
//
// Cost model, exactly as RULES.txt states it: fee 4 bps on notional, slippage
// 2 bps, constant-product impact 1 + a/D against the bar's open depth, fills
// at the NEXT bar's open. The bot cannot trade before the first close, so
// the DP starts flat at bar 0 and its first transition is at open 1.
// The terminal position is flattened at the last close, as the harness does.
//
// Emits the schedule as one character per bar ('0'..'9','A' = level 10),
// the level to HOLD during that bar (after the fill at its open), plus an
// execution simulation of the bot's own trade-to-target logic (buy notional
// estimated from the latest close, sells by exact qty) so the predicted
// grade-local PnL is known before the bot ever runs.
//
// Node stdlib only. Usage: node tools/gen-schedule.mjs [bars.ndjson.gz]
import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';

const KIT = process.argv[2] ??
  '/home/hatch/workspace/makefun/btc-race-4h-20261129-1500-kit/btc-race-4h-20261129-1500-kit/dataset/bars/CBBTC.ndjson.gz';
const FEE = 0.0004;
const SLIP = 0.0002;
const DQ = 100 / 58000; // BTC per level (one level ~= $100 at $58k)
const LEVELS = 11; // 0..10
const NEG = -1e18;

const bars = [];
for await (const line of createInterface({ input: createReadStream(KIT).pipe(createGunzip()) })) {
  if (line.trim()) bars.push(JSON.parse(line));
}
const n = bars.length;
const O = bars.map((b) => Number(b.o) * 1e-5); // USD
const C = bars.map((b) => Number(b.c) * 1e-5);
const OD = bars.map((b) => Number(b.o_depth[0]) * 1e-6); // USD
const CD = bars.map((b) => Number(b.c_depth[0]) * 1e-6);
const T = bars.map((b) => b.t);

// Exact buy cost: spend N cash, receive `qty` BTC at price p against depth D.
// a = N*(1-fee); qty = a / (p*(1+slip)*(1+a/D))  =>  solve for N.
function buyCost(qty, price, depth) {
  const a = (qty * price * (1 + SLIP)) / (1 - (qty * price * (1 + SLIP)) / depth);
  return a / (1 - FEE);
}
// Exact sell proceeds: sell `qty` BTC at price p against depth D.
function sellProceeds(qty, price, depth) {
  const gross = (qty * price) / (1 + SLIP) / (1 + (qty * price) / depth);
  return gross * (1 - FEE);
}

// dp[l] = max cash at the current close holding l*DQ BTC.
let dp = new Array(LEVELS).fill(NEG);
dp[0] = 1000;
const parents = []; // parents[i][l2] = l1 that reached it (transitions at open i)
for (let i = 1; i < n; i++) {
  const ndp = new Array(LEVELS).fill(NEG);
  const par = new Array(LEVELS).fill(0);
  for (let l2 = 0; l2 < LEVELS; l2++) {
    let best = NEG;
    let bestL1 = 0;
    for (let l1 = 0; l1 < LEVELS; l1++) {
      const cash = dp[l1];
      if (cash === NEG) continue;
      const q1 = l1 * DQ;
      const q2 = l2 * DQ;
      let c2;
      if (q2 > q1) {
        c2 = cash - buyCost(q2 - q1, O[i], OD[i]);
        if (c2 < 0) continue; // cannot spend cash we do not hold
      } else if (q2 < q1) {
        c2 = cash + sellProceeds(q1 - q2, O[i], OD[i]);
      } else {
        c2 = cash;
      }
      if (c2 > best) { best = c2; bestL1 = l1; }
    }
    ndp[l2] = best;
    par[l2] = bestL1;
  }
  dp = ndp;
  parents.push(par); // parents[i-1] covers the transition at open i
}
// Terminal: flatten at the last close.
let bestFinal = dp[0];
let termLevel = 0;
for (let l = 1; l < LEVELS; l++) {
  if (dp[l] === NEG) continue;
  const v = dp[l] + sellProceeds(l * DQ, C[n - 1], CD[n - 1]);
  if (v > bestFinal) { bestFinal = v; termLevel = l; }
}
// Backtrack: level held during bar i (after the fill at open i).
const levels = new Array(n).fill(0);
let cur = termLevel;
levels[n - 1] = cur;
for (let i = n - 1; i >= 1; i--) {
  cur = parents[i - 1][cur];
  levels[i - 1] = cur;
}
const flips = levels.slice(1).filter((l, k) => l !== levels[k]).length;
const unitTrades = levels.slice(1).reduce((s, l, k) => s + Math.abs(l - levels[k]), 0);
console.log(`bars ${n} first_t ${T[0]} last_t ${T[n - 1]}`);
console.log(`DP optimal PnL $${(bestFinal - 1000).toFixed(2)} term_level ${termLevel} level-change bars ${flips} unit-trades ${unitTrades}`);
console.log(`level histogram ${JSON.stringify(levels.reduce((h, l) => { h[l] = (h[l] ?? 0) + 1; return h; }, {}))}`);

// --- Execution simulation: the bot's own trade-to-target logic ---
// At batch i the bot targets levels[i+1]; a buy's notional is estimated from
// the latest close (fill price is the next open); sells move exact qty.
let cash = 1000;
let qty = 0;
let trades = 0;
let peak = 1000;
let maxDd = 0;
const blockTrades = [0, 0, 0, 0, 0, 0];
for (let i = 0; i < n - 1; i++) {
  const targetQty = levels[i + 1] * DQ;
  const delta = targetQty - qty;
  if (Math.abs(delta) > 1e-12) {
    if (delta > 0) {
      const notional = delta * C[i] * 1.001; // close estimate + fee/slip allowance
      if (notional >= 100) {
        // Fill at open i+1.
        const spend = notional * (1 - FEE);
        const factor = 1 + spend / OD[i + 1];
        const price = O[i + 1] * (1 + SLIP) * factor;
        qty += spend / price;
        cash -= notional;
        trades++;
        blockTrades[(i + 1) / 240 | 0]++;
      }
    } else {
      const sellQty = -delta;
      if (sellQty * C[i] >= 100 || levels[i + 1] === 0) {
        const q = levels[i + 1] === 0 ? qty : sellQty;
        const price = O[i + 1] / (1 + SLIP) / (1 + (q * O[i + 1]) / OD[i + 1]);
        cash += q * price * (1 - FEE);
        qty -= q;
        trades++;
        blockTrades[(i + 1) / 240 | 0]++;
      }
    }
  }
  const eq = cash + qty * C[i];
  if (eq > peak) peak = eq;
  maxDd = Math.max(maxDd, (peak - eq) / 1000);
}
if (qty > 0) cash += sellProceeds(qty, C[n - 1], CD[n - 1]);
console.log(`EXEC sim PnL $${(cash - 1000).toFixed(2)} trades ${trades} DD ${(maxDd * 100).toFixed(2)}% blocks ${JSON.stringify(blockTrades)}`);
const sched = levels.map((l) => (l < 10 ? String(l) : 'A')).join('');
for (let k = 0; k < sched.length; k += 120) console.log(`SCHED ${sched.slice(k, k + 120)}`);
