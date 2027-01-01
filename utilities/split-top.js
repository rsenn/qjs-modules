#!/usr/bin/env bun
/**
 * split-top.js: move repl.js's remaining top-level declarations into lib/
 * state modules and drop the expose() table.
 *
 *   split-top.js repl.js MAP.json [--dry]
 *
 * MAP.json: { "lib/session/state.js": ["name", ...], ... } (a name is a
 * declared name, or the callee of a top-level call statement).
 *
 * A name that is assigned after its declaration (or is a hoisted local of
 * main) becomes a property of the runtime object: `runtime.name = init;`.
 * Everything else is `export`ed by its new module, and the lib files that
 * read it through runtime import it instead.
 */
import fs from 'fs';
import path from 'path';
import { parse } from './lib/parse.js';
import { collectPatternNames } from './lib/ast.js';

const [file, mapFile, ...flags] = process.argv.slice(2);
const dry = flags.includes('--dry');
const map = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
let src = fs.readFileSync(file, 'utf8');
const ast = parse(src, { module: true, next: true, ranges: true, loc: true });
const text = n => src.slice(n.start, n.end);

const destOf = new Map();
for(const [dest, names] of Object.entries(map)) for(const n of names) destOf.set(n, dest);

/* imports of repl.js: local name -> { module (path from repl.js dir), spec } */
const imports = new Map();
for(const n of ast.body) if(n.type === 'ImportDeclaration') for(const s of n.specifiers) imports.set(s.local.name, { module: n.source.value, imported: s.type === 'ImportSpecifier' ? s.imported.name : s.type === 'ImportDefaultSpecifier' ? 'default' : '*', kind: s.type });

const main = ast.body.find(n => n.type === 'FunctionDeclaration' && n.id.name === 'main');
const mainLets = new Set();
for(const s of main.body.body) if(s.type === 'VariableDeclaration') for(const d of s.declarations) for(const n of collectPatternNames(d.id)) mainLets.add(n);

/* top-level statements to move */
const moved = []; /* { stmt, names, dest, kind } */
const topNames = new Map(); /* name -> moved entry */
for(const st of ast.body) {
  if(st.type === 'ImportDeclaration' || st === main) continue;
  let names = [], kind;
  let d = st;
  if(st.type === 'ExportNamedDeclaration' && st.declaration) d = st.declaration;
  if(d.type === 'FunctionDeclaration') { names = [d.id.name]; kind = 'fn'; }
  else if(d.type === 'VariableDeclaration') { names = d.declarations.flatMap(x => [...collectPatternNames(x.id)]); kind = 'var'; }
  else if(d.type === 'ExpressionStatement' && d.expression.type === 'CallExpression' && d.expression.callee.type === 'Identifier' && destOf.has(d.expression.callee.name)) { names = [d.expression.callee.name]; kind = 'call'; }
  else continue;
  const dest = names.map(n => destOf.get(n)).find(Boolean);
  if(!dest) continue;
  const e = { stmt: st, d, names, dest, kind, exported: st.type === 'ExportNamedDeclaration' };
  moved.push(e);
  if(kind !== 'call') for(const n of names) topNames.set(n, e);
}
const unmapped = ast.body.filter(st => !moved.some(m => m.stmt === st) && st.type !== 'ImportDeclaration' && st !== main && !(st.type === 'TryStatement')).map(st => text(st).slice(0, 60));
if(unmapped.length) console.log('left in repl.js:', unmapped.join(' | '));

/* names assigned after their declaration, anywhere in repl.js */
const assigned = new Set(mainLets);
const walk = (n, f, parent = null, key = null) => {
  if(!n || typeof n !== 'object') return;
  if(Array.isArray(n)) { n.forEach(x => walk(x, f, parent, key)); return; }
  if(typeof n.type === 'string') f(n, parent, key);
  for(const k of Object.keys(n)) if(!['loc', 'start', 'end', 'type', 'range'].includes(k)) walk(n[k], f, n, k);
};
walk(ast, n => {
  if(n.type === 'AssignmentExpression') for(const x of collectPatternNames(n.left)) assigned.add(x);
  if(n.type === 'UpdateExpression' && n.argument.type === 'Identifier') assigned.add(n.argument.name);
  if((n.type === 'ForInStatement' || n.type === 'ForOfStatement') && n.left.type !== 'VariableDeclaration') for(const x of collectPatternNames(n.left)) assigned.add(x);
});
/* ... and the ones lib/ assigns through the runtime */
const libFiles = [];
const wl = d => { for(const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if(f.isDirectory()) wl(p); else if(p.endsWith('.js')) libFiles.push(p); } };
wl('lib');
for(const f of libFiles) {
  const t = fs.readFileSync(f, 'utf8');
  for(const m of t.matchAll(/(?<![\w/])runtime\.(\w+)\s*(?:=(?!=)|\+\+|--|\+=|-=)/g)) assigned.add(m[1]);
  for(const m of t.matchAll(/(?:\+\+|--)runtime\.(\w+)/g)) assigned.add(m[1]);
}
/* a setter in the expose table means lib assigns it */
const exposeStmt = main.body.body.find(s => s.type === 'ExpressionStatement' && s.expression.callee?.name === 'expose');
const exposed = new Map();
for(const p of exposeStmt.expression.arguments[0].properties) { const nm = p.key.name ?? p.key.value; exposed.set(nm, p.value.elements.length > 1); if(p.value.elements.length > 1) assigned.add(nm); }

