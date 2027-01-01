/* test-extract-tui.js: the planner TUI of extract-js.js on a pty: add a function, decide a declaration, write the plan */
import * as std from 'std';

if(!std.getenv('PATH').split(':').some(d => std.open(`${d}/bun`, 'r')?.close() === 0)) {
  console.log('test-extract-tui: skipped, no bun');
  std.exit(0);
}

const check = (what, ok) => {
  if(!ok) {
    console.log(`FAIL test-extract-tui: ${what}`);
    std.exit(1);
  }
};
const sh = cmd => {
  const p = std.popen(cmd, 'r');
  const out = p.readAsString();
  p.close();
  return out;
};
const read = f => std.loadFile(f) ?? '';

const dir = 'tests/.tmp-tui';
sh(`rm -rf '${dir}' .migration-plan.json .migration-plan.sh; mkdir -p '${dir}'`);
const f = std.open(`${dir}/src.js`, 'w');
f.puts(`let counter = 0;
const cfg = { step: 2 };
function bump(n) {
  counter = counter + n * cfg.step;
  return counter;
}
function show() {
  return counter;
}
console.log(bump(1), show());
`);
f.close();

/* type bump, keep the search, Space adds; Tab to needs, down to cfg, a = argument; Tab to plan, w writes */
const keys = "(sleep 5; printf 'bump\\r'; sleep 1; printf ' '; sleep 1; printf '\\t'; sleep 1; printf '\\033[B'; sleep 1; printf 'a'; sleep 1; printf '\\t'; sleep 1; printf 'w'; sleep 2; printf '\\003'; sleep 1)";
sh(`${keys} | timeout 60 script -qec "bun utilities/extract-js.js ${dir}/src.js --no-semantic --tui" /dev/null >/dev/null 2>&1`);

const spec = read('.migration-plan.json');
check('the plan was saved', spec.length > 0);
const j = JSON.parse(spec);
check('bump is the first step', j.steps?.[0]?.names?.[0] === 'bump');
check('cfg is lifted to an argument', j.decls?.cfg?.mode === 'arg');
const script = read('.migration-plan.sh');
check('w wrote the script', /--lift-arg=bump:cfg/.test(script) && /move-function.js/.test(script));

sh(`rm -rf '${dir}' .migration-plan.json .migration-plan.sh`);
console.log('ok test-extract-tui');
