/* bench-terminal-rewrap.js: rewrapRows() and wrapCells() of lib/terminal.js, textcode native against
 * the pure JS twin. A 10000 row history cut again from 120 to 80 cells.
 *
 *   qjsm examples/bench-terminal-rewrap.js
 */
import { rewrapRows, rewrapRowsJs, wrapCells, wrapCellsJs } from 'terminal';
import { performance } from 'perf_hooks';

const words = ['alpha', 'beta', '\x1b[31mred\x1b[0m', 'gamma', '\x1b[1;32mbold green', 'delta\x1b[0m', '漢字', 'epsilon', 'zeta'];
let seed = 7;
const rnd = n => (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) % n;

const h = { rows: [], soft: [], kinds: [], owner: [] };

while(h.rows.length < 10000) {
  let line = '';

  for(let i = 0, k = 5 + rnd(80); i < k; i++) line += words[rnd(words.length)] + ' ';

  const parts = wrapCellsJs(line, 120);

  parts.forEach((p, k) => {
    h.rows.push(p);
    h.soft.push(k < parts.length - 1);
    h.kinds.push('out');
    h.owner.push(0);
  });
}

for(const k of Object.keys(h)) h[k].length = 10000;

const time = (f, n) => {
  f();

  const t = performance.now();

  for(let i = 0; i < n; i++) f();

  return (performance.now() - t) / n;
};

const report = (what, nat, js) => console.log(`${what}: native ${nat.toFixed(3)} ms, js ${js.toFixed(3)} ms, x${(js / nat).toFixed(1)}`);

console.log('native in use:', rewrapRows !== rewrapRowsJs && wrapCells !== wrapCellsJs);
report('rewrapRows 10000 rows 120 -> 80', time(() => rewrapRows(h, 80), 20), time(() => rewrapRowsJs(h, 80), 3));

const line = words.join(' ').repeat(400);

report(`wrapCells ${line.length} chars at 80`, time(() => wrapCells(line, 80), 200), time(() => wrapCellsJs(line, 80), 20));
console.log('same result:', JSON.stringify(rewrapRows(h, 80)) === JSON.stringify(rewrapRowsJs(h, 80)));