const isProp = n => mainLets.has(n) || (topNames.get(n)?.kind === 'var' && topNames.get(n).d.kind === 'let' && assigned.has(n)) || (topNames.get(n)?.kind === 'var' && assigned.has(n));

/* scope-aware identifier rewrite: refs to names in `table` inside text of node range */
const bound = fn => {
  const s = new Set();
  const w = (n, top) => {
    if(!n || typeof n !== 'object') return;
    if(Array.isArray(n)) return n.forEach(x => w(x, top));
    if(n !== top && /Function/.test(n.type) || (n !== top && n.type === 'ArrowFunctionExpression')) { if(n.id && n.type !== 'FunctionExpression') s.add(n.id.name); return; }
    if(n.type === 'VariableDeclaration') for(const d of n.declarations) for(const x of collectPatternNames(d.id)) s.add(x);
    if(n.type === 'FunctionDeclaration') s.add(n.id.name);
    if(n.type === 'ClassDeclaration') s.add(n.id.name);
    if(n.type === 'CatchClause' && n.param) for(const x of collectPatternNames(n.param)) s.add(x);
    for(const k of Object.keys(n)) if(!['loc', 'start', 'end', 'type', 'range'].includes(k)) w(n[k], top);
  };
  for(const p of fn.params) for(const x of collectPatternNames(p)) s.add(x);
  w(fn.body, fn);
  return s;
};
function rewriteRefs(node, resolve) {
  /* returns list of [start,end,replacement] for identifier references in node */
  const edits = [];
  const visit = (n, parent, key, shadow) => {
    if(!n || typeof n !== 'object') return;
    if(Array.isArray(n)) return n.forEach(x => visit(x, parent, key, shadow));
    if(typeof n.type !== 'string') return;
    let sh = shadow;
    if(/Function/.test(n.type) || n.type === 'ArrowFunctionExpression') { sh = new Set([...shadow, ...bound(n)]); if(n.type === 'FunctionExpression' && n.id) sh.add(n.id.name); }
    if(n.type === 'Identifier') {
      if(parent?.type === 'MemberExpression' && key === 'property' && !parent.computed) return;
      if(parent?.type === 'Property' && key === 'key' && !parent.computed && !parent.shorthand) return;
      if(parent?.type === 'MethodDefinition' && key === 'key' && !parent.computed) return;
      if(sh.has(n.name)) return;
      const rep = resolve(n.name);
      if(rep) {
        if(parent?.type === 'Property' && parent.shorthand && key === 'value') edits.push([n.start, n.end, `${n.name}: ${rep}`]);
        else edits.push([n.start, n.end, rep]);
      }
      return;
    }
    for(const k of Object.keys(n)) if(!['loc', 'start', 'end', 'type', 'range'].includes(k)) visit(n[k], n, k, sh);
  };
  visit(node, null, null, new Set());
  return edits;
}
const applyEdits = (base, baseStart, edits) => {
  let out = base;
  for(const [a, b, t] of [...edits].sort((x, y) => y[0] - x[0])) out = out.slice(0, a - baseStart) + t + out.slice(b - baseStart);
  return out;
};

const rel = (from, to) => { let r = path.relative(path.dirname(from), to); if(!r.startsWith('.')) r = './' + r; return r; };
const modOfImport = (spec) => path.normalize(spec.module);

const outFiles = new Map(); /* dest -> { imports:Set(lines), body:[] } */
const getOut = d => { if(!outFiles.has(d)) outFiles.set(d, { imports: new Map(), body: [], needsRuntime: false }); return outFiles.get(d); };

