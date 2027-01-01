#!/usr/bin/env bun
/**
 * wrap-phase.js: wrap a run of statements of main's body into one async
 * function, so utilities/move-function.js can lift it into lib/.
 *
 *   wrap-phase.js repl.js NAME FROM_LINE TO_LINE
 *
 * The statements of main that start in FROM_LINE..TO_LINE become
 * `async function NAME() {...}` followed by `await NAME();`. A const/let
 * declared there and read anywhere else in the file (a later phase, the
 * expose table, a closure) is hoisted: `let x;` at the top of main, and
 * the declaration becomes an assignment. Function declarations stay in main.
 * A `return` in the range is refused.
 */
import fs from 'fs';
import { parse } from './lib/parse.js';
import { collectPatternNames, walkAst } from './lib/ast.js';

const [file, name, fromArg, toArg] = process.argv.slice(2);
const from = +fromArg, to = +toArg;
let src = fs.readFileSync(file, 'utf8');
const ast = parse(src, { module: true, next: true, ranges: true, loc: true });
const main = ast.body.find(n => n.type === 'FunctionDeclaration' && n.id.name === 'main');
const stmts = main.body.body;
const inRange = stmts.filter(s => s.loc.start.line >= from && s.loc.start.line <= to);
if(!inRange.length) { console.error('no statements in range'); process.exit(1); }
const isExpose = s => s.type === 'ExpressionStatement' && s.expression.callee?.name === 'expose';
const wrapped = inRange.filter(s => s.type !== 'FunctionDeclaration' && !isExpose(s));
const kept = inRange.filter(s => s.type === 'FunctionDeclaration' || isExpose(s));
const first = inRange[0], last = inRange.at(-1);
if(stmts.slice(stmts.indexOf(first), stmts.indexOf(last) + 1).some(s => !inRange.includes(s))) { console.error('range is not contiguous'); process.exit(1); }

/* a return directly in the range (not in a nested function) */
for(const s of wrapped) {
  let bad = false;
  const walk = (n, inFn) => {
    if(!n || typeof n !== 'object') return;
    if(Array.isArray(n)) return n.forEach(x => walk(x, inFn));
    if(n.type === 'ReturnStatement' && !inFn) bad = true;
    const fn = /Function/.test(n.type) || n.type === 'ArrowFunctionExpression';
    for(const k of Object.keys(n)) if(!['loc', 'start', 'end', 'type'].includes(k)) walk(n[k], inFn || fn);
  };
  walk(s, false);
  if(bad) { console.error(`return at line ${s.loc.start.line}: not wrappable`); process.exit(1); }
}

/* names declared by the wrapped statements */
const declared = new Map(); /* name -> kind */
for(const s of wrapped) if(s.type === 'VariableDeclaration') for(const d of s.declarations) for(const n of collectPatternNames(d.id)) declared.set(n, s.kind);

/* identifiers read or written outside the wrapped statements */
const outside = new Set();
const skip = new Set(wrapped);
const visit = (n, parent, key) => {
  if(skip.has(n)) return 'skip';
  if(n.type === 'Identifier') {
    if(parent?.type === 'MemberExpression' && key === 'property' && !parent.computed) return;
    if(parent?.type === 'Property' && key === 'key' && !parent.computed) return;
    outside.add(n.name);
  }
};
const walkOut = (n, parent, key) => {
  if(!n || typeof n !== 'object') return;
  if(Array.isArray(n)) return n.forEach(x => walkOut(x, parent, key));
  if(typeof n.type === 'string') { if(visit(n, parent, key) === 'skip') return; }
  for(const k of Object.keys(n)) if(!['loc', 'start', 'end', 'type', 'range'].includes(k)) walkOut(n[k], n, k);
};
walkOut(ast);
const hoist = [...declared.keys()].filter(n => outside.has(n));

/* rewrite the wrapped statements */
const edits = []; /* [start, end, text] */
for(const s of wrapped) {
  if(s.type !== 'VariableDeclaration') continue;
  const parts = [];
  let needs = false;
  for(const d of s.declarations) {
    const names = [...collectPatternNames(d.id)];
    if(names.some(n => hoist.includes(n))) needs = true;
  }
  if(!needs) continue;
  for(const d of s.declarations) {
    const names = [...collectPatternNames(d.id)];
    const target = src.slice(d.id.start, d.id.end);
    if(!d.init) { parts.push(null); continue; }
    const init = src.slice(d.init.start, d.init.end);
    const isPattern = d.id.type !== 'Identifier';
    /* some names of a pattern may stay local: hoist the whole pattern, they are cheap */
    for(const n of names) if(!hoist.includes(n)) hoist.push(n);
    parts.push(isPattern ? `(${target} = ${init});` : `${target} = ${init};`);
  }
  edits.push([s.start, s.end, parts.filter(Boolean).join('\n')]);
}
const body = [];
let cur = first.start;
const text = (a, b) => src.slice(a, b);
/* build the wrapped text with the edits applied */
let inner = '';
let pos = wrapped[0].start;
for(const s of wrapped) {
  const e = edits.find(x => x[0] === s.start);
  inner += text(pos, s.start);
  inner += e ? e[2] : text(s.start, s.end);
  pos = s.end;
}
const keptText = kept.map(s => text(s.start, s.end)).join('\n\n');
const indent = '  ';
const fn = `${keptText ? `${keptText}\n\n` : ''}${indent}async function ${name}() {\n${inner.split('\n').map(l => l).join('\n').replace(/^\s*/, indent + '  ')}\n${indent}}\n${indent}await ${name}();`;
const hoistLine = hoist.length ? `${indent}let ${[...new Set(hoist)].join(', ')};\n` : '';
/* replace [first.start, last.end] and insert the hoist line at the top of main's body */
const out = src.slice(0, main.body.start + 1) + `\n${hoistLine}` + src.slice(main.body.start + 1, first.start) + fn + src.slice(last.end);
fs.writeFileSync(file, out);
console.log(`wrapped ${wrapped.length} statements as ${name}; hoisted ${hoist.length}: ${hoist.join(', ')}`);
