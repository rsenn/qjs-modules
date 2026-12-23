/* lang/c/clang.js: the identifier index of lang/c.js, from a clang AST.
 * exports: dump (run clang), index (AST into the index), scan (both, for
 *   files), types (struct, union, enum and typedef records of an AST),
 *   functions (signatures of an AST).
 * depends on: the clang executable, fs, path and child_process.
 * rule: same records as lang/c.js, so its graph and queries work on them. */
import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';

const quote = s => `'${String(s).replace(/'/g, `'\\''`)}'`;

/**
 * dump: runs clang on one source and returns its AST as an object.
 *
 *   const ast = dump('lib/buf.c', { args: ['-Ilib'] });
 *   ast.kind  // TranslationUnitDecl
 *
 * A failing compile still returns the AST if clang printed one. System
 * headers make the AST very large, so filter by file in index() and run
 * under a memory limit.
 *
 *   string    file           the C or C++ source
 *   string[]  opts.args      extra clang arguments, -I -D -std
 *   string    opts.compiler  default clang
 *   returns   object         the AST root
 *   throws    Error          clang printed no AST, message is its stderr
 */
export function dump(file, { args = [], compiler = 'clang' } = {}) {
  const dir = fs.mkdtempSync((process.env.TMPDIR ?? '/tmp') + '/lang-c-');
  const cmd = [compiler, '-Xclang', '-ast-dump=json', '-fsyntax-only', ...args, file].map(quote).join(' ');

  try {
    spawnSync('sh', ['-c', `${cmd} >${quote(dir + '/ast.json')} 2>${quote(dir + '/err.txt')}`]);

    const text = fs.readFileSync(dir + '/ast.json', 'utf8');

    if(!text) throw new Error(`${file}: ${fs.readFileSync(dir + '/err.txt', 'utf8').split('\n').slice(0, 5).join('\n')}`);

    return JSON.parse(text);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// clang prints every position as a delta against the previous one, so a
// walk keeps the file and line of the last position it saw
function tracker() {
  const cur = { file: '', line: 0 };

  return function place(loc) {
    if(!loc) return null;

    const l = loc.expansionLoc ?? loc;

    if(loc.spellingLoc) place(loc.spellingLoc);
    if(l.file !== undefined) cur.file = l.file;
    if(l.line !== undefined) cur.line = l.line;
    if(l.col === undefined) return null;

    return { file: cur.file, line: cur.line, column: l.col, offset: l.offset, end: l.offset + (l.tokLen ?? 0), endLine: cur.line, endColumn: l.col + (l.tokLen ?? 0) };
  };
}

const seenCache = new WeakMap();

/**
 * index: adds the declarations, prototypes and uses of an AST to an
 * identifier index, the Map that findIdentifiers() of lang/c.js builds.
 *
 *   const ids = index(dump('a.c'), { include: f => f == 'a.c' });
 *   ids.get('main').declaration  // kind function, file a.c, line 7
 *
 * Records functions with a body (declaration) and without (prototype),
 * file-scope data, struct, union, enum, enumerator and typedef names, and
 * every use of a function, variable or enumerator, with in set to the
 * enclosing function. Not seen: macros (clang expands them), uses of a
 * type name, struct fields, locals and parameters.
 *
 *   object    ast            from dump()
 *   Map       opts.ids       index to add to, default a new one
 *   function  opts.include   file name to boolean, default all files
 *   returns   Map            name to { declaration, prototype, references }
 */
export function index(ast, { ids = new Map(), include = () => true } = {}) {
  const place = tracker();
  const locals = new Set();
  const seen = seenCache.get(ids) ?? seenCache.set(ids, new Set()).get(ids);
  const entry = name => ids.get(name) ?? ids.set(name, { name, declaration: null, prototype: [], references: [] }).get(name);
  const fresh = (what, p) => !seen.has(what + p.file + ':' + p.offset) && seen.add(what + p.file + ':' + p.offset);

  const declare = (name, kind, p, extra) => {
    const e = entry(name);

    if(!e.declaration && fresh('d', p)) e.declaration = { kind, ...p, ...extra };
  };
  const proto = (name, p) => fresh('p', p) && entry(name).prototype.push(p);

  const uses = (n, fn) => {
    const loc = place(n.loc);
    const begin = place(n.range?.begin);

    place(n.range?.end);

    const r = n.referencedDecl;

    if(n.kind == 'DeclRefExpr' && r && begin && !locals.has(r.id) && ['FunctionDecl', 'VarDecl', 'EnumConstantDecl'].includes(r.kind) && include(begin.file) && fresh('r', begin))
      entry(r.name).references.push(fn ? { ...begin, in: fn } : begin);

    if((n.kind == 'ParmVarDecl' || (n.kind == 'VarDecl' && fn)) && n.id) locals.add(n.id);

    for(const c of n.inner ?? []) uses(c, fn);

    return loc;
  };

  for(const n of ast.inner ?? []) {
    const p = place(n.loc);
    const begin = place(n.range?.begin);

    place(n.range?.end);

    const ok = p && !n.isImplicit && include(p.file);
    const children = fn => n.inner?.forEach(c => uses(c, fn));

    switch (n.kind) {
      case 'FunctionDecl': {
        const body = n.inner?.some(c => c.kind == 'CompoundStmt');

        if(ok && n.name)
          if(body) declare(n.name, 'function', p, n.storageClass == 'static' ? { static: true } : {});
          else proto(n.name, p);

        children(body ? n.name : undefined);
        break;
      }
      case 'VarDecl':
        if(ok) if (n.storageClass == 'extern' && !n.init) proto(n.name, p); else declare(n.name, 'data', p);
        children();
        break;
      case 'RecordDecl':
      case 'CXXRecordDecl':
        if(ok && n.name) if (n.completeDefinition) declare(n.name, n.tagUsed ?? 'struct', p); else proto(n.name, p);
        break;
      case 'EnumDecl':
        if(ok && n.name) declare(n.name, 'enum', p);
        for(const c of n.inner ?? []) {
          const cp = place(c.loc);

          place(c.range?.begin);
          place(c.range?.end);
          if(c.kind == 'EnumConstantDecl' && cp && include(cp.file)) declare(c.name, 'enumerator', cp);
          c.inner?.forEach(x => uses(x));
        }
        break;
      case 'TypedefDecl':
        if(ok) declare(n.name, 'typedef', p);
        break;
      default:
        children();
    }
  }

  return ids;
}

/**
 * scan: dumps every C source of files and builds one index of them, the
 * clang counterpart of scan() in lang/c.js. A header in files only
 * decides which declarations count, it is not dumped itself.
 *
 *   const files = ['lib/str.h', 'lib/str/str_len.c'];
 *   const ids = scan(files, { args: ['-Ilib'] });
 *
 *   string[]  files          .c and .h files, only their declarations count
 *   string[]  opts.args      extra clang arguments
 *   string    opts.compiler  default clang
 *   returns   Map            see index()
 */
export function scan(files, { args = [], compiler } = {}) {
  const want = new Set(files.map(f => path.resolve(f)));
  const ids = new Map();

  for(const f of files)
    if(/\.(c|cc|cpp|cxx)$/.test(f)) index(dump(f, { args, compiler }), { ids, include: file => want.has(path.resolve(file)) });

  return ids;
}

/**
 * types: the struct, union, enum and typedef records of an AST.
 *
 *   types(dump('a.c'), { include: f => f == 'a.c' })
 *   // [{ kind: struct, name: pt, fields: [{ name: x, type: int }] }]
 *
 * A typedef has type (its underlying type), an enum has values, a list of
 * { name }. Sizes and offsets are not computed, findTypes() of lang/c.js
 * has them for sources the lexer can read.
 *
 *   object    ast            from dump()
 *   function  opts.include   file name to boolean, default all files
 *   returns   object[]       in source order
 */
export function types(ast, { include = () => true } = {}) {
  const place = tracker();
  const out = [];

  for(const n of ast.inner ?? []) {
    const p = place(n.loc);

    place(n.range?.begin);
    place(n.range?.end);

    if(!p || n.isImplicit || !n.name || !include(p.file)) continue;

    const rec = { name: n.name, file: p.file, line: p.line, column: p.column };

    if(n.kind == 'RecordDecl' || n.kind == 'CXXRecordDecl') {
      if(!n.completeDefinition) continue;
      out.push({ kind: n.tagUsed ?? 'struct', ...rec, fields: (n.inner ?? []).filter(c => c.kind == 'FieldDecl').map(c => ({ name: c.name, type: c.type?.qualType })) });
    } else if(n.kind == 'EnumDecl') out.push({ kind: 'enum', ...rec, values: (n.inner ?? []).filter(c => c.kind == 'EnumConstantDecl').map(c => ({ name: c.name })) });
    else if(n.kind == 'TypedefDecl') out.push({ kind: 'typedef', ...rec, type: n.type?.qualType });
  }

  return out;
}

/**
 * functions: the signature of every function an AST declares.
 *
 *   functions(dump('a.c'), { include: f => f == 'a.c' })
 *   // name add, returnType int, params [{ name a, type int }], body false
 *
 * Each has file, line and column, body (true for a definition), static
 * (set for a static function), and the clang id and AST node for callers
 * that navigate further. A function declared twice is listed twice, one
 * inside a namespace or an extern C block is listed too.
 *
 *   object    ast            from dump()
 *   function  opts.include   file name to boolean, default all files
 *   returns   object[]       in source order
 */
export function functions(ast, { include = () => true } = {}) {
  const place = tracker();
  const out = [];

  const walk = list => {
    for(const n of list ?? []) {
      const p = place(n.loc);

      place(n.range?.begin);
      place(n.range?.end);

      if(n.kind == 'NamespaceDecl' || n.kind == 'LinkageSpecDecl') walk(n.inner);

      if(n.kind != 'FunctionDecl' || !p || n.isImplicit || !n.name || !include(p.file)) continue;

      const params = (n.inner ?? []).filter(c => c.kind == 'ParmVarDecl').map(c => ({ name: c.name ?? '', type: c.type?.qualType ?? '' }));
      const f = { name: n.name, id: n.id, returnType: n.type?.qualType?.replace(/\s*\(.*$/, '') ?? 'unknown', params, file: p.file, line: p.line, column: p.column, body: !!n.inner?.some(c => c.kind == 'CompoundStmt'), node: n };

      if(n.storageClass == 'static') f.static = true;
      out.push(f);
    }
  };

  walk(ast.inner);

  return out;
}