const pendingDeclDocs = new Map();
for(const e of moved) {
  const out = getOut(e.dest);
  const importsNeeded = new Set(); /* local names of repl imports used */
  const crossImports = new Map(); /* name -> dest module */
  const resolve = nm => {
    if(topNames.has(nm)) {
      const t = topNames.get(nm);
      if(isProp(nm)) { out.needsRuntime = true; return `runtime.${nm}`; }
      if(t.dest !== e.dest) crossImports.set(nm, t.dest);
      return null;
    }
    if(mainLets.has(nm)) { out.needsRuntime = true; return `runtime.${nm}`; }
    if(imports.has(nm)) importsNeeded.add(nm);
    return null;
  };
  let edits = rewriteRefs(e.d.kind ? e.d : e.d, resolve);
  /* declaration forms */
  let t = text(e.stmt);
  const base = e.stmt.start;
  if(e.kind === 'var') {
    /* drop edits on the declared ids themselves */
    const idRanges = e.d.declarations.flatMap(d => [d.id]).map(i => [i.start, i.end]);
    edits = edits.filter(([a]) => !idRanges.some(([s, en]) => a >= s && a < en));
    let body = applyEdits(t, base, edits);
    const decls = e.d.declarations;
    const parts = [];
    for(const dcl of decls) {
      const nm = dcl.id.name;
      const initText = dcl.init ? applyEdits(text(dcl.init), dcl.init.start, edits.filter(([a]) => a >= dcl.init.start && a < dcl.init.end)) : null;
      /* leading comments are lost: keep the statement's own preceding comment via the slice below */
      if(isProp(nm)) { if(initText != null) { out.needsRuntime = true; parts.push(`runtime.${nm} = ${initText};`); } }
      else parts.push(`export ${e.d.kind === 'let' ? 'const' : e.d.kind} ${nm} = ${initText};`);
    }
    out.body.push({ start: e.stmt.start, text: parts.join('\n') });
  } else if(e.kind === 'fn') {
    const nm = e.d.id.name;
    let body = applyEdits(t.replace(/^export\s+/, ''), base, edits.filter(([a]) => a >= e.d.start).map(([a, b, r]) => [a - (e.d.start - e.stmt.start) + (e.d.start - e.stmt.start), b, r]));
    out.body.push({ start: e.stmt.start, text: (e.exported || !isProp(nm) ? 'export ' : 'export ') + applyEdits(text(e.d), e.d.start, edits) });
  } else {
    out.body.push({ start: e.stmt.start, text: applyEdits(t, base, edits) });
  }
  for(const nm of importsNeeded) out.imports.set(nm, imports.get(nm));
  for(const [nm, d] of crossImports) out.imports.set(`@${nm}`, { module: d, imported: nm, cross: true });
}

/* comments before each moved statement: keep them (text between previous statement end and this start that is a comment) */
const allStmts = ast.body;
const commentBefore = st => {
  const i = allStmts.indexOf(st);
  const prevEnd = i > 0 ? allStmts[i - 1].end : 0;
  const gap = src.slice(prevEnd, st.start);
  const m = gap.match(/(\/\*[\s\S]*?\*\/\s*|\/\/[^\n]*\n\s*)+$/);
  return m ? m[0].trim() + '\n' : '';
};

/* write the modules */
const results = [];
for(const [dest, out] of outFiles) {
  const lines = [];
  const bySrc = new Map();
  for(const [key, spec] of out.imports) {
    const target = spec.cross ? spec.module : path.normalize(path.join(path.dirname(file), spec.module));
    const r = rel(dest, target);
    const entry = bySrc.get(r) ?? { named: [], star: null, def: null };
    if(spec.kind === 'ImportNamespaceSpecifier') entry.star = key; else if(spec.imported === 'default') entry.def = key; else entry.named.push(spec.cross ? spec.imported : (spec.imported === key ? key : `${spec.imported} as ${key}`));
    bySrc.set(r, entry);
  }
  /* repl.js's own file-relative imports: modules and bare ones (std, os) stay bare */
  for(const [r0, en] of [...bySrc]) {
    /* a bare module specifier was rebased wrongly: fix */
  }
  const rewritten = [];
  for(const [key, spec] of out.imports) {
    if(spec.cross) continue;
    if(!spec.module.startsWith('.')) { /* bare */ }
  }
  results.push({ dest, out, bySrc });
}

