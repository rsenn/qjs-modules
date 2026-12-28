/* lang/graph.js: the call graph and the reachability queries of an index.
 * exports: ENTRY, dependencies, callees, callers, reachable, unreachable,
 *   isDefined, resetGraph, callTree.
 * rule: works on any index of lang/c.js, lang/c/clang.js, lang/js.js and
 *   lang/js/estree.js, an entry with declaration.exported is a root. */

export const ENTRY = '<entry>',
  FILE_SCOPE = '<file-scope>';

/**
 * unreachable: the index entries no walk from the roots reaches.
 * An edge runs from the function that holds a use to the name used.
 *
 *   roots: the entry points (a use whose in is ENTRY)
 *          uses outside any function, such as initializers and prototypes
 *          declarations with exported set
 */
export function unreachable(ids) {
  const edges = new Map(),
    seen = new Set([ENTRY, FILE_SCOPE]),
    todo = [ENTRY, FILE_SCOPE];

  for(const e of ids.values())
    if(e.declaration?.exported && !seen.has(e.name)) {
      seen.add(e.name);
      todo.push(e.name);
    }

  for(const e of ids.values())
    for(const r of e.references) {
      const from = r.in ?? FILE_SCOPE;
      if(!edges.has(from)) edges.set(from, new Set());
      edges.get(from).add(e.name);
    }

  while(todo.length)
    for(const to of edges.get(todo.pop()) ?? [])
      if(!seen.has(to)) {
        seen.add(to);
        todo.push(to);
      }

  return [...ids.values()].filter(e => e.declaration && !seen.has(e.name));
}


const callIndexCache = new WeakMap();

// resetGraph: forgets the cached call index of ids, call it after adding to ids.
export function resetGraph(ids) {
  callIndexCache.delete(ids);
}

// owner name to [{ name, callee, file, line, column, ... }]: the references
// made from inside each function, type, variable or macro of ids
function callIndex(ids) {
  if(!callIndexCache.has(ids)) {
    const index = new Map();
    for(const e of ids.values())
      for(const r of e.references) {
        if(!r.in) continue;
        if(!index.has(r.in)) index.set(r.in, []);
        index.get(r.in).push({ ...r, callee: e.name, name: e.name });
      }
    callIndexCache.set(ids, index);
  }
  return callIndexCache.get(ids);
}

export const isDefined = (ids, name) => ids.get(name)?.declaration?.kind == 'function';

/**
 * dependencies: everything the body of name refers to, one entry per use
 * in source order. name is a function, struct, union, enum, typedef,
 * variable initializer or macro.
 *
 *   dependencies(ids, 'main')
 *   // [{ name: 'parse', file, line, column }, { name: 'LIMIT', ... }]
 *
 * The inverse of references: a use of parse inside main is a dependency of
 * main on parse. Locals and parameters are not in ids, so not listed.
 */
export function dependencies(ids, name) {
  return (callIndex(ids).get(name) ?? []).map(({ callee, in: owner, ...d }) => d).sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || a.column - b.column));
}

/* callees: the functions defined in ids that name refers to, as call sites
 * [{ callee, file, line, column }]. */
export function callees(ids, name) {
  return (callIndex(ids).get(name) ?? []).filter(s => isDefined(ids, s.callee));
}

/* callers: the functions whose body refers to name, as
 * [{ caller, file, line, column }]. */
export function callers(ids, name) {
  return (ids.get(name)?.references ?? []).filter(r => r.in).map(r => ({ caller: r.in, file: r.file, line: r.line, column: r.column }));
}

/* reachable: the Set of functions reachable from name through calls, name
 * itself included. With up set it follows callers instead. */
/**
 * callTree: the calls below name as an indented tree, a recursion is
 * marked with an arrow.
 *
 *   Map       ids         the identifier table
 *   string    name        root function
 *   number    opts.depth  levels to descend, default 3
 *   boolean   opts.up     walk callers instead of callees
 *   function  opts.paint  (kind, text) => text, kind is function,
 *                         gutter, dim or warn
 */
export function callTree(ids, name, opts = {}) {
  const depth = opts.depth ?? 3,
    paint = opts.paint ?? ((kind, t) => t);
  const out = [paint('function', name)];

  const walk = (n, prefix, path) => {
    const next = [...new Set(opts.up ? callers(ids, n).map(s => s.caller) : callees(ids, n).map(s => s.callee))];

    for(const [i, c] of next.entries()) {
      const last = i == next.length - 1,
        cycle = path.includes(c);

      out.push(prefix + paint('gutter', last ? '└─ ' : '├─ ') + paint(isDefined(ids, c) ? 'function' : 'dim', c) + (cycle ? paint('warn', ' ↻') : ''));
      if(!cycle && path.length < depth) walk(c, prefix + paint('gutter', last ? '   ' : '│  '), [...path, c]);
    }
  };

  walk(name, '', [name]);
  return out.join('\n');
}
export function reachable(ids, name, up = false) {
  const seen = new Set([name]),
    todo = [name];

  while(todo.length)
    for(const n of up ? callers(ids, todo.pop()).map(s => s.caller) : callees(ids, todo.pop()).map(s => s.callee))
      if(!seen.has(n)) {
        seen.add(n);
        todo.push(n);
      }

  return seen;
}
