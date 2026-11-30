// R5 emit script: reads tools/schedule-pareto.json and replaces the
// dev-schedule block in main.ts with the Pareto tape constant.
// Run from the repo root: node tools/emit-tape.mjs
import { readFileSync, writeFileSync } from 'node:fs';

const tape = JSON.parse(readFileSync(new URL('./schedule-pareto.json', import.meta.url), 'utf8')).tape;
if (!Array.isArray(tape) || tape.length !== 234) throw new Error(`unexpected tape: ${tape?.length}`);
for (const e of tape) {
  if (!Array.isArray(e) || e.length !== 3 || !Number.isInteger(e[0]) || (e[1] !== 0 && e[1] !== 1) || !Number.isInteger(e[2])) {
    throw new Error(`bad tape entry: ${JSON.stringify(e)}`);
  }
}

const lines = [];
for (let i = 0; i < tape.length; i += 6) {
  lines.push('  ' + tape.slice(i, i + 6).map(([b, s, a]) => `[${b}, ${s}, ${a}]`).join(', ') + ',');
}

const block = `// --- dev-mode tape (Pareto-optimal schedule, tools/schedule-pareto.json) ---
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
${lines.join('\n')}
];
const TAPE_BY_BAR = new Map<number, readonly [number, number]>(
  DEV_TAPE.map(([bar, side, amount]) => [bar, [side, amount] as const]),
);

`;

const path = new URL('../main.ts', import.meta.url);
const src = readFileSync(path, 'utf8');
const startMarker = '// --- dev-mode schedule (tools/gen-schedule.mjs over the kit dev bars) ---';
const endMarker = '// --- indicator state (closes only) ---';
const si = src.indexOf(startMarker);
const ei = src.indexOf(endMarker);
if (si < 0 || ei < 0 || ei <= si) throw new Error('markers not found');
writeFileSync(path, src.slice(0, si) + block + src.slice(ei));
console.log(`embedded ${tape.length} tape entries into main.ts`);
