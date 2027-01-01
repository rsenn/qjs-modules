/* migration-plan.js: the decisions of a repl.js -> lib/ migration, as pure functions.
 *
 *   model   what the analysis found (extract-js.js builds it): items and top-level decls
 *   spec    what the user decided: ordered steps, one fate per top-level decl, closure overrides
 *   resolve(model, spec) -> { steps, errors, warnings, decls }
 *
 * Model:
 *   items  { NAME: { name, kind, dest, fnDeps[], topDeps[], closures{VAR: strategy}, writes[], span, line } }
 *   decls  { NAME: { name, line, needs[], users[], writtenBy[], writes: { simple, complex } } }
 *   needs  names of other top-level things a decl's initializer uses (functions or decls)
 *
 * Spec (JSON, also what --plan-spec reads and writes):
 *   { source, steps: [ { names: [NAME...], dest } ],
 *     decls: { NAME: { mode: "arg" } | { mode: "move", dest } },
 *     closures: { "FN.VAR": "arg" | "state" | "helper" } }
 *
 * One fate per top-level decl, for the whole plan:
 *   arg   stays in the source; every function using it gets a parameter, callers pass it
 *   move  goes to dest; a function in the same dest that alone uses it takes it along,
 *         otherwise an extra "state" step puts it there before its first user
 * A function may be selected only when everything it calls that is migratable is in
 * an earlier step (or the same step: mutual recursion). lib/ never imports the source.
 */

const arr = v => (Array.isArray(v) ? v : v == null ? [] : [v]);

export function normalizeSpec(spec) {
  const steps = arr(spec?.steps).map(s => ({ names: arr(s.names ?? s.name), dest: s.dest }));
  return { source: spec?.source, steps, decls: { ...(spec?.decls ?? {}) }, closures: { ...(spec?.closures ?? {}) } };
}

function positions(steps) {
  const pos = new Map();
  steps.forEach((s, i) => s.names.forEach(n => pos.set(n, i)));
  return pos;
}

/* which functions of the plan need NAME's step to come first, and which are not in the plan */
export function missingDeps(model, spec, name) {
  const sp = normalizeSpec(spec);
  const pos = positions(sp.steps);
  const item = model.items[name];
  if(!item) return { missing: [], unknown: true };
  const at = pos.get(name);
  const missing = [];
  for(const d of item.fnDeps) {
    if(d === name) continue;
    const dp = pos.get(d);
    if(dp === undefined || (at !== undefined && dp > at)) missing.push(d);
  }
  return { missing, unknown: false };
}

/* may NAME be appended to the plan now? */
export function canSelect(model, spec, name) {
  const { missing, unknown } = missingDeps(model, spec, name);
  if(unknown) return { ok: false, why: `${name} is not migratable` };
  return missing.length ? { ok: false, why: `needs ${missing.join(", ")} migrated first`, missing } : { ok: true };
}

/* spec with NAME appended; its unmigrated function dependencies go in front, each with its default dest.
   A dependency cycle becomes one group step. */
export function addWithDeps(model, spec, name, destOf = n => model.items[n]?.dest) {
  const sp = normalizeSpec(spec);
  const pos = positions(sp.steps);
  const added = [];
  const visiting = new Set();
  const visit = n => {
    if(pos.has(n) || added.includes(n)) return;
    if(visiting.has(n)) return;
    visiting.add(n);
    for(const d of model.items[n]?.fnDeps ?? []) if(d !== n && model.items[d]) visit(d);
    visiting.delete(n);
    added.push(n);
  };
  visit(name);
  for(const n of added) sp.steps.push({ names: [n], dest: destOf(n) });
  return { spec: sp, added };
}

/* the plan without NAME, and without every later step that depends on it */
export function removeWithDependents(model, spec, name) {
  const sp = normalizeSpec(spec);
  const drop = new Set([name]);
  let changed = true;
  while(changed) {
    changed = false;
    for(const s of sp.steps) for(const n of s.names) if(!drop.has(n) && (model.items[n]?.fnDeps ?? []).some(d => drop.has(d))) (drop.add(n), (changed = true));
  }
  sp.steps = sp.steps.map(s => ({ ...s, names: s.names.filter(n => !drop.has(n)) })).filter(s => s.names.length);
  return { spec: sp, dropped: [...drop] };
}

