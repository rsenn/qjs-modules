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
 * ```js
 * const ast = dump('lib/buf.c', { args: ['-Ilib'] });  // { kind: 'TranslationUnitDecl', inner: [...] }
 * ```
 *
 * Output of a failing compile is still returned when clang printed an
 * AST. A source that includes system headers yields a very large AST,
 * let index() filter by file and run it under a memory limit.
 *
 *   string    file             the C or C++ source
 *   string[]  opts.args        extra clang arguments, -I -D -std
 *   string    opts.compiler    default clang
 *   returns   object           the AST root
 *   throws    Error            clang printed no AST, message is its stderr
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

// every position clang prints is a delta against the previous one, so a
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
 * index: adds the declarations, prototypes and references of an AST to an
 * identifier index, the Map findIdentifiers() and scan() of lang/c.js build.
 *
 * ```js
 * const ids = index(dump('a.c'), { include: f => f == 'a.c' });
 * ids.get('main').declaration  // { kind: 'function', file: 'a.c', line: 7, column: 5, ... }
 * ```
 *
 * Records functions with a body (declaration) and without (prototype),
 * file-scope data, struct, union, enum, enumerator and typedef names, and
 * every use of a function, variable or enumerator, with `in` the enclosing
 * function. Not seen: macros (clang expands them), uses of a type name,
 * struct fields, locals and parameters.
 *
 *   object    ast              from dump()
 *   Map       opts.ids         index to add to, default a new one
 *   function  opts.include     file name to boolean, default all files
 *   returns   Map              name to { declaration, prototype, references }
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
 * scan: dumps every C source of `files` and builds one index of them, the
 * clang counterpart of scan() in lang/c.js. Headers in `files` are only
 * used to decide which declarations count, they are not dumped.
 *
 * ```js
 * const ids = scan(['lib/str.h', 'lib/str/str_len.c'], { args: ['-Ilib'] });
 * ```
 *
 *   string[]  files        .c and .h files, only these files' declarations are indexed
 *   string[]  opts.args    extra clang arguments
 *   string    opts.compiler  default clang
 *   returns   Map          see index()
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
 * ```js
 * types(dump('a.c'), { include: f => f == 'a.c' })
 * // [{ kind: 'struct', name: 'pt', file, line, column, fields: [{ name: 'x', type: 'int' }] }]
 * ```
 *
 * A typedef carries `type` (its underlying type), an enum `values`
 * `[{ name, value? }]`. Sizes and offsets are not computed, lang/c.js
 * findTypes() has them for sources the lexer can read.
 *
 *   object    ast             from dump()
 *   function  opts.include    file name to boolean, default all files
 *   returns   object[]        in source order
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
 * ```js
 * functions(dump('a.c'), { include: f => f == 'a.c' })
 * // [{ name: 'add', returnType: 'int', params: [{ name: 'a', type: 'int' }, ...], file, line, column, body: false }]
 * ```
 *
 * `body` is true for a definition, `static` is set for static functions,
 * `id` and `node` are the clang id and the AST node, for callers that
 * navigate the AST further. A function declared twice is listed twice.
 * Functions inside a namespace or a linkage block (extern C) are listed too.
 *
 *   object    ast             from dump()
 *   function  opts.include    file name to boolean, default all files
 *   returns   object[]        in source order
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
