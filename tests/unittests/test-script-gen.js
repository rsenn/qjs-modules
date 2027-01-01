/* test-script-gen.js: the generated migration script skips a step whose names are gone, ends with one result line, runs
   the smoke test every Nth step, refuses a dirty tracked tree and rolls back newest first. Needs git and sh. */
import * as std from 'std';
import { scriptPrologue, scriptStepBlock } from '../../utilities/lib/script.js';

const check = (what, ok) => {
  if(!ok) {
    console.log(`FAIL test-script-gen: ${what}`);
    std.exit(1);
  }
};
const sh = cmd => {
  const p = std.popen(cmd, 'r');
  const out = p.readAsString();
  p.close();
  return out;
};
const dir = `${std.getenv('TMPDIR') || '/tmp'}/phalanx-script-gen-${Date.now()}`;
const put = (name, text) => {
  const f = std.open(`${dir}/${name}`, 'w');
  f.puts(text);
  f.close();
};

sh(`mkdir -p '${dir}' && cd '${dir}' && git init -q . && git config user.email t@t && git config user.name t`);
put('src.js', 'one\n');
/* the fake mover: step "gone" says not found, the others append their name */
put('mover.sh', 'case "$1" in gone) echo "function \\"gone\\" not found"; exit 1;; bad) echo boom; exit 3;; *) echo "$1" >> src.js;; esac\n');
sh(`cd '${dir}' && git add . && git commit -qm base`);

const build = (opts, names) => {
  const lines = [...scriptPrologue({ file: 'src.js', smokeTestCmd: 'echo SMOKE-%N', ...opts }, names.length)];
  names.forEach((n, i) => lines.push(...scriptStepBlock({ file: 'src.js', ...opts }, i + 1, names.length, { name: n, destLabel: 'd.js', destFile: 'd.js', argsLine: `sh mover.sh ${n}` })));
  lines.push('log "Migration complete: $STEP_DONE/' + names.length + '"');
  put('plan.sh', `#!/bin/sh\nset -eu\n${lines.join('\n')}\n`);
};
const run = () => sh(`cd '${dir}' && sh plan.sh 2>&1; echo`);
const reset = () => sh(`cd '${dir}' && rm -rf .migration-state && git checkout -q -- src.js`);

build({}, ['a', 'gone', 'b']);
let out = run();
check('a step with names gone is skipped', /step 2 skipped/.test(out));
check('the others ran', /^a$/m.test(std.loadFile(`${dir}/src.js`)) && /^b$/m.test(std.loadFile(`${dir}/src.js`)));
check('one result line at the end', /MIGRATION-RESULT: ok 3\/3\s*$/.test(out));
check('the result is kept in the state dir', /ok 3\/3/.test(std.loadFile(`${dir}/.migration-state/result`) ?? ''));

reset();
build({ smokeEvery: 2 }, ['a', 'b', 'c']);
out = run();
check('smoke runs on step 2 and the last only', (out.match(/smoke: echo/g) ?? []).length === 2 && /SMOKE-b/.test(out) && /SMOKE-c/.test(out) && !/SMOKE-a/.test(out));

reset();
build({}, ['a', 'bad', 'c']);
out = run();
check('a mover failure aborts with a result line', /the mover failed at step 2/.test(out) && /MIGRATION-RESULT: failed exit=1 after step 1\/3\s*$/.test(out));

reset();
put('src.js', 'dirty\n');
build({}, ['a']);
out = run();
check('a dirty tracked tree is refused', /tracked files have changes/.test(out) && /MIGRATION-RESULT/.test(out) === false);

sh(`rm -rf '${dir}'`);
console.log('test-script-gen: ok');
