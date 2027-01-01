/* test-migration-plan.js: gating, ordering and the fate of top-level decls in utilities/migration-plan.js */
import * as std from 'std';
import { resolve, canSelect, addWithDeps, removeWithDependents, moveStep, moverArgs } from '../../utilities/lib/migration-plan.js';

const check = (what, ok) => {
  if(!ok) {
    console.log(`FAIL test-migration-plan: ${what}`);
    std.exit(1);
  }
};

const item = (name, o = {}) => ({ name, kind: 'fn', dest: `lib/${name}.js`, fnDeps: [], topDeps: [], closures: {}, writes: [], span: 5, line: 1, ...o });
const model = {
  source: 'repl.js',
  items: {
    leaf: item('leaf'),
    mid: item('mid', { fnDeps: ['leaf'], topDeps: ['cfg'] }),
    top: item('top', { fnDeps: ['mid'], topDeps: ['state'] }),
    other: item('other', { topDeps: ['state', 'cfg'] }),
    writer: item('writer', { topDeps: ['cfg'], writes: ['cfg'] }),
    helperUser: item('helperUser', { closures: { help: 'helper', opts: 'arg' } }),
    a: item('a', { fnDeps: ['b'] }),
    b: item('b', { fnDeps: ['a'] }),
  },
  decls: {
    cfg: { name: 'cfg', needs: [], users: ['mid', 'other', 'writer'], writtenBy: ['writer'], writes: { simple: 1, complex: 0 } },
    state: { name: 'state', needs: ['cfg'], users: ['top', 'other'], writtenBy: [], writes: { simple: 0, complex: 0 } },
  },
};
const step = (name, dest) => ({ names: [name], dest: dest ?? `lib/${name}.js` });

/* gating */
check('a function with an unmigrated dependency is not selectable', !canSelect(model, { steps: [] }, 'mid').ok && canSelect(model, { steps: [] }, 'mid').missing[0] === 'leaf');
check('with the dependency in an earlier step it is', canSelect(model, { steps: [step('leaf')] }, 'mid').ok);
const wrong = resolve(model, { steps: [step('mid'), step('leaf')] });
check('a dependency after its user is an error', wrong.errors.some(e => /needs leaf migrated first/.test(e)));
const missing = resolve(model, { steps: [step('mid')] });
check('a dependency that is not in the plan is an error', missing.errors.some(e => /leaf, which is not in the plan/.test(e)));
const group = resolve(model, { steps: [{ names: ['a', 'b'], dest: 'lib/ab.js' }] });
check('mutual recursion is fine as one group step', group.errors.length === 0 && group.steps[0].names.length === 2);
const split = resolve(model, { steps: [step('a'), step('b')] });
check('mutual recursion split in two steps is an error', split.errors.length > 0);

/* adding and removing */
const added = addWithDeps(model, { steps: [] }, 'top');
check('adding with dependencies puts them first', added.added.join() === 'leaf,mid,top');
check('the result resolves without errors', resolve(model, added.spec).errors.length === 0);
const removed = removeWithDependents(model, added.spec, 'leaf');
check('removing a step drops its dependents', removed.dropped.join() === 'leaf,mid,top' && removed.spec.steps.length === 0);
check('a step cannot move before its dependency', !moveStep(model, added.spec, 1, -1).ok);
check('a step can move when nothing forbids it', moveStep(model, { steps: [step('other'), step('leaf')] }, 1, -1).ok);

/* decls: one fate for the whole plan */
const alone = resolve(model, { steps: [step('leaf'), step('mid')] });
check('a decl used by one step moves along (no extra step)', alone.steps.length === 2 && alone.decls.cfg.along === true);
const shared = resolve(model, { steps: [step('leaf'), step('mid'), step('other')] });
check('a decl used by two steps gets its own state step before the first user', shared.steps.map(s => `${s.kind}:${s.names[0]}`).join() === 'fn:leaf,state:cfg,fn:mid,fn:other');
check('the state step goes to the first user\'s dest by default', shared.steps[1].dest === 'lib/mid.js' && shared.decls.cfg.defaulted);
const elsewhere = resolve(model, { steps: [step('leaf'), step('mid'), step('other')], decls: { cfg: { mode: 'move', dest: 'lib/state/cfg.js' } } });
check('the user can send a decl to another dest', elsewhere.steps[1].dest === 'lib/state/cfg.js');
const lifted = resolve(model, { steps: [step('leaf'), step('mid'), step('other')], decls: { cfg: { mode: 'arg' } } });
check('a lifted decl needs no step and becomes a parameter', !lifted.steps.some(s => s.kind === 'state' && s.names[0] === 'cfg') && lifted.steps.find(s => s.names[0] === 'mid').liftArg.mid.includes('cfg'));
check('callers of a lifted function get the parameter too', lifted.steps.find(s => s.names[0] === 'other').liftArg.other.includes('cfg'));
const writerArg = resolve(model, { steps: [step('writer')], decls: { cfg: { mode: 'arg' } } });
check('a decl its user writes cannot be an argument', writerArg.errors.some(e => /cfg is lifted to an argument but writer writes it/.test(e)));
const needs = resolve(model, { steps: [step('top')], decls: {} });
check('a state step that needs a function not in the plan is an error', needs.errors.length > 0);
const chain = resolve(model, { steps: [step('leaf'), step('mid'), step('top'), step('other')] });
const order = chain.steps.map(s => s.names[0]);
check('a state step is done after the state it needs', order.indexOf('cfg') < order.indexOf('state'));

/* closures and mover arguments */
const closures = resolve(model, { steps: [step('helperUser')], closures: { 'helperUser.opts': 'state' } });
const args = moverArgs(closures.steps[0]);
check('closure overrides reach the mover flags', args.includes('--lift-helper=helperUser:help') && args.includes('--lift-state=helperUser:opts') && args.includes('helperUser:lib/helperUser.js') && args.at(-1) === '--move');

console.log('ok test-migration-plan');
