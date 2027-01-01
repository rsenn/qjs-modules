#!/usr/bin/env bun
/**
 * live-reads.js: read a runtime property live, not as a snapshot.
 *
 *   live-reads.js [DIR=lib] [ENTRY...]
 *
 * `const { counter } = runtime;` at the top of a function copies the value once. When something else assigns
 * runtime.counter while the function runs (a call into another module, a callback), the later reads are stale. For every
 * name that is assigned anywhere (`runtime.name = ...`) the destructure loses the name and its uses in that function
 * become `runtime.name`. Names nothing assigns keep the cheap destructure.
 */
import fs from 'fs';
import path from 'path';
import { parse } from './lib/parse.js';
import { collectPatternNames } from './lib/ast.js';

const [dir = 'lib', ...extra] = process.argv.slice(2);
const files = [];
const wl = d => { for(const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if(f.isDirectory()) wl(p); else if(p.endsWith('.js')) files.push(p); } };
wl(dir);
files.push(...extra);
const assigned = new Set();
for(const f of files) {
  const t = fs.readFileSync(f, 'utf8');
  for(const m of t.matchAll(/(?<![\w/])runtime\.(\w+)\s*(?:=(?!=)|\+\+|--|\+=|-=|\|\|=|\?\?=)/g)) assigned.add(m[1]);
  for(const m of t.matchAll(/(?:\+\+|--)runtime\.(\w+)/g)) assigned.add(m[1]);
}

const isFn = n => /Function/.test(n.type) || n.type === 'ArrowFunctionExpression';
const bound = fn => {
  const s = new Set();
  const w = (n, top) => {
    if(!n || typeof n !== 'object') return;
    if(Array.isArray(n)) return n.forEach(x => w(x, top));
    if(n !== top && isFn(n)) { if(n.id && n.type === 'FunctionDeclaration') s.add(n.id.name); return; }
    if(n.type === 'VariableDeclaration') for(const d of n.declarations) for(const x of collectPatternNames(d.id)) s.add(x);
    if(n.type === 'ClassDeclaration' && n.id) s.add(n.id.name);
    if(n.type === 'CatchClause' && n.param) for(const x of collectPatternNames(n.param)) s.add(x);
    for(const k of Object.keys(n)) if(!['loc', 'start', 'end', 'type', 'range'].includes(k)) w(n[k], top);
  };
  for(const p of fn.params ?? []) for(const x of collectPatternNames(p)) s.add(x);
  if(fn.body) w(fn.body, fn);
  return s;
};

let changedFiles = 0, names = 0;
for(const f of files) {
  const src = fs.readFileSync(f, 'utf8');
  if(!/= runtime;/.test(src)) continue;
  const ast = parse(src.replace(/^#!.*/, m => ' '.repeat(m.length)), { module: true, next: true, ranges: true, loc: true });
  const edits = [];
  const visitFn = fn => {
    const stmts = fn.body?.type === 'BlockStatement' ? fn.body.body : [];
    const map = new Map(); /* local -> property */
    for(const st of stmts) {
      if(st.type !== 'VariableDeclaration' || st.declarations.length !== 1) continue;
      const d = st.declarations[0];
      if(d.init?.type !== 'Identifier' || d.init.name !== 'runtime' || d.id.type !== 'ObjectPattern') continue;
      const keep = [];
      let any = false;
      for(const p of d.id.properties) {
        if(p.type === 'Property' && !p.computed && p.key.type === 'Identifier' && p.value.type === 'Identifier' && assigned.has(p.key.name)) { map.set(p.value.name, p.key.name); any = true; }
        else keep.push(src.slice(p.start, p.end));
      }
      if(!any) continue;
      edits.push([st.start, st.end, keep.length ? `const { ${keep.join(', ')} } = runtime;` : '']);
    }
    if(!map.size) return;
    const own = new Set([...bound(fn)].filter(n => !map.has(n)));
    const visit = (n, parent, key, shadow) => {
      if(!n || typeof n !== 'object') return;
      if(Array.isArray(n)) return n.forEach(x => visit(x, parent, key, shadow));
      if(typeof n.type !== 'string') return;
      let sh = shadow;
      if(n !== fn && isFn(n)) { sh = new Set([...shadow, ...bound(n)]); if(n.type === 'FunctionExpression' && n.id) sh.add(n.id.name); }
      if(n.type === 'VariableDeclaration' && n.declarations.length === 1 && n.declarations[0].init?.name === 'runtime' && n.declarations[0].id.type === 'ObjectPattern') return;
      if(n.type === 'Identifier' && map.has(n.name) && !sh.has(n.name)) {
        if(parent?.type === 'MemberExpression' && key === 'property' && !parent.computed) return;
        if(parent?.type === 'Property' && key === 'key' && !parent.computed && !parent.shorthand) return;
        const rep = `runtime.${map.get(n.name)}`;
        edits.push([n.start, n.end, parent?.type === 'Property' && parent.shorthand && key === 'value' ? `${n.name}: ${rep}` : rep]);
        return;
      }
      for(const k of Object.keys(n)) if(!['loc', 'start', 'end', 'type', 'range'].includes(k)) visit(n[k], n, k, sh);
    };
    visit(fn.body, fn, 'body', own);
    names += map.size;
  };
  const walk = n => {
    if(!n || typeof n !== 'object') return;
    if(Array.isArray(n)) return n.forEach(walk);
    if(typeof n.type !== 'string') return;
    if(isFn(n)) visitFn(n);
    for(const k of Object.keys(n)) if(!['loc', 'start', 'end', 'type', 'range'].includes(k)) walk(n[k]);
  };
  walk(ast);
  if(!edits.length) continue;
  let out = src;
  /* drop overlapping edits: an identifier edit inside a removed/replaced destructure cannot exist (skipped above) */
  for(const [a, b, t] of edits.sort((x, y) => y[0] - x[0])) out = out.slice(0, a) + t + out.slice(b);
  fs.writeFileSync(f, out);
  changedFiles++;
}
console.log(`live-reads: ${names} names read live in ${changedFiles} files (${assigned.size} runtime names are assigned somewhere)`);
