#!/usr/bin/env bun
/**
 * lib-imports.js: after utilities/split-top.js, make lib/ files import what they
 * read through `runtime` instead.
 *
 *   lib-imports.js NAMES.json
 *
 * `const { a, b } = runtime;` loses every name that is now an export of a
 * lib module (or an import of the old repl.js); an import line is added.
 * `runtime.a` becomes `a` (when `a` is not shadowed) for the same names.
 */
import fs from 'fs';
import path from 'path';
const info = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const where = new Map(); /* name -> { module, imported } */
for(const [n, m] of Object.entries(info.imports)) where.set(n, m);
for(const [n, d] of Object.entries(info.exports)) where.set(n, { module: d, imported: n });
const props = new Set([...info.props, ...info.mainLets]);
for(const n of props) where.delete(n);
const files = [];
const wl = d => { for(const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if(f.isDirectory()) wl(p); else if(p.endsWith('.js')) files.push(p); } };
wl('lib');
let changed = 0;
for(const f of files) {
  if(f.endsWith('session/runtime.js')) continue;
  let t = fs.readFileSync(f, 'utf8');
  const o = t;
  const need = new Map(); /* local name -> where */
  const declaredHere = new Set([...t.matchAll(/^(?:export )?(?:async )?(?:function|const|let|class) (\w+)/gm)].map(m => m[1]));
  const importedHere = new Set();
  for(const m of t.matchAll(/^import \{([^}]*)\} from/gm)) for(const s of m[1].split(',')) importedHere.add(s.trim().split(' as ').pop());
  t = t.replace(/^([ \t]*)const \{([^}]*)\} = runtime;\n/gm, (all, ind, list) => {
    const keep = [];
    for(const raw of list.split(',')) {
      const item = raw.trim(); if(!item) continue;
      const name = item.split(':')[0].trim();
      const alias = item.includes(':') ? item.split(':')[1].trim() : name;
      const w = where.get(name);
      if(w && !item.includes(':') && !declaredHere.has(name) && !importedHere.has(name)) need.set(name, w);
      else keep.push(item);
    }
    return keep.length ? `${ind}const { ${keep.join(', ')} } = runtime;\n` : '';
  });
  /* direct runtime.NAME reads */
  t = t.replace(/(?<![\w./])runtime\.(\w+)\b(?!\s*(?:=(?!=)|\+\+|--|\+=|-=))/g, (all, n) => {
    const w = where.get(n);
    if(w && !declaredHere.has(n) && !importedHere.has(n)) { need.set(n, w); return n; }
    return all;
  });
  if(need.size) {
    const groups = new Map();
    for(const [n, w] of need) {
      let r = path.relative(path.dirname(f), w.module); if(!r.startsWith('.')) r = './' + r;
      const l = groups.get(r) ?? []; l.push(w.imported === n ? n : `${w.imported} as ${n}`); groups.set(r, l);
    }
    const lines = t.split('\n');
    const last = lines.reduce((a, l, i) => (/^import /.test(l) || /^\} from /.test(l) ? i : a), -1);
    const add = [...groups].map(([r, l]) => `import { ${l.join(', ')} } from '${r}';`);
    lines.splice(last + 1, 0, ...add);
    t = lines.join('\n');
  }
  if(!/\bruntime\b[.\s;]/.test(t.replace(/^import .*runtime.*$/m, ''))) t = t.replace(/^import \{ runtime \} from '[^']+';\n/m, '');
  if(t !== o) { fs.writeFileSync(f, t); changed++; }
}
console.log(`lib-imports: ${changed} files`);
