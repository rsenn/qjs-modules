/* lang/graph.js: the call graph and the reachability queries of an index.
 * exports: ENTRY, dependencies, callees, callers, reachable, unreachable,
 *   isDefined.
 * rule: works on any index of lang/c.js, lang/c/clang.js, lang/js.js, an
 * index entry with declaration.exported is a root, like an entry point. */

export const ENTRY = '<entry>',
  FILE_SCOPE = '<file-scope>';

/**
 * Names declared in `ids` that no walk from the entry points reaches. Edges run from the
 * enclosing function/macro of each reference to the referenced name; references outside
 * any function(initializers, array sizes, prototypes) count as roots, so they keep their
 * targets alive. Matching is by bare name.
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

/** Map owner -> [{ name, callee, file, line, column, ... }]: every reference made from inside a function, type, variable or macro, from `ids`. */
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
 * dependencies: everything the body of `name` (a function, struct/union/enum/typedef, variable
 * initializer or macro) refers to, one entry per use in source order.
 *
 * ```js
 * dependencies(ids, 'main')  // [{ name: 'parse', file, line, column, ... }, { name: 'LIMIT', ... }]
 * ```
 *
 * The inverse of `references`: a reference to `parse` made inside `main` is a dependency of `main`
 * on `parse`. Locals and parameters are not entered into `ids`, so they are not listed.
 */
export function dependencies(ids, name) {
  return (callIndex(ids).get(name) ?? []).map(({ callee, in: owner, ...d }) => d).sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || a.column - b.column));
}

/** Functions defined in `ids` that `name` refers to, as call sites `[{ callee, file, line, column }]`. */
export function callees(ids, name) {
  return (callIndex(ids).get(name) ?? []).filter(s => isDefined(ids, s.callee));
}

/** Functions whose body refers to `name`, as `[{ caller, file, line, column }]`. */
export function callers(ids, name) {
  return (ids.get(name)?.references ?? []).filter(r => r.in).map(r => ({ caller: r.in, file: r.file, line: r.line, column: r.column }));
}

/** Names of the functions reachable from `name` through calls, `name` itself included; `up` follows callers instead. */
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
