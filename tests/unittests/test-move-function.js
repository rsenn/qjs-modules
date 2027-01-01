/* test-move-function.js: move-function.js copies function-scoped helpers, turns shared writes into setters, refuses ++/+= writers */
import * as std from 'std';

if(!std.getenv('PATH').split(':').some(d => std.open(`${d}/bun`, 'r')?.close() === 0)) {
  console.log('test-move-function: skipped, no bun');
  std.exit(0);
}

const check = (what, ok) => {
  if(!ok) {
    console.log(`FAIL test-move-function: ${what}`);
    std.exit(1);
  }
};
const sh = cmd => {
  const p = std.popen(cmd, 'r');
  const out = p.readAsString();
  p.close();
  return out;
};
const read = f => {
  const t = std.loadFile(f);
  return t ?? '';
};

const dir = 'tests/.tmp-move-function';
sh(`rm -rf '${dir}'; mkdir -p '${dir}'`);
const put = (name, text) => {
  const f = std.open(`${dir}/${name}`, 'w');
  f.puts(text);
  f.close();
};
const move = (src, spec, extra = '') => sh(`bun utilities/move-function.js ${dir}/${src} ${spec} --move --no-undo ${extra} 2>&1`);
const run = f => sh(`cd ${dir} && bun ${f} 2>&1`).trim();

/* helper */
put('h.js', 'function outer() {\n  const help = x => x * 2;\n  function inner(a) { return help(a) + 1; }\n  return inner(3);\n}\nconsole.log(outer());\n');
move('h.js', `inner:${dir}/hd.js`);
check('helper is copied to the destination', /const help = x => x \* 2/.test(read(`${dir}/hd.js`)));
check('helper move keeps the program working', run('h.js') === '7');
put('h2.js', 'function outer() {\n  const help = x => x * 2;\n  function inner(a) { return help(a) + 1; }\n  return inner(3);\n}\n');
const forced = move('h2.js', `inner:${dir}/hd2.js`, "--lift-helper='inner:help'");
check('--lift-helper is accepted', !/not found/.test(forced));

/* shared state written with plain assignments */
put('s.js', 'let counter = 0;\nfunction bump(n) {\n  counter += n;\n  return counter;\n}\nfunction reset() {\n  counter = 0;\n}\nfunction show() {\n  return counter;\n}\nbump(2); console.log(show()); reset(); console.log(show());\n');
move('s.js', `bump:${dir}/sd.js`);
const dest = read(`${dir}/sd.js`);
check('shared let is exported with a setter', /export let counter/.test(dest) && /export function setCounter/.test(dest));
check('outside writes become setter calls', /setCounter\(0\)/.test(read(`${dir}/s.js`)));
check('setter move keeps the program working', run('s.js') === '2\n0');

/* shared state written with ++: refused */
put('t.js', 'let counter = 0;\nfunction bump(n) {\n  counter += n;\n  return counter;\n}\nfunction inc() {\n  counter++;\n}\nbump(1); inc();\n');
const refused = move('t.js', `bump:${dir}/td.js`);
check('++ writer outside the moved code is refused', /ABORTED/.test(refused) && sh(`ls ${dir}/td.js 2>&1`).includes('No such'));

/* a top-level variable moves on its own (state step); a read-only one is lifted to an argument */
const prog = 'let counter = 0;\nconst cfg = { step: 2 };\nfunction bump(n) {\n  counter = counter + n * cfg.step;\n  return counter;\n}\nfunction reset() {\n  counter = 0;\n}\nfunction show() {\n  return counter + ":" + cfg.step;\n}\nbump(2); console.log(show()); reset(); console.log(show());\n';
put('p.js', prog);
check('fixture runs', run('p.js') === '4:2\n0:2');
move('p.js', `counter:${dir}/pstate.js`);
check('state step exports the variable with a setter', /export let counter/.test(read(`${dir}/pstate.js`)) && /export function setCounter/.test(read(`${dir}/pstate.js`)));
check('state step keeps the program working', run('p.js') === '4:2\n0:2');
move('p.js', `show:${dir}/pshow.js`, "--lift-arg='show:cfg'");
check('lifted top-level variable becomes a parameter', /function show\(cfg\)/.test(read(`${dir}/pshow.js`)) && !/cfg =/.test(read(`${dir}/pshow.js`)));
check('callers pass the variable', /show\(cfg\)/.test(read(`${dir}/p.js`)) && /const cfg/.test(read(`${dir}/p.js`)));
check('arg lift keeps the program working', run('p.js') === '4:2\n0:2');

