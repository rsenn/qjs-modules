// Moved from extract-js.js (lifted to args: depsGraph)
export function findCycle(items, depsGraph) {
  const WHITE = 0,
    GRAY = 1,
    BLACK = 2;
  const color = new Map(items.map(i => [i, WHITE]));
  const stack = [];
  let cycle = null;

  function dfs(u) {
    color.set(u, GRAY);
    stack.push(u);
    for(const v of depsGraph.get(u) ?? []) {
      if(!color.has(v)) continue;
      if(color.get(v) === GRAY) {
        const idx = stack.indexOf(v);
        cycle = stack.slice(idx).concat([v]);
        return true;
      }
      if(color.get(v) === WHITE && dfs(v)) return true;
    }
    stack.pop();
    color.set(u, BLACK);
    return false;
  }

  for(const it of items) if(color.get(it) === WHITE && dfs(it)) break;
  return cycle;
}

// Moved from extract-js.js (lifted to args: depsGraph)
export function topoOrder(items, depsGraph) {
  const inDeg = new Map();
  const dependents = new Map();
  for(const it of items) {
    inDeg.set(it, 0);
    dependents.set(it, new Set());
  }
  for(const it of items) {
    for(const dep of depsGraph.get(it) ?? []) {
      if(!inDeg.has(dep)) continue;
      inDeg.set(it, inDeg.get(it) + 1);
      dependents.get(dep).add(it);
    }
  }

  const ready = [];
  for(const it of items) if(inDeg.get(it) === 0) ready.push(it);
  const sortReady = () => ready.sort((a, b) => a.blockers - b.blockers || a.cost - b.cost || b.net - a.net);
  sortReady();

  const out = [];
  while(ready.length) {
    const it = ready.shift();
    out.push(it);
    for(const dep of dependents.get(it) ?? []) {
      inDeg.set(dep, inDeg.get(dep) - 1);
      if(inDeg.get(dep) === 0) ready.push(dep);
    }
    sortReady();
  }

  const leftover = items.filter(i => !out.includes(i)).sort((a, b) => a.cost - b.cost);
  return { order: out, leftover };
}