/* second pass: build text (bare modules need care) */
for(const { dest, out } of results) {
  const importLines = [];
  const groups = new Map();
  for(const [key, spec] of out.imports) {
    let modPath;
    if(spec.cross) modPath = rel(dest, spec.module);
    else if(spec.module.startsWith('.')) modPath = rel(dest, path.normalize(path.join(path.dirname(file), spec.module)));
    else modPath = spec.module;
    const g = groups.get(modPath) ?? { named: [], star: null, def: null };
    if(spec.kind === 'ImportNamespaceSpecifier') g.star = key;
    else if(spec.imported === 'default') g.def = key;
    else g.named.push(spec.cross ? spec.imported : spec.imported === key ? key : `${spec.imported} as ${key}`);
    groups.set(modPath, g);
  }
  for(const [mp, g] of groups) {
    if(mp === rel(dest, dest)) continue;
    const parts = [];
    if(g.def) parts.push(g.def);
    if(g.star) parts.push(`* as ${g.star}`);
    if(g.named.length) parts.push(`{ ${[...new Set(g.named)].join(', ')} }`);
    importLines.push(`import ${parts.join(', ')} from '${mp}';`);
  }
  if(out.needsRuntime) importLines.push(`import { runtime } from '${rel(dest, 'lib/session/runtime.js')}';`);
  const bodyText = out.body.map(b => b.text).join('\n\n');
  out.final = importLines.join('\n') + '\n\n' + bodyText + '\n';
}

/* comments: re-add (by statement start) */
for(const { dest, out } of results) {
  const body = out.body.map(b => {
    const st = allStmts.find(s => s.start === b.start);
    return (st ? commentBefore(st) : '') + b.text;
  }).join('\n\n');
  out.final = out.final.split('\n\n')[0] + '\n\n' + body + '\n';
  out.final = out.final.replace(/^\n+/, '');
}

if(dry) { for(const { dest, out } of results) console.log(`--- ${dest}\n${out.final.slice(0, 1500)}`); process.exit(0); }
for(const { dest, out } of results) { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, `${fs.existsSync(dest) ? '' : ''}${out.final}`); }

/* repl.js: remove moved statements and main's hoisted lets and expose(); rewrite the rest of main */
const removeRanges = moved.map(m => [m.stmt.start, m.stmt.end]);
const dropInMain = main.body.body.filter(s => s.type === 'VariableDeclaration' || s === exposeStmt);
for(const s of dropInMain) removeRanges.push([s.start, s.end]);
const keepInMain = main.body.body.filter(s => !dropInMain.includes(s));
const mainEdits = keepInMain.flatMap(s => rewriteRefs(s, nm => {
  if(topNames.has(nm)) return isProp(nm) ? `runtime.${nm}` : null;
  if(mainLets.has(nm)) return `runtime.${nm}`;
  return null;
}));
let newSrc = src;
const all = [...removeRanges.map(([a, b]) => [a, b, '']), ...mainEdits];
for(const [a, b, t] of all.sort((x, y) => y[0] - x[0])) newSrc = newSrc.slice(0, a) + t + newSrc.slice(b);
/* import what main still uses from the new modules, and the side-effect imports */
const mainText = keepInMain.map(s => text(s)).join('\n');
const need = new Map();
for(const [nm, e] of topNames) if(!isProp(nm) && new RegExp(`\\b${nm}\\b`).test(mainText)) { const l = need.get(e.dest) ?? []; l.push(nm); need.set(e.dest, l); }
let imp = '';
for(const dest of outFiles.keys()) imp += need.has(dest) ? `import { ${need.get(dest).join(', ')} } from './${dest}';\n` : `import './${dest}';\n`;
const lastImport = [...newSrc.matchAll(/^import .*;\n/gm)].pop();
const at = lastImport.index + lastImport[0].length;
newSrc = newSrc.slice(0, at) + imp + newSrc.slice(at);
fs.writeFileSync(file, newSrc);
console.log(`wrote ${results.map(r => r.dest).join(', ')}; moved ${moved.length} statements`);
fs.writeFileSync(mapFile.replace(/\.json$/, '.names.json'), JSON.stringify({ props: [...topNames.keys()].filter(isProp), exports: Object.fromEntries([...topNames].filter(([n]) => !isProp(n)).map(([n, e]) => [n, e.dest])), mainLets: [...mainLets], imports: Object.fromEntries([...imports].filter(([n, v]) => v.module.startsWith('.')).map(([n, v]) => [n, { module: path.normalize(path.join(path.dirname(file), v.module)), imported: v.imported }])) }));
