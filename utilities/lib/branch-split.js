/**
 * branch-split: a command branch of a big arrow function becomes a named
 * function. Pure; the parsed AST is passed in.
 *
 * ```js
 * const r = splitBranch(source, ast, { line: 6514, name: 'cmdUndo' });
 * source = applyEdits(source, r.edits);
 * ```
 *
 *   string  source  the file text
 *   object  ast     meriyah Program with ranges and loc
 *   number  line    any line inside the branch
 *   string  name    the new function's name
 *
 *   returns  { ok, edits, params, size, falls, errors, closures,
 *            closureWrites }; edits are { start, end, text } against
 *            the original source
 *
 * `if(COND) { BODY }` becomes `if(COND) return void (await NAME(prompt));`
 * and `async function NAME(prompt) BODY` goes before the statement that
 * declares the enclosing function. A body that can fall through to the code
 * after it (`falls`) ends with `return 'fall'` and the call site goes on
 * unless the result is not 'fall'. Refused (ok false, errors say why): an
 * else, a write to a local of the enclosing function, break/continue/
 * `arguments`/`this` that change meaning. A read local becomes a parameter.
 * `closures` are the locals of the functions around the enclosing one that
 * the body uses (what a move to another file must pass on), `closureWrites`
 * the ones it assigns.
 */
import { collectLocals, collectPatternNames, isReferencePosition, isWritePosition, walkAst } from './ast.js';

const FUNCS = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration']);
const LOOPS = new Set(['ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement']);

/* path root..IfStatement of the innermost `if` that holds `line` and
   sits directly in a function body */
function findBranch(node, line, path = []) {
  if(!node || typeof node !== 'object') return null;
  if(Array.isArray(node)) {
    for(const n of node) {
      const r = findBranch(n, line, path);
      if(r) return r;
    }
    return null;
  }
  if(typeof node.type !== 'string') return null;
  if(!node.loc || node.loc.start.line > line || node.loc.end.line < line) return null;

  const here = [...path, node];
  for(const k of Object.keys(node)) {
    if(['loc', 'range', 'type', 'start', 'end'].includes(k)) continue;
    const r = findBranch(node[k], line, here);
    if(r) return r;
  }

  const parent = path[path.length - 1];
  const grand = path[path.length - 2];
  if(node.type === 'IfStatement' && parent?.type === 'BlockStatement' && FUNCS.has(grand?.type) && grand.body === parent) return here;
  return null;
}

/* what changes meaning in a function of its own: break/continue that
   leave the body, `arguments`, `this` */
function escapes(body) {
  const found = [];
  const visit = (n, loops, switches, labels) => {
    if(!n || typeof n !== 'object') return;
    if(Array.isArray(n)) return n.forEach(c => visit(c, loops, switches, labels));
    if(typeof n.type !== 'string') return;

    if(FUNCS.has(n.type)) {
      /* a nested function keeps its own break/continue; an arrow keeps the
         outer `this` and `arguments` */
      if(n.type === 'ArrowFunctionExpression') walkAst(n.body, m => { if(m.type === 'Identifier' && m.name === 'arguments') found.push('uses arguments'); if(m.type === 'ThisExpression') found.push('uses this'); });
      return;
    }
    if(n.type === 'ThisExpression') found.push('uses this');
    if(n.type === 'Identifier' && n.name === 'arguments') found.push('uses arguments');
    if(n.type === 'BreakStatement') {
      if(n.label ? !labels.has(n.label.name) : !loops && !switches) found.push('break leaves the branch');
    }
    if(n.type === 'ContinueStatement') {
      if(n.label ? !labels.has(n.label.name) : !loops) found.push('continue leaves the branch');
    }

    const l = LOOPS.has(n.type) ? loops + 1 : loops;
    const s = n.type === 'SwitchStatement' ? switches + 1 : switches;
    const lb = n.type === 'LabeledStatement' ? new Set([...labels, n.label.name]) : labels;
    for(const k of Object.keys(n)) if(!['loc', 'range', 'type', 'start', 'end'].includes(k)) visit(n[k], l, s, lb);
  };
  visit(body, 0, 0, new Set());
  return [...new Set(found)];
}

/* names the body binds itself: they are not the enclosing function's */
function declaredIn(body) {
  const names = new Set();
  walkAst(body, n => {
    if(n.type === 'VariableDeclarator') collectPatternNames(n.id, names);
    if((n.type === 'FunctionDeclaration' || n.type === 'ClassDeclaration') && n.id) names.add(n.id.name);
    if(n.type === 'CatchClause' && n.param) collectPatternNames(n.param, names);
    if(FUNCS.has(n.type)) for(const p of n.params ?? []) collectPatternNames(p, names);
  });
  return names;
}

const endsWithExit = block => {
  const last = block.body[block.body.length - 1];
  return last?.type === 'ReturnStatement' || last?.type === 'ThrowStatement';
};

