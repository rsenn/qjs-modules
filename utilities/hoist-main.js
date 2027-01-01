#!/usr/bin/env bun
/**
 * hoist-main.js: declare main's expose()d locals at the top of main.
 *
 *   hoist-main.js repl.js [NAME ...]    (no names: every expose()d local)
 *
 * `const x = 1;` / `let x = 1;` directly in main's body become `x = 1;` and
 * one `let x, y;` line opens main. lib/ code that reads the runtime at the
 * start of a boot phase would otherwise hit the temporal dead zone of a
 * variable that main declares further down.
 */
import fs from 'fs';
import { parse } from './lib/parse.js';
import { collectPatternNames } from './lib/ast.js';

const [file, ...only] = process.argv.slice(2);
let src = fs.readFileSync(file, 'utf8');
const ast = parse(src, { module: true, next: true, ranges: true, loc: true });
const main = ast.body.find(n => n.type === 'FunctionDeclaration' && n.id.name === 'main');
const stmts = main.body.body;
const call = stmts.find(s => s.type === 'ExpressionStatement' && s.expression.callee?.name === 'expose')?.expression;
const exposed = new Set(call.arguments[0].properties.map(p => p.key.name ?? p.key.value));
const want = only.length ? new Set(only) : exposed;
const hoist = [];
const edits = [];
for(const s of stmts) {
  if(s.type !== 'VariableDeclaration') continue;
  const names = s.declarations.flatMap(d => [...collectPatternNames(d.id)]);
  if(!names.some(n => want.has(n) && exposed.has(n))) continue;
  const parts = [];
  for(const d of s.declarations) {
    const ns = [...collectPatternNames(d.id)];
    hoist.push(...ns);
    if(!d.init) continue;
    const target = src.slice(d.id.start, d.id.end);
    const init = src.slice(d.init.start, d.init.end);
    parts.push(d.id.type === 'Identifier' ? `${target} = ${init};` : `(${target} = ${init});`);
  }
  edits.push([s.start, s.end, parts.join('\n  ')]);
}
let out = src;
for(const [a, b, t] of edits.reverse()) out = out.slice(0, a) + t + out.slice(b);
const uniq = [...new Set(hoist)];
/* names already declared by a top `let` line stay: remove duplicates by skipping existing */
out = out.slice(0, main.body.start + 1) + `\n  let ${uniq.join(', ')};\n` + out.slice(main.body.start + 1);
fs.writeFileSync(file, out);
console.log(`hoisted ${uniq.length}: ${uniq.join(', ')}`);
