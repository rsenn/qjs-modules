/* utilities/lib/migrate.js: plan and apply the "entry point -> lib/" migration.
 *
 *   planMigration(entry, opts)   analyse the entry point, return a plan (JSON-able)
 *   applyPlan(plan, opts)        run the plan with the narrow tools, verify, summarise
 *   verifyProject(entry)         parse + undefined-name check of the entry and lib/
 *
 * The user-facing CLIs are utilities/extract-js.js --migrate-plan (the planner) and
 * utilities/move-function.js --apply-plan (the executor). The narrow tools do the edits:
 * wrap-arrow.js, wrap-phase.js, hoist-main.js, split-top.js, lib-imports.js.
 *
 * Runs under bun or node (plain ESM, no phalanx runtime).
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { parse } from './parse.js';
import { collectPatternNames, walkAst, GLOBALS } from './ast.js';
import { scriptPrologue } from './script.js';

const TOOLS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PARSE_OPTS = { module: true, next: true, ranges: true, loc: true };
const RUNTIME = 'lib/session/runtime.js';

const parseSrc = src => parse(src, PARSE_OPTS);
const kebab = s => s.replace(/^boot(?=[A-Z])/, '').replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();

/* ---- planner ------------------------------------------------------------------------------------------------- */

/* which state module a top-level name belongs in: by what it is called, overridable with opts.areas {name: dest} */
const AREAS = [
  [/gateway|model|rating|rate|skip|standby|availab|route|proxy|explor|quota|provider|keyscope|fallback/i, 'lib/gateway/state.js'],
  [/agent|delegate|tool|prompt|stop|harness|approve|turn|usage|spent|control|hook|notes|scratch|restart|sub|task/i, 'lib/agent/state.js'],
];
const areaOf = (name, areas) => areas?.[name] ?? AREAS.find(([re]) => re.test(name))?.[1] ?? 'lib/session/state.js';

const stmtKind = st => {
  if(st.type === 'VariableDeclaration' && st.declarations.length === 1 && st.declarations[0].init?.type === 'ArrowFunctionExpression') return { shape: 'const', name: st.declarations[0].id.name, arrow: st.declarations[0].init };
  if(st.type === 'ExpressionStatement') {
    const e = st.expression;
    if(e.type === 'AssignmentExpression' && e.left.type === 'Identifier' && e.right.type === 'ArrowFunctionExpression') return { shape: 'assign', name: e.left.name, arrow: e.right };
    if(e.type === 'CallExpression' && e.callee.type === 'Identifier' && e.arguments.length === 1 && e.arguments[0].type === 'ArrowFunctionExpression') return { shape: 'call', name: e.callee.name, arrow: e.arguments[0] };
  }
  return null;
};