/* swap step i with step i+dir if no dependency forbids it */
export function moveStep(model, spec, i, dir) {
  const sp = normalizeSpec(spec);
  const j = i + dir;
  if(j < 0 || j >= sp.steps.length) return { spec: sp, ok: false, why: "end of the plan" };
  const trial = { ...sp, steps: sp.steps.map(s => s) };
  [trial.steps[i], trial.steps[j]] = [trial.steps[j], trial.steps[i]];
  const r = resolve(model, trial);
  const before = resolve(model, sp).errors.length;
  if(r.errors.length > before) return { spec: sp, ok: false, why: r.errors[before] ?? r.errors[0] };
  return { spec: trial, ok: true };
}

function usersOf(model, sp, name, fates) {
  /* items of the plan that use the decl: their own refs plus calls into a lifted function that needs it */
  const pos = positions(sp.steps);
  const uses = new Map();
  for(const s of sp.steps) for(const n of s.names) uses.set(n, new Set(model.items[n]?.topDeps ?? []));
  let changed = true;
  while(changed) {
    changed = false;
    for(const [n, set] of uses) {
      for(const d of model.items[n]?.fnDeps ?? []) {
        for(const t of uses.get(d) ?? []) if(fates[t]?.mode === "arg" && !set.has(t)) (set.add(t), (changed = true));
      }
    }
  }
  return { uses, pos };
}

