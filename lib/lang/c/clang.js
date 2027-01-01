/* lang/c/clang.js: the identifier index of lang/c.js, from a clang AST.
 * exports: dump (run clang), prune (drop what other units hold), index (AST into the index), scan (both, for
 *   files), types (struct, union, enum and typedef records of an AST),
 *   functions (signatures of an AST), references, redeclarations,
 *   memberReferences, unusedTypes (queries by clang id).
 * depends on: the clang executable, lexer/offsets.js, fs, path and
 *   child_process.
 * rule: same records as lang/c.js, so its graph and queries work on them. */
import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { startJob } from '../job.js';
import { C_UNIT } from 'lang/c.js';
import { byteMap } from '../../lexer/offsets.js';

const quote = s => `'${String(s).replace(/'/g, `'\\''`)}'`;

/* the command that writes the AST of file, and how to read what it wrote */
function request(file, { args = [], compiler = 'clang' } = {}) {
  const dir = fs.mkdtempSync((process.env.TMPDIR ?? '/tmp') + '/lang-c-');
  const cmd = [compiler, '-Xclang', '-ast-dump=json', '-fsyntax-only', ...args, file].map(quote).join(' ');

  return {
    command: `${cmd} >${quote(dir + '/ast.json')} 2>${quote(dir + '/err.txt')} </dev/null`,
    result() {
      const text = fs.readFileSync(dir + '/ast.json', 'utf8');

      if(!text) throw new Error(`${file}: ${fs.readFileSync(dir + '/err.txt', 'utf8').split('\n').slice(0, 5).join('\n')}`);

      return JSON.parse(text);
    },
    remove: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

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
export function dump(file, options) {
  const { command, result, remove } = request(file, options);

  try {
    spawnSync('sh', ['-c', command]);

    return result();
  } finally {
    remove();
  }
}

/* dumpStart: dump() with clang running in the background.
 *
 *   const d = dumpStart('a.c');
 *   while(d.running()) ...;
 *   d.result();  // the AST, throws as dump() does
 *
 * result() or cancel() removes the temporary files, call one of them. */
export function dumpStart(file, options) {
  const { command, result, remove } = request(file, options);
  const job = startJob('exec ' + command);

  return {
    running: job.running,
    result() {
      try {
        return result();
      } finally {
        remove();
      }
    },
    cancel() {
      job.cancel();
      remove();
    },
  };
}

/**
 * prune: drops the top level declarations of an AST that an earlier unit had,
 * and those of files include rejects. Changes the AST in place.
 *
 *   const seen = new Set();
 *   prune(dump('a.c'), { seen });  // all of a.c and its headers
 *   prune(dump('b.c'), { seen });  // without what those headers declared
 *
 * Every position gets its file and line, clang prints them as deltas that a
 * dropped node would break. A declaration is the same one when kind, name,
 * file and offset agree, whatever the macros of its unit made of it. A clang
 * id that refers to a dropped node is not found any more.
 *
 *   object    ast           from dump()
 *   Set       opts.seen     declarations of earlier units, added to
 *   function  opts.include  file name to boolean, default all files
 *   returns   object        ast
 */
export function prune(ast, { seen = new Set(), include = () => true } = {}) {
  let file = '',
    line = 0;

  /* in print order, which is key order */
  const fill = v => {
    if(!v || typeof v != 'object') return;

    if(typeof v.offset == 'number' && v.col !== undefined) {
      if(v.file !== undefined) file = v.file;
      else v.file = file;

      if(v.line !== undefined) line = v.line;
      else v.line = line;
    }

    delete v.includedFrom;

    for(const k in v) fill(v[k]);
  };

  fill(ast.inner);

  ast.inner = (ast.inner ?? []).filter(n => {
    const l = n.loc?.expansionLoc ?? n.loc;

    if(n.isImplicit || l?.offset === undefined || !include(l.file)) return false;

    const key = `${n.kind} ${n.name} ${l.file}:${l.offset} ${!!n.completeDefinition}`;

    return !seen.has(key) && !!seen.add(key);
  });

  return ast;
}

/* the byteMap of a source file, null if it needs none or is unreadable */
function mapFile(file) {
  try {
    return byteMap(new Uint8Array(fs.readFileSync(file)));
  } catch(e) {
    return null;
  }
}

/* clang prints every position as a delta against the previous one, so a
 * walk keeps the file and line of the last position it saw.
 *
 * Its offsets and columns count bytes, the result counts as lang/c.js does:
 * offset and end are string indices, columns are code points. The sources
 * are read while the AST is walked. */
function tracker() {
  const cur = { file: '', line: 0 };
  const maps = new Map();

  return function place(loc) {
    if(!loc) return null;

    const l = loc.expansionLoc ?? loc;

    if(loc.spellingLoc) place(loc.spellingLoc);
    if(l.file !== undefined) cur.file = l.file;
    if(l.line !== undefined) cur.line = l.line;
    if(l.col === undefined) return null;

    if(!maps.has(cur.file)) maps.set(cur.file, mapFile(cur.file));

    const map = maps.get(cur.file);
    let offset = l.offset,
      end = offset + (l.tokLen ?? 0),
      column = l.col,
      endColumn = column + (l.tokLen ?? 0);

    if(map) {
      const { index, point } = map;

      column = point[offset] - point[offset - l.col + 1] + 1;
      endColumn = column + point[end] - point[offset];
      offset = index[offset];
      end = index[end];
    }

    return { file: cur.file, line: cur.line, column, offset, end, endLine: cur.line, endColumn };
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
    if(C_UNIT.test(f)) index(dump(f, { args, compiler }), { ids, include: file => want.has(path.resolve(file)) });

  return ids;
}

/**
 * types: the struct, union, enum and typedef records of an AST.
 *
 *   types(dump('a.c'), { include: f => f == 'a.c' })
 *   // [{ kind: struct, name: pt, fields: [{ name: x, type: int }] }]
 *
 * Each record also has id and node, the clang id and the AST node. A
 * typedef has type (its underlying type), an enum has values, a list of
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

    const rec = { name: n.name, id: n.id, file: p.file, line: p.line, column: p.column, node: n };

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

const ID = /^0x[0-9a-f]+$/;
const tables = new WeakMap();

// one walk of the AST: every place a clang id is used, the nodes by id,
// and the words of every type string, each with the top-level declaration
// that holds it
function table(ast) {
  if(tables.has(ast)) return tables.get(ast);

  const place = tracker();
  const t = { uses: [], byId: new Map(), tops: new Map(), mentions: new Map() };
  let top = -1;

  const mention = text => {
    for(const w of text.match(/[A-Za-z_]\w*/g) ?? []) (t.mentions.get(w) ?? t.mentions.set(w, new Set()).get(w)).add(top);
  };

  const value = (v, owner, property, pos) => {
    if(typeof v == 'string') {
      if(ID.test(v)) t.uses.push({ id: v, owner, property, ...pos });
    } else if(Array.isArray(v)) for(const x of v) value(x, owner, property, pos);
    else if(v && typeof v == 'object')
      for(const k in v)
        if(k == 'id' && ID.test(v.id)) t.uses.push({ id: v.id, owner, property, ...pos });
        else if(k == 'qualType' || k == 'desugaredQualType') mention(v[k]);
        else if(k != 'id') value(v[k], owner, property + '.' + k, pos);
  };

  const node = n => {
    const loc = place(n.loc);
    const begin = place(n.range?.begin);
    const pos = loc ?? begin ?? {};

    place(n.range?.end);
    if(typeof n.id == 'string') t.byId.set(n.id, n);

    for(const k in n)
      if(k == 'inner') for(const c of n.inner) node(c);
      else if(k != 'id' && k != 'loc' && k != 'range') value(n[k], n, k, { file: pos.file, line: pos.line, column: pos.column });
  };

  for(const n of ast.inner ?? []) {
    top++;
    if(typeof n.id == 'string') t.tops.set(n.id, top);
    node(n);
  }

  tables.set(ast, t);

  return t;
}

/**
 * references: every place an AST uses a clang id, the declaration itself
 * left out.
 *
 *   references(ast, fn.id)
 *   // [{ owner: node, property: 'referencedDecl', file, line, column }]
 *
 * owner is the node that holds the id, property the key it is under, so
 * referencedDecl on a call, previousDecl on a redeclaration, decl on a type
 * node, referencedMemberDecl on a member access. The position is the
 * owner's. A use of a record as a plain type string has no id, see
 * unusedTypes().
 *
 *   object          ast     from dump()
 *   string|object   target  a clang id, or a node that has one
 *   returns         object[]
 */
export function references(ast, target) {
  const id = typeof target == 'string' ? target : target.id;

  return table(ast)
    .uses.filter(u => u.id == id)
    .map(({ id, ...use }) => use);
}

/**
 * redeclarations: a declaration followed by the earlier ones it redeclares,
 * newest first, found through previousDecl.
 *
 *   object          ast     from dump()
 *   string|object   target  a clang id, or a node
 *   returns         object[]  nodes
 */
export function redeclarations(ast, target) {
  const { byId } = table(ast);
  const chain = [];
  let n = typeof target == 'string' ? byId.get(target) : target;

  while(n && !chain.includes(n)) {
    chain.push(n);
    n = byId.get(n.previousDecl);
  }

  return chain;
}

/**
 * memberReferences: the member accesses of one struct or union field.
 *
 *   memberReferences(ast, 'pt', 'x')
 *   // [{ expr: node, file, line, column }]
 *
 * record is a struct or union tag, or a typedef name. Only accesses clang
 * resolved to that field count, a field of the same name in another record
 * does not. Returns [] if the record or the field is not found.
 *
 *   object    ast      from dump()
 *   string    record   tag or typedef name
 *   string    member   field name
 *   returns   object[] one per access, expr is the MemberExpr node
 */
export function memberReferences(ast, record, member) {
  const t = table(ast);
  let rec = (ast.inner ?? []).find(n => n.kind == 'RecordDecl' && n.name == record && n.completeDefinition);

  if(!rec) {
    const typedef = (ast.inner ?? []).find(n => n.kind == 'TypedefDecl' && n.name == record);
    const stub = typedef && t.uses.find(u => u.owner == typedef.inner?.[0] && u.property == 'decl');

    rec = stub && t.byId.get(stub.id);
  }

  const field = rec?.inner?.find(c => c.kind == 'FieldDecl' && c.name == member);

  if(!field) return [];

  return t.uses.filter(u => u.id == field.id && u.property == 'referencedMemberDecl').map(u => ({ expr: u.owner, file: u.file, line: u.line, column: u.column }));
}

/**
 * unusedTypes: the struct, union, enum and typedef records, as types()
 * gives them, that nothing else in the AST uses.
 *
 * A type is used if a node refers to its id, or if its name is a word of a
 * type string in another top-level declaration, as in struct pt p or
 * pt_t* q. Its own members do not count.
 *
 *   object    ast             from dump()
 *   function  opts.include    file name to boolean, default all files
 *   returns   object[]        the records of types()
 */
export function unusedTypes(ast, { include = () => true } = {}) {
  const t = table(ast);

  return types(ast, { include }).filter(r => {
    const own = t.tops.get(r.id);

    return !t.uses.some(u => u.id == r.id) && ![...(t.mentions.get(r.name) ?? [])].some(top => top != own);
  });
}