export function planMigration(entry, opts = {}) {
  const src = fs.readFileSync(entry, 'utf8');
  const ast = parseSrc(src);
  const mainName = opts.main ?? 'main';
  const main = ast.body.find(n => n.type === 'FunctionDeclaration' && n.id.name === mainName);
  if(!main) throw new Error(`${entry}: no function ${mainName}()`);
  const text = n => src.slice(n.start, n.end);
  const lines = n => n.loc.end.line - n.loc.start.line + 1;
  const phaseLines = opts.phaseLines ?? 120;
  const root = opts.root ?? '.';

  const stmts = main.body.body;
  const isExpose = s => s.type === 'ExpressionStatement' && s.expression.callee?.name === 'expose';
  const hasExpose = stmts.some(isExpose);

  /* the statements that become phases: everything except nested function declarations, the expose table and a final
     run of calls that is already the call chain (await bootX(); ...) */
  const movable = stmts.filter(s => s.type !== 'FunctionDeclaration' && !isExpose(s));
  const chain = s => s.type === 'ExpressionStatement' && s.expression.type === 'AwaitExpression' && s.expression.argument.type === 'CallExpression' && /^boot[A-Z]/.test(s.expression.argument.callee?.name ?? '');
  const body = movable.filter(s => !chain(s));

  /* chunk into phases of about phaseLines at statement boundaries */
  const phases = [];
  let cur = [];
  const flush = () => { if(cur.length) phases.push(cur); cur = []; };
  let size = 0;
  for(const s of body) {
    cur.push(s);
    size += lines(s);
    if(size >= phaseLines) { flush(); size = 0; }
  }
  flush();
  const names = (opts.phaseNames ?? []).slice();
  const used = new Set(stmts.flatMap(s => (chain(s) ? [s.expression.argument.callee.name] : [])));
  const phasePlans = phases.map((g, i) => {
    let name = names[i] ?? `bootPhase${i + 1}`;
    while(used.has(name)) name += '2';
    used.add(name);
    return { name, dest: `lib/boot/${kebab(name)}.js`, statements: g.length, lines: g.reduce((a, s) => a + lines(s), 0), firstText: text(g[0]).slice(0, 60), lastText: text(g.at(-1)).slice(0, 60), firstIndex: stmts.indexOf(g[0]), lastIndex: stmts.indexOf(g.at(-1)) };
  });

  /* arrows directly in main that stay outside a phase are not planned: a phase carries them. --wrap-arrows lists the big
     ones as their own functions first (their own file) */
  const arrows = [];
  if(opts.wrapArrows) {
    for(const s of body) {
      const k = stmtKind(s);
      if(k && lines(s) >= (opts.minArrow ?? 25)) arrows.push({ name: k.name, impl: k.shape === 'const' ? k.name : k.shape === 'assign' ? `${k.name}Now` : k.name.replace(/^set/, '').replace(/^./, c => c.toLowerCase()) + 'Now', shape: k.shape, lines: lines(s) });
    }
  }

  /* top-level declarations -> state modules */
  const top = ast.body.filter(n => n.type !== 'ImportDeclaration' && n !== main && n.type !== 'TryStatement');
  const map = {};
  const stay = [];
  for(const st of top) {
    let d = st.type === 'ExportNamedDeclaration' && st.declaration ? st.declaration : st;
    let nms = [];
    if(d.type === 'FunctionDeclaration') nms = [d.id.name];
    else if(d.type === 'VariableDeclaration') nms = d.declarations.flatMap(x => [...collectPatternNames(x.id)]);
    else if(d.type === 'ExpressionStatement' && d.expression.type === 'CallExpression' && d.expression.callee.type === 'Identifier') nms = [d.expression.callee.name];
    else { stay.push(text(st).slice(0, 40)); continue; }
    const dest = areaOf(nms[0], opts.areas);
    (map[dest] ??= []).push(...nms);
  }

  /* what each phase reads that stays in the entry for now (a top-level name, an import) */
  const topDeclared = new Set(Object.values(map).flat());
  const importNames = new Set(ast.body.filter(n => n.type === 'ImportDeclaration').flatMap(n => n.specifiers.map(x => x.local.name)));
  const idsIn = stmtsOf => { const out = new Set(); for(const st of stmtsOf) walkAst(st, n => { if(n.type === 'Identifier') out.add(n.name); }); return out; };
  phasePlans.forEach((pp, i) => {
    const ids = idsIn(phases[i]);
    pp.stays = [...ids].filter(n => topDeclared.has(n)).sort();
    pp.imports = [...ids].filter(n => importNames.has(n)).sort();
  });

  /* every step is one call of the executor; a phase is wrapped, moved and its locals hoisted */
  const steps = [];
  if(!hasExpose) steps.push({ op: 'ensure-expose' });
  const edge = new Set(phasePlans.flatMap(p => [p.firstText, p.lastText]));
  const wrapped = arrows.filter(a => !phasePlans.some(p => p.firstText.includes(a.name) || p.lastText.includes(a.name)));
  if(wrapped.length) {
    steps.push({ op: 'wrap-arrow', names: wrapped.map(a => `${a.name}=${a.impl}`) });
    steps.push({ op: 'move', specs: wrapped.map(a => `${a.impl}:lib/boot/hooks.js`), label: 'hooks' });
  }
  for(const p of phasePlans) {
    steps.push({ op: 'wrap-phase', ...p });
    steps.push({ op: 'move', specs: [`${p.name}:${p.dest}`], label: p.name, dest: p.dest });
    steps.push({ op: 'hoist-main', label: p.name });
  }
  steps.push({ op: 'split-top', map });
  steps.push({ op: 'finalize-entry', main: mainName });
  steps.push({ op: 'verify' });

  return {
    version: 1,
    entry,
    root,
    main: mainName,
    runtime: opts.runtime ?? RUNTIME,
    summary: { mainLines: lines(main), phases: phasePlans.length, arrows: arrows.length, topNames: Object.values(map).flat().length, left: stay, comments: Object.values(map).flat() },
    steps,
  };
}

/* ---- executor ------------------------------------------------------------------------------------------------ */

const walkFiles = (dir, out = []) => {
  if(!fs.existsSync(dir)) return out;
  for(const f of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, f.name);
    if(f.isDirectory()) walkFiles(p, out);
    else if(p.endsWith('.js')) out.push(p);
  }
  return out;
};

