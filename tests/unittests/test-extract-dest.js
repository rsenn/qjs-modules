/* test-extract-dest.js: extract-js.js pins destinations from a map, skips member assignments, sorts free items first */
import * as std from 'std';

if(!std.getenv('PATH').split(':').some(d => std.open(`${d}/bun`, 'r')?.close() === 0)) {
  console.log('test-extract-dest: skipped, no bun');
  std.exit(0);
}

const check = (what, ok) => {
  if(!ok) {
    console.log(`FAIL test-extract-dest: ${what}`);
    std.exit(1);
  }
};
const sh = cmd => {
  const p = std.popen(cmd, 'r');
  const out = p.readAsString();
  p.close();
  return out;
};

const dir = 'tests/.tmp-extract-dest';
sh(`rm -rf '${dir}'; mkdir -p '${dir}'`);
const put = (name, text) => {
  const f = std.open(`${dir}/${name}`, 'w');
  f.puts(text);
  f.close();
};

put('src.js', `import { fs } from 'fs';
let counter = 0;
function bump(n) {
  counter += n;
  return counter;
}
function isGlobby(name) {
  const a = 1;
  return /[*?[]/.test(name);
}
function modelGlobish(pattern) {
  const out = [];
  for(const c of pattern) out.push(c);
  return out.join('');
}
function toString(value) {
  const text = String(value);
  return '<' + text + '>';
}
ctl.onPing = payload => {
  const text = String(payload);
  const line = 'ping: ' + text;
  return line;
};
`);
put('map.json', '{"isGlobby": "lib/match.js", "modelGlobish": "lib/match.js"}');

const run = extra => JSON.parse(sh(`bun utilities/extract-js.js ${dir}/src.js --no-ollama --no-semantic --no-color --json --all ${extra} 2>/dev/null`));
const items = run(`--dest-map=${dir}/map.json`).items;
const by = n => items.find(i => i.name === n);

check('pinned item goes to the mapped file', /match/.test(by('isGlobby')?.destination?.destFile ?? ''));
check('a second pinned item goes to its mapped file too', /match/.test(by('modelGlobish')?.destination?.destFile ?? ''));
check('a function named like an Object method is not pinned', by('toString') && !by('toString').destination?.pinned);
check('a member assignment is not listed', !by('onPing'));
check('free items come before items with local deps', items.findIndex(i => i.name === 'isGlobby') < items.findIndex(i => i.name === 'bump') || !by('bump'));

/* qjsm runs the tool too: no default import of 'os', no refusal by parse.js */
const viaQjsm = sh(`qjsm utilities/extract-js.js ${dir}/src.js --no-ollama --no-semantic --no-color --json --all 2>&1`);
check('runs under qjsm', /"name": "isGlobby"/.test(viaQjsm));

sh(`rm -rf '${dir}'`);
console.log('ok test-extract-dest');
