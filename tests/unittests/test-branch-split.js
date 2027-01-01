/* test-branch-split.js: utilities/lib/branch-split.js turns a command branch into a named function; refuses what would change
   behaviour. The parser needs bun, so the checks run in a bun driver and print one JSON line. */
import * as std from 'std';

if(!std.getenv('PATH').split(':').some(d => std.open(`${d}/bun`, 'r')?.close() === 0)) {
  console.log('test-branch-split: skipped, no bun');
  std.exit(0);
}

const check = (what, ok) => {
  if(!ok) {
    console.log(`FAIL test-branch-split: ${what}`);
    std.exit(1);
  }
};
const sh = cmd => {
  const p = std.popen(cmd, 'r');
  const out = p.readAsString();
  p.close();
  return out;
};

const dir = 'tests/.tmp-branch-split';
sh(`rm -rf '${dir}'; mkdir -p '${dir}'`);
const put = (name, text) => {
  const f = std.open(`${dir}/${name}`, 'w');
  f.puts(text);
  f.close();
};

put('fixture.js', `const out = [];
function main(opts) {
  const state = { n: 0 };
  let counter = 0;
  const run = async line => {
    const prompt = line.trim();
    let seen = 0;
    if(prompt === "/clean") {
      out.push("clean " + opts.x);
      return;
    }
    if(prompt === "/falls") {
      out.push("falls");
    }
    if(prompt === "/assigns") {
      seen++;
      return;
    }
    if(prompt === "/reads") {
      out.push(line + state.n);
      return;
    }
    if(prompt === "/loop") {
      for(const i of [1, 2]) { if(i === 1) continue; out.push(i); }
      return;
    }
    out.push("turn");
  };
  return run;
}
const run = main({ x: 7 });
for(const l of ["/clean", "/reads", "/loop", "/falls", "/none"]) await run(l);
console.log(out.join(","));
`);
put('driver.js', `import fs from 'fs';
import { parse } from '../../utilities/lib/parse.js';
import { splitBranch, applyEdits } from '../../utilities/lib/branch-split.js';
const src = fs.readFileSync('${dir}/fixture.js', 'utf8');
const ast = parse(src, { sourceType: 'module', module: true, next: true, ranges: true, loc: true });
const lineOf = s => src.slice(0, src.indexOf(s)).split('\\n').length;
const res = {};
let edits = [];
for(const [tag, key, name] of [['clean', '/clean', 'cmdClean'], ['falls', '/falls', 'cmdFalls'], ['assigns', '/assigns', 'cmdAssigns'], ['reads', '/reads', 'cmdReads'], ['loop', '/loop', 'cmdLoop']]) {
  const r = splitBranch(src, ast, { line: lineOf('"' + key + '"'), name });
  res[tag] = { ok: r.ok, errors: r.errors, params: r.params, falls: r.falls, closures: r.closures, closureWrites: r.closureWrites };
  if(r.ok) edits.push(...r.edits);
}
const src2 = 'function f(line) {\\n  const prompt = line;\\n  if(prompt === "/t") {\\n    this.x = 1;\\n    return;\\n  }\\n  if(prompt === "/a") {\\n    return arguments[0];\\n  }\\n}\\n';
const ast2 = parse(src2, { sourceType: 'module', module: true, next: true, ranges: true, loc: true });
for(const [tag, line] of [['thisUse', 3], ['argsUse', 7]]) { const r = splitBranch(src2, ast2, { line, name: 'cmdT' }); res[tag] = { ok: r.ok, errors: r.errors }; }
res.none = splitBranch(src, ast, { line: 1, name: 'x' }).ok;
const out = applyEdits(src, edits);
fs.writeFileSync('${dir}/out.js', out);
console.log(JSON.stringify(res));
`);

const res = JSON.parse(sh(`bun ${dir}/driver.js 2>&1`).trim().split('\n').pop());
check('a clean branch splits', res.clean.ok && res.clean.params.join() === 'prompt');
check('falling through is allowed and marked', res.falls.ok && res.falls.falls === true && res.clean.falls === false);
check('a closure of main is reported', res.reads.closures.join() === 'state' && res.clean.closures.join() === 'opts' && res.clean.closureWrites.length === 0);
check('this and arguments are refused', !res.thisUse.ok && /uses this/.test(res.thisUse.errors.join()) && !res.argsUse.ok && /uses arguments/.test(res.argsUse.errors.join()));
check('assigning an enclosing local is refused', !res.assigns.ok && /assigns the local seen/.test(res.assigns.errors.join()));
check('reading an enclosing local makes it a parameter', res.reads.ok && res.reads.params.join() === 'prompt,line');
check('a continue inside its own loop is fine', res.loop.ok);
check('a line outside a branch finds none', res.none === false);

const before = sh(`bun ${dir}/fixture.js 2>&1`).trim();
const after = sh(`bun ${dir}/out.js 2>&1`).trim();
check('behaviour is the same after the split', before === after && before.length > 0);
check('the output has the named functions and the one-line branch', /async function cmdClean\(prompt\)/.test(std.loadFile(`${dir}/out.js`)) && /if\(prompt === "\/clean"\) return void \(await cmdClean\(prompt\)\);/.test(std.loadFile(`${dir}/out.js`)));

sh(`rm -rf '${dir}'`);
console.log('test-branch-split: ok');