/* path -> sha1 of the entry and every .js under lib/ (to report what a run added, changed and deleted) */
export const snapshot = (entry, root = '.') => {
  const m = new Map();
  for(const f of [entry, ...walkFiles(path.join(root, 'lib'))]) if(fs.existsSync(f)) m.set(path.normalize(f), crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex'));
  return m;
};
export const diffSnapshots = (a, b) => ({
  added: [...b.keys()].filter(k => !a.has(k)).sort(),
  modified: [...b.keys()].filter(k => a.has(k) && a.get(k) !== b.get(k)).sort(),
  deleted: [...a.keys()].filter(k => !b.has(k)).sort(),
});

const run = (script, args, cwd, label) => {
  const r = spawnSync(process.execPath, [path.join(TOOLS, script), ...args], { cwd, encoding: 'utf8' });
  if(r.status !== 0) throw new Error(`${label ?? script} failed (${r.status}):\n${(r.stdout ?? '') + (r.stderr ?? '')}`.trim());
  return (r.stdout ?? '').trim();
};

/* undefined names: an identifier read in a file that is declared nowhere in it (a flat check, like check-names.cjs) */
export function undefinedNames(file) {
  const src = fs.readFileSync(file, 'utf8').replace(/^#!.*/, '');
  const ast = parseSrc(src);
  const decl = new Set(GLOBALS);
  for(const g of ['std', 'os', 'scriptArgs', 'print', 'console', 'globalThis', 'process', 'require', 'module', 'exports', 'Buffer', 'performance']) decl.add(g);
  const add = p => { for(const n of collectPatternNames(p)) decl.add(n); };
  walkAst(ast, n => {
    if(n.type === 'ImportDeclaration') for(const s of n.specifiers) decl.add(s.local.name);
    else if(n.type === 'VariableDeclarator') add(n.id);
    else if((n.type === 'FunctionDeclaration' || n.type === 'ClassDeclaration') && n.id) decl.add(n.id.name);
    else if(n.type === 'FunctionExpression' && n.id) decl.add(n.id.name);
    else if(n.type === 'CatchClause' && n.param) add(n.param);
    if(/Function/.test(n.type) || n.type === 'ArrowFunctionExpression') for(const p of n.params) add(p);
  });
  const bad = [];
  walkAst(ast, (n, parent, key) => {
    if(n.type !== 'Identifier') return;
    if(parent?.type === 'MemberExpression' && key === 'property' && !parent.computed) return;
    if(parent?.type === 'Property' && key === 'key' && !parent.computed && !parent.shorthand) return;
    if(parent?.type === 'MethodDefinition' && key === 'key' && !parent.computed) return;
    if(parent?.type === 'PropertyDefinition' && key === 'key' && !parent.computed) return;
    if(parent?.type === 'LabeledStatement' || parent?.type === 'BreakStatement' || parent?.type === 'ContinueStatement') return;
    if(parent?.type === 'ExportSpecifier' || parent?.type === 'ImportSpecifier') return;
    if(!decl.has(n.name)) bad.push(`${file}:${n.loc.start.line}: ${n.name}`);
  });
  return bad;
}

/* every `runtime.X` that is read has an assignment somewhere (the old expose() table's job) */
export function danglingRuntimeReads(files) {
  const reads = new Map();
  const assigned = new Set();
  for(const f of files) {
    if(f.endsWith(RUNTIME)) continue;
    const t = fs.readFileSync(f, 'utf8');
    for(const m of t.matchAll(/const \{([^}]*)\} = runtime;/g)) for(const n of m[1].split(',')) { const k = n.trim().split(':')[0].trim(); if(k && !reads.has(k)) reads.set(k, f); }
    for(const m of t.matchAll(/(?<![/\w])runtime\.(?!js\b)(\w+)/g)) if(!reads.has(m[1])) reads.set(m[1], f);
    for(const m of t.matchAll(/(?<![/\w])runtime\.(\w+)\s*(?:=(?!=)|\+\+|--|\+=|-=)/g)) assigned.add(m[1]);
    for(const m of t.matchAll(/\(runtime\.(\w+) =/g)) assigned.add(m[1]);
  }
  return [...reads].filter(([n]) => !assigned.has(n)).map(([n, f]) => `${f}: runtime.${n} is never assigned`);
}

/* each file imported alone must load (a cycle through a state module breaks one entry order); needs qjsm or node */
export function importAlone(files, root) {
  const have = c => spawnSync('sh', ['-c', `command -v ${c}`]).status === 0;
  const tool = have('qjsm') ? 'qjsm' : null;
  if(!tool) return { skipped: true, failures: [] };
  const failures = [];
  for(const f of files) {
    const r = spawnSync(tool, ['-e', `import('${path.resolve(root, f)}').then(() => 0, e => { console.log(e.message); })`], { cwd: root, encoding: 'utf8' });
    const out = (r.stdout + r.stderr).trim();
    if(out && /not initialized|not defined|is not|Cannot|SyntaxError|could not load/i.test(out)) failures.push(`${f}: ${out.split('\n')[0]}`);
  }
  return { skipped: false, failures };
}

export function verifyProject(entry, root = '.') {
  const files = [entry, ...walkFiles(path.join(root, 'lib'))];
  const problems = [];
  for(const f of files) {
    try { problems.push(...undefinedNames(f)); } catch(e) { problems.push(`${f}: does not parse: ${e.message}`); }
  }
  problems.push(...danglingRuntimeReads(files));
  const alone = importAlone(walkFiles(path.join(root, 'lib')), root);
  problems.push(...alone.failures);
  return { problems, importAloneSkipped: alone.skipped, files: files.length };
}

/* ---- entry point finishing: prune imports, drop orphan comments, orientation header ---------------------------- */

const DIR_NOTES = {
  'lib/session/runtime.js': 'the live session (runtime.*)',
  'lib/commands': 'slash commands and their registry',
  'lib/agent': 'turn, loop, tools, delegates, approvals',
  'lib/gateway': 'models, availability, ratings, exploration',
  'lib/failover': 'failover, standby, takeover, handoff',
  'lib/session': 'persistence, cache, transcript, state',
  'lib/tui': 'terminal UI, panes, pager',
  'lib/clients': 'provider clients',
  'lib/boot': 'the boot phases main() calls, in order',
};

export function finalizeEntry(entry, { main = 'main', root = '.' } = {}) {
  let src = fs.readFileSync(entry, 'utf8');
  const ast = parseSrc(src);
  const shebang = src.startsWith('#!') ? src.slice(0, src.indexOf('\n') + 1) : '';
  const firstComment = (src.slice(shebang.length).match(/^\s*(\/\*\*?[\s\S]*?\*\/)/) ?? [])[1] ?? '';
  const imports = ast.body.filter(n => n.type === 'ImportDeclaration');
  const rest = ast.body.filter(n => n.type !== 'ImportDeclaration');
  const nodeText = n => src.slice(n.start, n.end);
  /* the comment right before a statement stays with it */
  const leading = n => {
    const i = ast.body.indexOf(n);
    const prev = i > 0 ? ast.body[i - 1].end : (firstComment ? src.indexOf(firstComment) + firstComment.length : 0);
    const gap = src.slice(prev, n.start);
    const m = gap.match(/(\/\*[\s\S]*?\*\/\s*|\/\/[^\n]*\n\s*)$/);
    return m ? m[0].trim() + '\n' : '';
  };
  const bodyText = rest.map(n => leading(n) + nodeText(n)).join('\n\n');
  /* keep an import only when a name of it is read outside the imports (comments do not count) */
  const code = bodyText.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const keptImports = [];
  for(const im of imports) {
    if(im.specifiers.length === 0) { keptImports.push(nodeText(im)); continue; }
    const used = im.specifiers.filter(s => new RegExp(`\\b${s.local.name}\\b`).test(code));
    if(!used.length) continue;
    if(used.length === im.specifiers.length) { keptImports.push(nodeText(im)); continue; }
    const named = used.map(s => (s.imported && s.imported.name !== s.local.name ? `${s.imported.name} as ${s.local.name}` : s.local.name));
    keptImports.push(`import { ${named.join(', ')} } from '${im.source.value}';`);
  }

  /* the orientation header: flow from main's call chain, directories that exist, docs that exist */
  const mainNode = rest.find(n => n.type === 'FunctionDeclaration' && n.id.name === main);
  const chain = (mainNode?.body.body ?? []).filter(s => s.type === 'ExpressionStatement' && s.expression.type === 'AwaitExpression' && s.expression.argument.type === 'CallExpression').map(s => src.slice(s.expression.argument.callee.start, s.expression.argument.callee.end));
  const lines = [];
  lines.push(`/* ${path.basename(entry)}: thin entry point; the program lives under lib/.`, ' *', ' * flow (main() below):', ...wrapChain(chain, ' *   '));
  lines.push(' *', ' * where things are:');
  for(const [p, note] of Object.entries(DIR_NOTES)) if(fs.existsSync(path.join(root, p))) lines.push(` *   ${(p.endsWith('.js') ? p : `${p}/`).padEnd(24)} ${note}`);
  for(const f of walkFiles(path.join(root, 'lib')).filter(f => f.endsWith('/state.js') && !f.includes('/boot/')).map(f => path.relative(root, f)).sort()) lines.push(` *   ${f.padEnd(24)} state this area owns`);
  const docs = ['doc/17_ARCHITECTURE.md', 'TODO.md'].filter(d => fs.existsSync(path.join(root, d)));
  if(docs.length) lines.push(' *', ` * docs: ${docs.join(', ')}`);
  lines.push(' */');
  const header = /thin entry point; the program lives under lib\//.test(src) ? '' : lines.join('\n') + '\n\n';

  /* the old file comment stays, after the orientation header */
  const out = shebang + header + (firstComment ? firstComment + '\n\n' : '') + keptImports.join('\n') + '\n\n' + bodyText + '\n';
  fs.writeFileSync(entry, out.replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, '\n\n'));
}

const wrapChain = (chain, prefix) => {
  const out = [];
  let line = '';
  for(const c of ['parseArgs', ...chain, 'run']) {
    const add = line ? `${line} -> ${c}` : c;
    if((prefix + add).length > 74) { out.push(prefix + line); line = `-> ${c}`; } else line = add;
  }
  if(line) out.push(prefix + line);
  return out;
};


/* ---- executor: one step per call ------------------------------------------------------------------------------- */

function findMain(ast, mainName) {
  const main = ast.body.find(n => n.type === 'FunctionDeclaration' && n.id.name === mainName);
  if(!main) throw new Error(`no function ${mainName}()`);
  return main;
}

function ensureExpose(entry, root, runtimeFile, mainName) {
  const f = path.join(root, entry);
  let src = fs.readFileSync(f, 'utf8');
  const ast = parseSrc(src);
  const main = findMain(ast, mainName);
  if(main.body.body.some(s => s.type === 'ExpressionStatement' && s.expression.callee?.name === 'expose')) return 'already there';
  const rt = path.join(root, runtimeFile);
  let rtSrc = fs.existsSync(rt) ? fs.readFileSync(rt, 'utf8') : '/* the live objects of the running session */\nexport const runtime = {};\n';
  if(!/export function expose/.test(rtSrc)) {
    rtSrc += "\nexport function expose(table) {\n  for(const [name, [get, set]] of Object.entries(table)) Object.defineProperty(runtime, name, { get, ...(set ? { set } : {}), enumerable: true, configurable: true });\n}\n";
    fs.mkdirSync(path.dirname(rt), { recursive: true });
    fs.writeFileSync(rt, rtSrc);
  }
  const rel = './' + path.relative(path.dirname(f), rt);
  const imp = `import { expose } from '${rel}';`;
  const last = ast.body.filter(n => n.type === 'ImportDeclaration').at(-1);
  src = last ? src.slice(0, last.end) + '\n' + imp + src.slice(last.end) : src.replace(/^(#!.*\n)?/, `$1${imp}\n`);
  const m2 = findMain(parseSrc(src), mainName);
  src = src.slice(0, m2.body.start + 1) + '\n  expose({});\n' + src.slice(m2.body.start + 1);
  fs.writeFileSync(f, src);
  return 'added expose({}) to main()';
}

/* expose() was only scaffolding for the mover: it leaves runtime.js again */
function dropExposeFromRuntime(root, runtimeFile) {
  const rt = path.join(root, runtimeFile);
  if(!fs.existsSync(rt)) return;
  const s = fs.readFileSync(rt, 'utf8').replace(/\nexport function expose\(table\) \{[\s\S]*?\n\}\n/, '\n').replace(/\n{3,}/g, '\n\n');
  fs.writeFileSync(rt, s);
}

/* the statements of main from the one that starts with firstText to the one that starts with lastText, as line numbers */
function resolvePhase(entry, root, mainName, firstText, lastText) {
  const src = fs.readFileSync(path.join(root, entry), 'utf8');
  const stmts = findMain(parseSrc(src), mainName).body.body;
  const at = (txt, from = 0) => stmts.findIndex((st, i) => i >= from && src.slice(st.start, st.end).startsWith(txt));
  const a = at(firstText);
  const b = a < 0 ? -1 : at(lastText, a);
  if(a < 0 || b < 0) throw new Error(`phase statements not found any more: "${firstText.slice(0, 40)}" .. "${lastText.slice(0, 40)}"`);
  return [stmts[a].loc.start.line, stmts[b].loc.start.line];
}

/* the kinds of step, each a function (opts, args) -> note; `args` are the positional words after the entry */
const STEPS = {
  'ensure-expose': (o) => ensureExpose(o.entry, o.root, o.runtime, o.main),
  'wrap-arrow': (o, args) => run('wrap-arrow.js', [o.entry, ...args], o.root),
  'wrap-phase': (o, args) => {
    const [name] = args;
    const [from, to] = resolvePhase(o.entry, o.root, o.main, o.firstText, o.lastText);
    return run('wrap-phase.js', [o.entry, name, String(from), String(to)], o.root, `wrap-phase ${name}`);
  },
  'move': (o, args) => run('move-function.js', [o.entry, ...args, '--move', '--lift-ctx=*', '--ctx-runtime', '--no-undo'], o.root, 'move'),
  'hoist-main': (o) => run('hoist-main.js', [o.entry], o.root),
  'split-top': (o) => {
    const mapFile = path.join(o.root, '.migrate-map.json');
    fs.writeFileSync(mapFile, o.map);
    try {
      const a = run('split-top.js', [o.entry, mapFile], o.root, 'split-top');
      const b = run('lib-imports.js', [mapFile.replace(/\.json$/, '.names.json')], o.root, 'lib-imports');
      const c = run('live-reads.js', ['lib', o.entry], o.root, 'live-reads');
      return [a, b, c].filter(Boolean).join('\n');
    } finally {
      fs.rmSync(mapFile, { force: true });
      fs.rmSync(mapFile.replace(/\.json$/, '.names.json'), { force: true });
    }
  },
  'finalize-entry': (o) => {
    dropExposeFromRuntime(o.root, o.runtime);
    finalizeEntry(path.join(o.root, o.entry), { main: o.main, root: o.root });
    return 'entry pruned, orientation header written';
  },
  'verify': () => '',
};
/* steps after which the undefined-name check is meaningful (before them the new modules still miss their neighbours) */
const CHECKS_NAMES = new Set(['move', 'split-top', 'finalize-entry', 'verify']);

const opt = (argv, name) => argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);

/* utilities/move-function.js --step=KIND ENTRY [WORDS] [--main=NAME] [--runtime=FILE] [--root=DIR] [--first-text=T --last-text=T] [--map=JSON] */
export async function cliStep(argv) {
  const kind = opt(argv, 'step');
  if(!kind || argv.includes('--help') || !STEPS[kind]) {
    console.log(`Usage: move-function.js --step=KIND ENTRY.js [WORDS] [--main=NAME] [--runtime=FILE] [--root=DIR] [--dry-run]\n  KIND: ${Object.keys(STEPS).join(' | ')}\n  wrap-phase also takes --first-text=TEXT --last-text=TEXT (the first and last statement of the phase in main()),\n  split-top takes --map=JSON ({ "lib/area/state.js": [names] }). One step of a plan script made by\n  extract-js.js --migrate-plan; prints the paths added, modified and deleted; exit status 1 when the step or its verification fails.`);
    process.exit(kind && !STEPS[kind] ? 1 : kind ? 0 : 1);
  }
  const words = argv.filter(a => !a.startsWith('--'));
  const entry = words[0];
  const root = path.resolve(opt(argv, 'root') ?? '.');
  const o = { entry, root, main: opt(argv, 'main') ?? 'main', runtime: opt(argv, 'runtime') ?? RUNTIME, firstText: opt(argv, 'first-text'), lastText: opt(argv, 'last-text'), map: opt(argv, 'map') };
  if(argv.includes('--dry-run')) { console.log(`dry run: step ${kind} on ${entry} ${words.slice(1).join(' ')}`); process.exit(0); }
  const before = snapshot(path.join(root, entry), root);
  const rel = m => new Map([...m].map(([k, v]) => [path.relative(root, k), v]));
  let note = '';
  try { note = STEPS[kind](o, words.slice(1)) ?? ''; } catch(e) { console.error(`step ${kind} failed: ${e.message}`); process.exit(1); }
  if(note) console.log(note);
  const d = diffSnapshots(rel(before), rel(snapshot(path.join(root, entry), root)));
  console.log(`added (${d.added.length}): ${d.added.join(' ') || '-'}`);
  console.log(`modified (${d.modified.length}): ${d.modified.join(' ') || '-'}`);
  console.log(`deleted (${d.deleted.length}): ${d.deleted.join(' ') || '-'}`);
  const changed = [...d.added, ...d.modified].map(f => path.join(root, f));
  const problems = [];
  for(const f of changed) { try { parseSrc(fs.readFileSync(f, 'utf8').replace(/^#!.*/, '')); } catch(e) { problems.push(`${path.relative(root, f)}: does not parse: ${e.message}`); } }
  if(!problems.length && kind === 'verify') { const v = verifyProject(entry, root); problems.push(...v.problems); console.log(`verified ${v.files} files${v.importAloneSkipped ? ' (import-alone check skipped: no qjsm)' : ''}`); }
  else if(!problems.length && CHECKS_NAMES.has(kind)) for(const f of changed) { try { problems.push(...undefinedNames(f)); } catch(e) { /* reported above */ } }
  for(const p of problems) console.error(`  ${p}`);
  console.log(problems.length ? `${problems.length} problem(s)` : 'step ok');
  process.exit(problems.length ? 1 : 0);
}

/* ---- planner output: the plan script --------------------------------------------------------------------------- */

const shq = x => `'${String(x).replace(/'/g, `'\\''`)}'`;

export function validatePlan(plan) {
  const err = [];
  if(plan.version !== 1) err.push('version must be 1');
  if(!plan.entry) err.push('no entry');
  const names = plan.steps.filter(s => s.op === 'wrap-phase').map(s => s.name);
  if(new Set(names).size !== names.length) err.push('duplicate phase names');
  const dests = plan.steps.filter(s => s.op === 'wrap-phase').map(s => s.dest);
  if(new Set(dests).size !== dests.length) err.push('two phases write the same file');
  const split = plan.steps.find(s => s.op === 'split-top');
  if(split) { const all = Object.values(split.map).flat(); if(new Set(all).size !== all.length) err.push('a name is mapped to two state modules'); }
  for(const s of plan.steps) if(s.op === 'wrap-phase' && (!s.firstText || !s.lastText)) err.push(`phase ${s.name}: no anchors`);
  return err;
}

export function renderPlanScript(plan, opts = {}) {
  const entry = plan.entry;
  const mover = fs.existsSync('./tools/move-function.js') ? './tools/move-function.js' : path.join(TOOLS, 'move-function.js');
  const common = `--main=${shq(plan.main)} --runtime=${shq(plan.runtime)}`;
  const steps = plan.steps;
  const N = steps.length;
  const mv = (...a) => ['bun', shq(mover), ...a].join(' ');
  const header = [
    '#!/bin/sh',
    'set -eu',
    '',
    `# Migration plan for ${entry}: ${plan.summary.phases} phases of ${plan.main}(), ${plan.summary.topNames} top-level names -> lib/<area>/state.js (${N} steps)`,
    `# Usage: $0 [rollback${opts.comments ? '|comments [--yes]' : ''}]`,
    '',
  ];
  const commentsCmd = opts.comments ? ['bun', shq(path.join(TOOLS, 'extract-js.js')), shq(entry), '--no-semantic', '--no-color', '--all', shq(`--grep=/^(${plan.summary.comments.join('|')})$/`), '--apply-comment'].join(' ') : undefined;
  const lines = [...header, ...scriptPrologueFor({ file: entry, smokeTestCmd: opts.smoke ?? 'sh smoke.sh', commitEach: opts.commit, requireCleanTree: opts.requireClean !== false, commentsCmd, backupTree: ['lib', entry] }, N)];
  steps.forEach((s, i) => {
    const slot = i + 1;
    const label = s.label ?? s.name ?? '';
    const kind = s.op;
    const dest = s.dest ?? (kind === 'split-top' ? Object.keys(s.map).join(', ') : kind === 'finalize-entry' ? entry : 'lib/');
    lines.push(`# ---- step ${slot}/${N}: ${kind}${label ? ' ' + label : ''} (${kind === 'move' ? 'function' : kind}) -> ${dest} ----`);
    if(kind === 'wrap-phase') {
      lines.push(`#   source: ${entry}, ${plan.main}() statements "${s.firstText.slice(0, 40).replace(/\s+/g, ' ')}" .. "${s.lastText.slice(0, 40).replace(/\s+/g, ' ')}"`);
      lines.push(`#   dest: ${s.dest} (next step)`);
      lines.push(`#   why: phase of ${plan.main}(): ${s.statements} statements, ${s.lines} lines`);
      lines.push(`#   lift: what later phases read of its locals is hoisted to the top of ${plan.main}() (then runtime props)`);
      if(s.imports?.length) lines.push(`#   imports touched: ${s.imports.join(', ')}`);
      for(const d of s.stays ?? []) lines.push(`#   ! ${d} stays in source until the split-top step`);
    } else if(kind === 'move') {
      lines.push(`#   source: ${entry}`, `#   dest: ${dest}`, `#   lift: --lift-ctx=* --ctx-runtime (closure variables become runtime reads and writes)`);
    } else if(kind === 'split-top') {
      for(const [d, n] of Object.entries(s.map)) lines.push(`#   ${d}: ${n.length} names (${n.slice(0, 8).join(', ')}${n.length > 8 ? ', ...' : ''})`);
      lines.push('#   why: a value nothing reassigns is exported and imported; a reassigned one is a runtime property');
    } else if(kind === 'hoist-main') {
      lines.push(`#   why: ${plan.main}() declares its shared locals first, so moved code can read them before their old declaration`);
    }
    const args = {
      'ensure-expose': [`--step=ensure-expose`, shq(entry), common],
      'wrap-arrow': [`--step=wrap-arrow`, shq(entry), ...(s.names ?? []).map(shq), common],
      'wrap-phase': [`--step=wrap-phase`, shq(entry), shq(s.name), `--first-text=${shq(s.firstText)}`, `--last-text=${shq(s.lastText)}`, common],
      'move': [shq(entry), ...(s.specs ?? []).map(shq), '--move', "'--lift-ctx=*'", '--ctx-runtime', '--no-undo'],
      'hoist-main': [`--step=hoist-main`, shq(entry), common],
      'split-top': [`--step=split-top`, shq(entry), `--map=${shq(JSON.stringify(s.map))}`, common],
      'finalize-entry': [`--step=finalize-entry`, shq(entry), common],
      'verify': [`--step=verify`, shq(entry), common],
    }[kind];
    const argsLine = mv(...args);
    const name = `${kind}${label ? ' ' + label : ''}`;
    lines.push(...migrationStepBlock(slot, N, { name, argsLine, commit: opts.commit ? { subject: `migrate: ${kind}${label ? ' ' + label : ''}  ${entry}`, body: lines.filter(l => l.startsWith('#   ')).slice(-4).map(l => l.slice(4)).join('\n') || kind } : null }));
  });
  lines.push(`log "Migration complete: $STEP_DONE/${N} steps"`, 'log "Rollback with: $0 rollback"', '');
  return lines.join('\n');
}

/* the shared prologue (state file, PLAN_ID, backups, smoke, rollback) plus a whole-tree backup for steps that touch many files */
function scriptPrologueFor(opts, N) {
  const lines = scriptPrologue(opts, N);
  /* backup_tree/restore_tree: lib/ and the entry as a tar per step; rollback restores the state before step 1 */
  const tree = opts.backupTree.map(shq).join(' ');
  const defs = [
    'backup_tree() {',
    `  tar -cf "$BACKUP_DIR/step-$1.tar" ${tree} 2>/dev/null || true`,
    '}',
    'restore_tree() {',
    `  if [ -f "$BACKUP_DIR/step-$1.tar" ]; then rm -rf ${opts.backupTree.filter(p => !p.endsWith('.js')).map(shq).join(' ')} && tar -xf "$BACKUP_DIR/step-$1.tar"; return 0; fi`,
    '  return 1',
    '}',
    '',
  ];
  const at = lines.findIndex(l => l.startsWith('rollback() {'));
  lines.splice(at, 0, ...defs);
  const rb = lines.findIndex(l => l.includes('restore_backup "$SRC_FILE" "$s" || true'));
  lines.splice(rb + 2, 0, '  restore_tree 1 || true');
  return lines;
}

function migrationStepBlock(slot, N, st) {
  const L = [];
  L.push(`if [ "\${STEP_DONE:-0}" -lt ${slot} ]; then`);
  L.push(`  log "Step ${slot}/${N}: ${st.name}"`);
  L.push(`  backup_file "$SRC_FILE" ${slot}`);
  L.push(`  backup_tree ${slot}`);
  L.push(`  step_out="$(${st.argsLine} 2>&1)" && step_rc=0 || step_rc=$?`);
  L.push(`  printf '%s\\n' "$step_out"`);
  L.push(`  if [ "$step_rc" != 0 ]; then`);
  L.push(`    restore_tree ${slot} || true`);
  L.push(`    save_state`);
  L.push(`    fail "step ${slot} (${st.name}) failed, exit $step_rc; the tree is back at the state before it"`);
  L.push(`  fi`);
  if(st.commit) {
    L.push(`  git add -- lib "$SRC_FILE" 2>/dev/null || true`);
    L.push(`  if git diff --cached --quiet 2>/dev/null; then`);
    L.push(`    warn "nothing to commit for step ${slot}"`);
    L.push(`  else`);
    L.push(`    git commit -m ${shq(st.commit.subject)} -m ${shq(st.commit.body)} >/dev/null`);
    L.push(`    MADE_COMMITS=$((MADE_COMMITS+1))`);
    L.push(`  fi`);
  }
  L.push(`  if ! run_smoke "$SRC_FILE" ${shq(st.name)} "lib"; then`);
  L.push(`    warn "rolling back step ${slot}..."`);
  L.push(`    restore_tree ${slot} || true`);
  if(st.commit) L.push(`    if [ "\${MADE_COMMITS:-0}" -gt 0 ]; then git reset --soft HEAD~1 >/dev/null 2>&1 || true; MADE_COMMITS=$((MADE_COMMITS-1)); fi`);
  L.push(`    save_state`);
  L.push(`    fail "smoke test failed at step ${slot} (${st.name}); aborted"`);
  L.push(`  fi`);
  L.push(`  STEP_DONE=${slot}`);
  L.push(`  save_state`);
  L.push(`fi`);
  L.push('');
  return L;
}

/* utilities/extract-js.js --migrate-plan ENTRY [--out=plan.sh] [--dry-run] ... */
export function cliPlan(argv) {
  const entry = argv.find(a => !a.startsWith('--'));
  if(!entry || argv.includes('--help')) {
    console.log('Usage: extract-js.js --migrate-plan ENTRY.js [--out=plan.sh] [--dry-run] [--main=NAME] [--phase-lines=120] [--phase-names=a,b,c]\n                     [--areas=MAP.json] [--wrap-arrows] [--smoke=CMD] [--commit] [--comments] [--root=DIR]\n\nAnalyses the entry point (wrap arrows, split main() into phases -> lib/boot/<phase>.js, hoist main(), split the top level\ninto lib/<area>/state.js) and writes a resumable plan script (stdout, or --out). --dry-run prints it and writes nothing.\nRun it: sh plan.sh   (resume: run again; undo: sh plan.sh rollback). Each step is one call of move-function.js.');
    process.exit(entry ? 0 : 1);
  }
  let plan;
  try {
    plan = planMigration(entry, {
      main: opt(argv, 'main'), root: opt(argv, 'root'),
      phaseLines: opt(argv, 'phase-lines') ? +opt(argv, 'phase-lines') : undefined,
      phaseNames: opt(argv, 'phase-names')?.split(','),
      areas: opt(argv, 'areas') ? JSON.parse(fs.readFileSync(opt(argv, 'areas'), 'utf8')) : undefined,
      wrapArrows: argv.includes('--wrap-arrows'),
    });
  } catch(e) { console.error(`extract-js: ${e.message}`); process.exit(1); }
  const err = validatePlan(plan);
  if(err.length) { console.error(`plan invalid:\n  ${err.join('\n  ')}`); process.exit(1); }
  const script = renderPlanScript(plan, { smoke: opt(argv, 'smoke'), commit: argv.includes('--commit'), comments: argv.includes('--comments') });
  const out = opt(argv, 'out');
  const dry = argv.includes('--dry-run');
  console.error(`plan for ${plan.entry}: ${plan.summary.phases} phases, ${plan.summary.topNames} top-level names, ${plan.steps.length} steps${plan.summary.left.length ? `; stays in the entry: ${plan.summary.left.join(' | ')}` : ''}`);
  if(dry || !out) process.stdout.write(script);
  if(!dry && out) { fs.writeFileSync(out, script, { mode: 0o755 }); console.error(`wrote ${out} (run: sh ${out})`); }
  process.exit(0);
}