export function resolve(model, specIn) {
  const sp = normalizeSpec(specIn);
  const errors = [];
  const warnings = [];
  const pos = positions(sp.steps);

  /* names must be migratable, dest must be set, one dest per group */
  sp.steps.forEach((s, i) => {
    for(const n of s.names) if(!model.items[n]) errors.push(`step ${i + 1}: ${n} is not migratable`);
    if(!s.dest) errors.push(`step ${i + 1} (${s.names.join(", ")}): no destination`);
  });
  const seen = new Set();
  sp.steps.forEach((s, i) => s.names.forEach(n => (seen.has(n) ? errors.push(`step ${i + 1}: ${n} is in the plan twice`) : seen.add(n))));

  /* 1. function dependencies come first */
  sp.steps.forEach((s, i) => {
    for(const n of s.names) {
      for(const d of model.items[n]?.fnDeps ?? []) {
        if(d === n || s.names.includes(d)) continue;
        const dp = pos.get(d);
        if(dp === undefined) errors.push(`${n} needs ${d}, which is not in the plan (lib/ cannot import ${model.source ?? "the source"}): add ${d} before it`);
        else if(dp > i) errors.push(`${n} needs ${d} migrated first (step ${dp + 1} is after step ${i + 1})`);
      }
    }
  });

  /* 2. one fate per top-level decl */
  const fates = {};
  const touched = new Set();
  for(const s of sp.steps) for(const n of s.names) for(const t of model.items[n]?.topDeps ?? []) touched.add(t);
  const stack = [...touched];
  while(stack.length) {
    const t = stack.pop();
    for(const need of model.decls[t]?.needs ?? []) if(model.decls[need] && !touched.has(need)) (touched.add(need), stack.push(need));
  }
  for(const t of touched) {
    const chosen = sp.decls[t];
    if(chosen) fates[t] = { ...chosen };
  }
  /* defaults: the dest of the first step that uses it */
  let uses = usersOf(model, sp, "", fates).uses;
  for(const t of touched) {
    if(fates[t]) continue;
    const users = [...uses].filter(([, set]) => set.has(t)).map(([n]) => n);
    const first = users.length ? Math.min(...users.map(n => pos.get(n))) : -1;
    if(first >= 0) fates[t] = { mode: "move", dest: sp.steps[first].dest, defaulted: true };
    else {
      /* only needed by another decl: follow that decl */
      const by = [...touched].find(o => fates[o] && (model.decls[o]?.needs ?? []).includes(t));
      fates[t] = by ? { mode: "move", dest: fates[by].dest ?? sp.steps[0]?.dest, defaulted: true } : { mode: "move", dest: sp.steps[0]?.dest, defaulted: true };
    }
  }
  /* decls that are lifted change who uses what: recompute with the fates */
  uses = usersOf(model, sp, "", fates).uses;

  /* 3. check each fate */
  const stateSteps = []; /* { name, dest, before: step index } */
  for(const t of touched) {
    const fate = fates[t];
    const decl = model.decls[t];
    const users = [...uses].filter(([, set]) => set.has(t)).map(([n]) => n);
    if(fate.mode === "arg" && decl && decl.isVar === false) {
      errors.push(`${t} is not a plain variable: it cannot be lifted to an argument`);
      continue;
    }
    if(fate.mode === "arg") {
      for(const u of users) if((model.items[u]?.writes ?? []).includes(t)) errors.push(`${t} is lifted to an argument but ${u} writes it`);
      continue;
    }
    if(fate.mode !== "move" || !fate.dest) {
      errors.push(`${t}: needs a destination or "arg"`);
      continue;
    }
    const userSteps = [...new Set(users.map(n => pos.get(n)))].sort((a, b) => a - b);
    const alone = userSteps.length === 1 && sp.steps[userSteps[0]].dest === fate.dest;
    if(alone) {
      fate.along = true;
      continue;
    }
    if(decl?.writes?.complex) errors.push(`${t} is modified with ++/+= (${(decl.writtenBy ?? []).join(", ")}): keep its users in one step with it, or turn it into an object`);
    const before = userSteps.length ? userSteps[0] : 0;
    stateSteps.push({ name: t, dest: fate.dest, before });
    if(!users.length) warnings.push(`${t} is needed only by another declaration`);
  }

  /* 4. what a state step needs must be done before it */
  const stateAt = new Map(stateSteps.map(x => [x.name, x]));
  for(const st of stateSteps) {
    for(const need of model.decls[st.name]?.needs ?? []) {
      if(model.items[need]) {
        const np = pos.get(need);
        if(np === undefined) errors.push(`${st.name} needs the function ${need}, which is not in the plan: add it before ${st.name}'s first user`);
        else if(np >= st.before) errors.push(`${st.name} needs ${need} migrated first (move ${need} before step ${st.before + 1})`);
      } else if(model.decls[need]) {
        const nf = fates[need];
        if(nf?.mode === "arg") errors.push(`${st.name} needs ${need}, which is lifted to an argument: a state step cannot take an argument`);
      }
    }
  }
  /* a state step needed by another one is done before it */
  for(let again = true; again; ) {
    again = false;
    for(const st of stateSteps) {
      for(const need of model.decls[st.name]?.needs ?? []) {
        const ns = stateAt.get(need);
        if(ns && ns.before > st.before) (ns.before = st.before, (again = true));
      }
    }
  }
  /* a state step runs after the states it needs: order by needs, then by first use */
  const orderedState = [];
  const placed = new Set();
  const placeState = st => {
    if(placed.has(st.name)) return;
    placed.add(st.name);
    for(const need of model.decls[st.name]?.needs ?? []) if(stateAt.has(need)) placeState(stateAt.get(need));
    orderedState.push(st);
  };
  for(const st of [...stateSteps].sort((a, b) => a.before - b.before)) placeState(st);

  /* 5. assemble: state steps in front of their first user */
  const steps = [];
  const emitted = new Set();
  sp.steps.forEach((s, i) => {
    for(const st of orderedState) {
      if(emitted.has(st.name) || st.before > i) continue;
      emitted.add(st.name);
      steps.push({ kind: "state", names: [st.name], dest: st.dest, liftArg: {}, liftState: {}, liftHelper: {} });
    }
    const liftArg = {};
    const liftState = {};
    const liftHelper = {};
    for(const n of s.names) {
      const item = model.items[n];
      if(!item) continue;
      const args = [];
      for(const t of uses.get(n) ?? []) if(fates[t]?.mode === "arg") args.push(t);
      for(const [v, strat] of Object.entries(item.closures ?? {})) {
        const use = sp.closures[`${n}.${v}`] ?? strat;
        if(use === "arg") args.push(v);
        else if(use === "state") (liftState[n] ??= []).push(v);
        else if(use === "helper") (liftHelper[n] ??= []).push(v);
      }
      if(args.length) liftArg[n] = args;
    }
    steps.push({ kind: "fn", names: s.names, dest: s.dest, liftArg, liftState, liftHelper });
  });
  for(const st of orderedState) if(!emitted.has(st.name)) steps.push({ kind: "state", names: [st.name], dest: st.dest, liftArg: {}, liftState: {}, liftHelper: {} });

  return { steps, errors, warnings, decls: fates };
}

/* mover command line (without "bun", script and source) of one resolved step */
export function moverArgs(step) {
  const out = step.names.map(n => `${n}:${step.dest}`);
  const flag = (name, map) => {
    for(const [fn, vars] of Object.entries(map)) if(vars.length) out.push(`--${name}=${fn}:${[...new Set(vars)].join(",")}`);
  };
  flag("lift-arg", step.liftArg);
  flag("lift-state", step.liftState);
  flag("lift-helper", step.liftHelper);
  out.push("--move");
  return out;
}