/* a variable the function writes cannot be lifted to an argument */
put('w.js', 'let total = 0;\nfunction add(n) {\n  total = total + n;\n  return total;\n}\nadd(1);\n');
const blockedArg = move('w.js', `add:${dir}/wd.js`, "--lift-arg='add:total'");
check('a written variable is refused as an argument', /written by add/.test(blockedArg));

/* --lift-ctx: the closure variables travel in one object built by makeCtx() */
put('c.js', `function main(opts) {
  const tag = "T";
  let count = 0;
  async function cmdA(prompt) {
    return tag + prompt + opts.x;
  }
  async function cmdB(prompt) {
    return count + prompt + tag;
  }
  count = 5;
  return async p => (p === "a" ? await cmdA(p) : await cmdB(p));
}
const run = main({ x: 1 });
console.log(await run("a"), await run("b"));
`);
const before = run('c.js');
move('c.js', `cmdA:${dir}/cd.js`, "--lift-ctx=cmdA");
const csrc = read(`${dir}/c.js`);
check('--lift-ctx builds makeCtx in the enclosing function', /const makeCtx = \(\) => \(\{ opts, tag \}\);/.test(csrc));
check('--lift-ctx call site passes makeCtx()', /cmdA\(p, makeCtx\(\)\)/.test(csrc));
check('--lift-ctx destination destructures ctx', /export async function cmdA\(prompt, ctx\) \{\n  const \{ opts, tag \} = ctx;/.test(read(`${dir}/cd.js`)));
move('c.js', `cmdB:${dir}/cd.js`, "--lift-ctx=cmdB");
check('a second run extends makeCtx, no second factory', (read(`${dir}/c.js`).match(/const makeCtx/g) ?? []).length === 1 && /\{ opts, tag, count \}|\{ opts, tag, count|count/.test(read(`${dir}/c.js`).match(/const makeCtx[^\n]*/)[0]));
const cpatched = read(`${dir}/c.js`).replace("import", "import");
put('c.js', `import { cmdA } from './cd.js';\nimport { cmdB } from './cd.js';\n${read(`${dir}/c.js`).replace(/^import .*\n/gm, '')}`);
check('--lift-ctx keeps the program working', run('c.js') === before);

/* --ctx-runtime: no ctx parameter, `runtime` read once, an assigned variable is runtime.name, expose() lists them */
sh(`mkdir -p '${dir}/lib/session' && cp tests/fixtures/move-function/runtime.js '${dir}/lib/session/runtime.js'`);
put('r.js', `import { expose } from './lib/session/runtime.js';
let ratings = 1;
function main(opts) {
  const tag = "T";
  expose({ opts: [() => opts] });
  async function cmdA(prompt) {
    ratings = ratings + 1;
    return tag + prompt + opts.x + ratings;
  }
  return async p => await cmdA(p);
}
const run = main({ x: 1 });
console.log(await run("a"), await run("b"));
`);
const rbefore = run('r.js');
move('r.js', `cmdA:${dir}/lib/cmd.js`, `--lift-ctx='*' --ctx-runtime --runtime-module=${dir}/lib/session/runtime.js`);
const rsrc = read(`${dir}/r.js`);
check('--ctx-runtime: expose lists the names, a setter for the assigned one', /ratings: \[\(\) => ratings, v => \(ratings = v\)\]/.test(rsrc) && /tag: \[\(\) => tag\]/.test(rsrc) && !/makeCtx/.test(rsrc));
check('--ctx-runtime: the call has no extra argument', /cmdA\(p\)/.test(rsrc));
const rdest = read(`${dir}/lib/cmd.js`);
check('--ctx-runtime: runtime is read once, the assigned name goes through it', /const \{ opts, tag \} = runtime;/.test(rdest) && /runtime\.ratings = runtime\.ratings \+ 1/.test(rdest) && /import \{ runtime \} from/.test(rdest));
check('--ctx-runtime keeps the program working', run('r.js') === rbefore);

/* the mover runs under qjsm too */
put('q.js', 'function twice(x) {\n  return x * 2;\n}\nconsole.log(twice(2));\n');
sh(`qjsm utilities/move-function.js ${dir}/q.js twice:${dir}/qd.js --move --no-undo 2>&1`);
check('qjsm moves a function', /function twice/.test(read(`${dir}/qd.js`)) && run('q.js') === '4');

sh(`rm -rf '${dir}'`);

console.log('ok test-move-function');