export function splitBranch(source, ast, { line, name, keep = ['prompt'], fall = true }) {
  const path = findBranch(ast, line);
  if(!path) return { ok: false, edits: [], params: [], size: 0, errors: [`no branch (an if statement directly in a function body) at line ${line}`], closures: [], closureWrites: [] };

  const branch = path[path.length - 1];
  const fnNode = path[path.length - 3];
  const body = branch.consequent;
  const errors = [];

  if(branch.alternate) errors.push('has an else branch');
  if(body.type !== 'BlockStatement') errors.push('body is not a block');
  else if(!endsWithExit(body) && !fall) errors.push('falls through (the body does not end in return or throw)');
  const falls = body.type === 'BlockStatement' && !endsWithExit(body);
  errors.push(...escapes(body));

  /* the enclosing function's own locals the body reads or writes */
  const outer = collectLocals(fnNode);
  const inner = declaredIn(body);
  const reads = new Set();
  const writes = new Set();
  walkAst(body, (n, parent, key) => {
    if(n.type !== 'Identifier' || !isReferencePosition(n, parent, key) || inner.has(n.name) || !outer.has(n.name)) return;
    reads.add(n.name);
    if(isWritePosition(n, parent, key)) writes.add(n.name);
  });
  for(const w of writes) errors.push(`assigns the local ${w} of the enclosing function`);

  /* the locals of the functions around the enclosing one (main): what a move out of the file has to pass on */
  const closures = new Set();
  const closureWrites = new Set();
  const around = path.slice(0, path.length - 3).filter(n => FUNCS.has(n.type)).map(collectLocals);
  walkAst(body, (n, parent, key) => {
    if(n.type !== 'Identifier' || !isReferencePosition(n, parent, key) || inner.has(n.name) || outer.has(n.name)) return;
    if(!around.some(l => l.has(n.name))) return;
    closures.add(n.name);
    if(isWritePosition(n, parent, key)) closureWrites.add(n.name);
  });

  const params = [...reads].sort((a, b) => (keep.includes(b) - keep.includes(a)) || a.localeCompare(b));
  if(!params.includes('prompt') && keep.includes('prompt')) params.unshift('prompt');

  /* the new function goes before the statement holding the enclosing one */
  let anchor = null;
  for(let i = path.length - 4; i >= 0; i--) {
    if(path[i].type === 'BlockStatement' || path[i].type === 'Program') {
      anchor = path[i + 1];
      break;
    }
  }
  if(!anchor) errors.push('cannot find the statement that declares the enclosing function');

  const size = branch.loc.end.line - branch.loc.start.line + 1;
  if(errors.length) return { ok: false, edits: [], params, size, errors, closures: [...closures].sort(), closureWrites: [...closureWrites].sort() };

  const test = source.slice(branch.test.start, branch.test.end);
  const args = params.join(', ');
  let bodyText = source.slice(body.start, body.end);
  let call = `if(${test}) return void (await ${name}(${args}));`;

  /* a body that can fall through to the code after the branch ends with `return 'fall'`; the call site goes on then */
  if(falls) {
    const closeIndent = source.slice(source.lastIndexOf('\n', body.end - 1) + 1, body.end - 1).match(/^\s*/)[0];
    bodyText = `${bodyText.slice(0, bodyText.lastIndexOf('}')).replace(/[ \t]*$/, '')}${closeIndent}  return 'fall';\n${closeIndent}}`;
    const here = source.slice(source.lastIndexOf('\n', branch.start - 1) + 1, branch.start).match(/^\s*/)[0];
    call = `if(${test}) {\n${here}  if((await ${name}(${args})) !== 'fall') return;\n${here}}`;
  }
  const lineStart = source.lastIndexOf('\n', anchor.start - 1) + 1;
  const indent = source.slice(lineStart, anchor.start).match(/^\s*/)[0];

  return {
    ok: true,
    params,
    size,
    falls,
    errors: [],
    closures: [...closures].sort(),
    closureWrites: [...closureWrites].sort(),
    edits: [
      { start: branch.start, end: branch.end, text: call },
      { start: lineStart, end: lineStart, text: `${indent}async function ${name}(${args}) ${bodyText}\n\n` },
    ],
  };
}

/* applies edits made against one source, last position first;
   inserts at one position keep their order */
export function applyEdits(source, edits) {
  const order = edits.map((e, i) => ({ ...e, i })).sort((a, b) => b.start - a.start || b.i - a.i);
  let out = source;
  for(const e of order) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
}

/**
 * commandName: the function name of a command branch, from its condition.
 *
 * ```js
 * commandName('prompt === "/handoff-model" || prompt.startsWith("/handoff-model ")', taken); // 'cmdHandoffModel'
 * ```
 *
 *   string  test   the condition's source text
 *   Set     taken  names already given; the result is added to it, a repeat gets 2, 3, ...
 *
 *   returns  the name, 'cmdX' when the condition names no command
 */
export function commandName(test, taken = new Set()) {
  /* a condition that is a regex test of the whole prompt names the command and "Arg" */
  const byRegex = /^\s*\/\^\\\/([a-z][\w-]*)/i.exec(test);
  const literal = byRegex ? null : /["'`]\/([a-z][\w-]*)( [a-z][\w-]*)?\s*["'`]/i.exec(test);
  const regex = /\\\/([a-z][\w-]*)/i.exec(test);
  const camel = w => String(w ?? '').trim().split(/[-_]/).map(x => x.charAt(0).toUpperCase() + x.slice(1)).join('');
  const base = byRegex ? `cmd${camel(byRegex[1])}Arg` : literal ? `cmd${camel(literal[1])}${camel(literal[2])}` : regex ? `cmd${camel(regex[1])}` : 'cmdX';
  let name = base;

  for(let i = 2; taken.has(name); i++) name = `${base}${i}`;
  taken.add(name);
  return name;
}
