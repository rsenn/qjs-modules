#!/usr/bin/env bun
/**
 * move-function.js
 * Extract / move top-level OR nested functions (and classes) plus dependency
 * closures into lib/<domain>/<module>.js files.
 *
 * Supports per-function combinations of:
 *   - "lifting to argument" (`arg`): adds closure var(s) as parameter(s) to the
 *     moved function and appends argument(s) at call sites in the source file.
 *   - "lifting to state export" (`state`): promotes closure variable declaration(s)
 *     to module scope (`export const/let ...`), removes them from the enclosing
 *     scope, and imports them back into the source file.
 *
 * Also migrates leading comments attached to moved functions/classes (skipping
 * the "// --- Moved from ... ---" header when such a comment is present) and
 * merges imports cleanly at the top of existing destination files.
 *
 * Usage:
 *   bun move-function.js <source.js> <fn1[:dest]> [fn2[:dest] ...] [options]
 *
 * Options:
 *   --help, -h            Show this help and exit
 *   --move                Remove moved declarations from source
 *   --dry                 Print plan + generated code, no writes
 *   --force               Allow low-confidence destination
 *   --thresh=N            Min classification score (default 20)
 *   --no-deps             Skip top-level dependency closure
 *   --keep-outer          Do not lift closure vars (just report)
 *   --no-promote-closure  Disable automatic closure lifting
 *   --lift-ctx=FN[,FN]    Pass ALL closure variables of FN in one object: FN(..., ctx) starts with
 *                         `const { a, b } = ctx;`, the call sites get `makeCtx()` and the enclosing
 *                         function gets `const makeCtx = () => ({ a, b, ... });` (kept up to date by
 *                         every run). `*` for every moved function. --ctx-factory=NAME renames it.
 *   --ctx-runtime         With --lift-ctx: no `ctx` parameter; the function destructures `runtime` (lib/session/runtime.js),
 *                         a variable it assigns is written as `runtime.name`, and the enclosing function's
 *                         `expose({ name: [() => name, v => (name = v)] })` table gets the names.
 *   --runtime-module=PATH Where the runtime object lives (default lib/session/runtime.js)
 *   --lift-arg=SPEC       Force arg lifting: "fn:a,b" or "a,b" (repeatable)
 *   --lift-state=SPEC     Force state export lifting: "fn:a,b" or "a,b" (repeatable)
 *   --lift-helper=SPEC    Copy a function-scoped helper along ("fn:a,b" or "a,b", repeatable).
                        Helpers that are never reassigned are copied automatically.
  --shared-state=FILE   Put promoted state vars into this file
 *   --undo-script[=FILE]  Write executable bash undo script (default: .move-undo/)
 *   --no-undo             Skip generating an undo script
 *   --verbose, -v         Log progress to stderr
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { parse } from './lib/parse.js';
import { walkAst, collectPatternNames, collectIdentifierUsage, collectLocals, isReferencePosition, isWritePosition, getTopLevelBoundNames, GLOBALS } from './lib/ast.js';
import { tokenize } from './lib/words.js';
import { walkJs, extractExportsAndImports } from './lib/lib-index.js';
import { makeExportedDeclaration, toRelativeImport, resolveImportPath, extractLeadingComment } from './lib/source.js';

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
const argv = process.argv.slice(2);
if(argv.some(a => a.startsWith('--step='))) {
  const m = await import('./lib/migrate.js');
  await m.cliStep(argv);
}
const positional = [];
let doMove = false;
let dryRun = false;
let force = false;
let noDeps = false;
let keepOuter = false;
let promoteClosure = true;
let sharedStateFile = null;
let threshold = 20;
let verbose = false;
let showHelp = false;
let undoScriptPath = null; /* null/"" = auto .move-undo/undo-NNN-fn.sh */
let noUndo = false;

// Map<fnName | '*', Set<varName>>
const forcedArgVars = new Map();
const forcedStateVars = new Map();
const forcedHelperVars = new Map();
const ctxFns = new Set(); /* --lift-ctx: functions that take their closure variables as one `ctx` object */
let ctxFactory = "makeCtx";
let runtimeModule = "lib/session/runtime.js";
let ctxRuntime = false; /* --ctx-runtime: the shared runtime object instead of a ctx parameter */

// Verbose logger — writes to stderr with a consistent prefix
let vlogDepth = 0;
function vlog(...args) {
  if(!verbose) return;
  const indent = "  ".repeat(vlogDepth);
  console.error(`[v] ${indent}${args.join(" ")}`);
}
function vlogEnter(...args) {
  vlog(...args);
  vlogDepth++;
}
function vlogExit(...args) {
  vlogDepth = Math.max(0, vlogDepth - 1);
  vlog(...args);
}

function addSpec(map, raw) {
  for(const part of raw
    .split(",")
    .map(s => s.trim())
    .filter(Boolean)) {
    const colon = part.indexOf(":");
    if(colon > 0) {
      const fnKey = part.slice(0, colon).trim();
      const vars = part
        .slice(colon + 1)
        .split(/[;|]/)
        .map(s => s.trim())
        .filter(Boolean);
      if(!map.has(fnKey)) map.set(fnKey, new Set());
      for(const v of vars) map.get(fnKey).add(v);
    } else {
      if(!map.has("*")) map.set("*", new Set());
      map.get("*").add(part);
    }
  }
}

for(const a of argv) {
  if(a === "--help" || a === "-h") showHelp = true;
  else if(a === "--move") doMove = true;
  else if(a === "--dry") dryRun = true;
  else if(a === "--force") force = true;
  else if(a === "--no-deps") noDeps = true;
  else if(a === "--keep-outer") keepOuter = true;
  else if(a === "--no-promote-closure") promoteClosure = false;
  else if(a === "--verbose" || a === "-v") verbose = true;
  else if(a === "--no-undo") noUndo = true;
  else if(a === "--undo-script") undoScriptPath = "";
  else if(a.startsWith("--undo-script=")) undoScriptPath = a.slice(14);
  else if(a.startsWith("--lift-arg=")) addSpec(forcedArgVars, a.slice(11));
  else if(a.startsWith("--lift-state=")) addSpec(forcedStateVars, a.slice(13));
  else if(a.startsWith("--lift-ctx=")) a.slice(11).split(",").filter(Boolean).forEach(n => ctxFns.add(n));
  else if(a.startsWith("--ctx-factory=")) ctxFactory = a.slice(14);
  else if(a === "--ctx-runtime") ctxRuntime = true;
  else if(a.startsWith("--runtime-module=")) runtimeModule = a.slice(17);
  else if(a.startsWith("--lift-helper=")) addSpec(forcedHelperVars, a.slice(14));
  else if(a.startsWith("--shared-state=")) sharedStateFile = a.slice(15);
  else if(a.startsWith("--thresh=")) threshold = parseInt(a.slice(9), 10);
  else positional.push(a);
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------
function printHelp() {
  const text = `
move-function.js — extract/move functions (and classes) + closure deps into lib/<domain>/<module>.js

USAGE
  bun move-function.js <source.js> <fn1[:dest]> [fn2[:dest] ...] [options]

ARGUMENTS
  <source.js>           Source file to move declarations out of (e.g. repl.js)
  <fn1[:dest]>          One or more top-level or nested function/class names.
                        Each name may optionally carry an explicit destination
                        file path after a colon:
                          listWidth                  → classified into lib/…
                          listWidth:lib/tui/tui.js   → forced to that file
                        The explicit destination form bypasses scoring and
                        --thresh entirely. The file will be created if missing.

OPTIONS
  -h, --help            Show this help and exit

  --move                Remove the moved declarations from the source file.
                        Without this, only the destination is written and the
                        source keeps its declarations (call sites / imports in
                        the source are still updated when needed).

  --dry                 Print the plan and the generated destination code to
                        stdout without writing any files. Exits after printing.

  --force               Allow a destination even when the classification score
                        is below the threshold. Only bypasses the threshold;
                        the top-scored candidate is still used as destination.

  --thresh=N            Minimum classification score required to accept a
                        destination (default: 20). Higher = stricter matching.

  --no-deps             Skip the top-level dependency closure. Moved functions
                        will not pull along other top-level declarations they
                        reference.

  --keep-outer          Do not lift closure variables at all — just report them.
                        Useful for inspecting what would need lifting before
                        committing to a strategy.

  --no-promote-closure  Disable automatic closure lifting (neither "arg" nor
                        "state" strategies are auto-applied). Equivalent to
                        --keep-outer for the auto-promotion decision.

  --lift-arg=SPEC       Force closure vars to be lifted as extra parameters.
                        SPEC forms:
                          "fn:a,b"   lift vars a,b for function fn
                          "a,b"      lift vars a,b for all moved functions
                        Repeatable. Comma-separated; use ";" or "|" inside a
                        single SPEC to list multiple vars for one fn key.

  --lift-state=SPEC     Force closure vars to be lifted to exported module state.
                        Same SPEC grammar as --lift-arg.
                        Repeatable.

  --shared-state=FILE   Put all promoted state vars into this file instead of
                        into each function's destination file. The source file
                        will import them from FILE.

  --undo-script[=FILE]  Write an executable bash script to revert the move
                        (default: .move-undo/undo-<NNN>-<fn>.sh + latest.sh).
                        Verifies post-move SHA-256 hashes unless --force.

  --no-undo             Disable generating the undo script.

  -v, --verbose         Log progress to stderr (indexing, closure analysis,
                        classification scores, per-file writes, offsets of
                        removed declarations, merged import groups). Does not
                        affect stdout (plan report / --dry output).

EXPLICIT DESTINATIONS
  Any function name in the positional list may carry a destination after a
  colon:  <fn>:<relative/path.js>
  When present:
    * classification is skipped (no scoring, no --thresh check)
    * the destination path is used verbatim (relative to the current dir)
    * missing destination files are created
    * the destination file is NOT required to exist in lib/ (any path works)

LIFTING STRATEGIES
  arg   Adds the closure var(s) as parameters to the moved function and appends
        the corresponding arguments at every call site in the source file.
        Auto-chosen when the var is not mutated and is in scope at all call
        sites.

  state Promotes the closure var declaration(s) to module scope
        (export const/let ...), removes them from the enclosing scope, and
        imports them back into the source file. Auto-chosen when the var is
        mutated, or when it is not in scope at all call sites.

EXAMPLES
  # Dry-run: see where "listWidth" would go and the generated code
  bun move-function.js repl.js listWidth --dry

  # Force "listWidth" into lib/tui/tui.js regardless of classification
  bun move-function.js repl.js listWidth:lib/tui/tui.js --move --dry
  bun move-function.js repl.js listWidth:lib/tui/tui.js --move

  # Mixed: one explicit destination, one classified
  bun move-function.js repl.js listWidth:lib/tui/tui.js prepareRestart --move

  # Move several functions at once with verbose progress
  bun move-function.js repl.js prepareRestart routingLines --move -v

  # Force a closure var to become an argument / exported state
  bun move-function.js repl.js text --lift-state='text:ids' --move
  bun move-function.js repl.js helper --lift-arg='opts,ctx' --move

  # Put all promoted state into one shared file
  bun move-function.js repl.js foo --shared-state=lib/state.js --move

  # Accept a low-confidence destination
  bun move-function.js repl.js weirdFn --force --move

NOTES
  * Destination is chosen by classification against the lib/ index: exact export
    match (+100), dir/file/export token matches, and import-path hints. If no
    candidate clears --thresh, the script aborts with suggestions; use --force
    to override.
  * An explicit <fn>:<dest> destination overrides classification completely.
  * Leading comments attached to a moved declaration are migrated with it. If
    the declaration has its own comment, no "// Moved from ..." header is added.
  * Existing destination files have their imports merged at the top.
  * Use --verbose to see per-var closure decisions and candidate scores.
`;
  console.log(text);
}

if(showHelp) {
  printHelp();
  process.exit(0);
}

const sourceFile = positional[0];
const fnSpecsRaw = positional.slice(1);

if(!sourceFile || fnSpecsRaw.length === 0) {
  console.error("Error: missing <source.js> and/or function name(s).\n");
  console.error("Run with --help for full usage, or:\n");
  console.error("  bun move-function.js <source.js> <fn1[:dest]> [fn2[:dest] ...] [options]\n");
  console.error("Options: --move --dry --force --thresh=N --no-deps --keep-outer --no-promote-closure --lift-arg=SPEC --lift-state=SPEC --shared-state=FILE --verbose --help");
  process.exit(1);
}

// Parse each positional fn spec as "name" or "name:dest/path.js"
function parseFnSpec(raw) {
  // Only treat the first colon as the separator if what follows looks like a path
  // (contains '/' or ends with '.js'). This avoids breaking on exotic names.
  const idx = raw.indexOf(":");
  if(idx > 0) {
    const name = raw.slice(0, idx).trim();
    const dest = raw.slice(idx + 1).trim();
    if(name && dest && (dest.includes("/") || dest.endsWith(".js"))) {
      return { name, dest };
    }
  }
  return { name: raw.trim(), dest: null };
}

const fnSpecs = fnSpecsRaw.map(parseFnSpec);
const funcNames = fnSpecs.map(s => s.name);

vlog(
  "CLI:",
  JSON.stringify({
    sourceFile,
    fnSpecs,
    doMove,
    dryRun,
    force,
    noDeps,
    keepOuter,
    promoteClosure,
    sharedStateFile,
    threshold,
    verbose,
    undoScriptPath,
    noUndo,
  }),
);

const isCtxFn = fnName => ctxFns.has(fnName) || ctxFns.has("*");

function getForcedStrategy(fnName, varName) {
  if(isCtxFn(fnName)) return "arg";
  if(forcedArgVars.get(fnName)?.has(varName) || forcedArgVars.get("*")?.has(varName)) return "arg";
  if(forcedStateVars.get(fnName)?.has(varName) || forcedStateVars.get("*")?.has(varName)) return "state";
  return null;
}



const LIB_ROOT = "lib";
vlogEnter(`Indexing ${LIB_ROOT}/ ...`);
const libFiles = walkJs(LIB_ROOT);
vlog(`found ${libFiles.length} js file(s) under ${LIB_ROOT}/`);
const libIndex = libFiles.map(file => {
  const rel = file.replace(/^lib\//, "").replace(/\.js$/, "");
  const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
  const base = rel.split("/").pop();
  const { names, imports } = extractExportsAndImports(file);
  return {
    file,
    rel,
    dir,
    base,
    names,
    imports,
    dirTokens: new Set(tokenize(dir.split("/").join(" "))),
    fileTokens: new Set(tokenize(base)),
    exportTokens: new Set(names.flatMap(tokenize)),
  };
});
vlogExit(`lib index ready: ${libIndex.length} entry(ies)`);

// ---------------------------------------------------------------------------
// Parse source
// ---------------------------------------------------------------------------
vlogEnter(`Parsing source ${sourceFile} ...`);
const source = fs.readFileSync(sourceFile, "utf8");
const ast = parse(source, {
  sourceType: "module",
  module: true,
  next: true,
  ranges: true,
  loc: true,
});
vlog(`parsed ${ast.body.length} top-level statement(s), ${source.length} chars`);
vlogExit();

// ---------------------------------------------------------------------------
// Leading comment extraction for declarations
// ---------------------------------------------------------------------------
/**
 * Find the start offset (and text) of any leading comment attached to `nodeStart`.
 * Handles JSDoc / multi-line `/* ... * /` comments and contiguous `// ...` lines
 * immediately above the declaration (with at most 0 blank lines between).
 */
// ---------------------------------------------------------------------------
// Index all declarations + call sites + file writes
// ---------------------------------------------------------------------------
vlogEnter("Indexing declarations, call sites, and writes ...");
const allDecls = new Map();
/* top-level const/let/var X = <not a function>: movable on its own as a state step */
const stateDecls = new Map();
for(const stmt of ast.body) {
  const decl = stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt;
  if(decl?.type !== "VariableDeclaration" || decl.declarations.length !== 1) continue;
  const d = decl.declarations[0];
  if(d.id?.type !== "Identifier") continue;
  if(d.init && ["FunctionExpression", "ArrowFunctionExpression", "ClassExpression"].includes(d.init.type)) continue;
  stateDecls.set(d.id.name, { node: stmt, wrapNode: stmt, kind: "state", init: d.init, parentFn: null, ancestorFns: [], depth: 0 });
}

function registerDeclaration(node, wrapNode, kind, parentFn, ancestorFns) {
  if(!node || typeof node !== "object") return;
  if((node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") && node.id?.name) {
    allDecls.set(node.id.name, { node, wrapNode, kind: node.type === "ClassDeclaration" ? "class" : "fn", parentFn, ancestorFns, depth: ancestorFns.length });
  } else if(node.type === "VariableDeclaration") {
    for(const d of node.declarations) {
      if(!d.id || d.id.type !== "Identifier" || !d.init) continue;
      if(d.init.type === "FunctionExpression" || d.init.type === "ArrowFunctionExpression") {
        allDecls.set(d.id.name, { node: d.init, wrapNode: node, kind: "fn", parentFn, ancestorFns, depth: ancestorFns.length });
      } else if(d.init.type === "ClassExpression") {
        allDecls.set(d.id.name, { node: d.init, wrapNode: node, kind: "class", parentFn, ancestorFns, depth: ancestorFns.length });
      }
    }
  }
}

function walkBodyForDecls(body, parentFn, ancestorFns) {
  if(!Array.isArray(body)) return;
  for(const stmt of body) {
    let inner = stmt,
      wrapNode = stmt;
    if(stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration") inner = stmt.declaration;

    if(inner) registerDeclaration(inner, wrapNode, null, parentFn, ancestorFns);

    if(inner?.type === "FunctionDeclaration" && inner.body) {
      walkBodyForDecls(inner.body.body, inner, [...ancestorFns, inner]);
    } else if(inner?.type === "VariableDeclaration") {
      for(const d of inner.declarations) {
        const init = d.init;
        if(!init) continue;
        if((init.type === "FunctionExpression" || init.type === "ArrowFunctionExpression") && init.body) {
          walkBodyForDecls(init.body.body, init, [...ancestorFns, init]);
        } else if(init.type === "ClassExpression" && init.body) {
          for(const el of init.body.body || []) if(el.type === "MethodDefinition" && el.value?.body) walkBodyForDecls(el.value.body.body, el.value, [...ancestorFns, el.value]);
        }
      }
    } else if(inner?.type === "ClassDeclaration" && inner.body) {
      for(const el of inner.body.body || []) if(el.type === "MethodDefinition" && el.value?.body) walkBodyForDecls(el.value.body.body, el.value, [...ancestorFns, el.value]);
    } else if(inner?.type === "ExpressionStatement") {
      const expr = inner.expression;
      if(expr?.type === "AssignmentExpression") {
        const right = expr.right;
        if((right?.type === "FunctionExpression" || right?.type === "ArrowFunctionExpression") && right.body) {
          walkBodyForDecls(right.body.body, right, [...ancestorFns, right]);
        } else if(right?.type === "ClassExpression" && right.body) {
          for(const el of right.body.body || []) if(el.type === "MethodDefinition" && el.value?.body) walkBodyForDecls(el.value.body.body, el.value, [...ancestorFns, el.value]);
        }
      }
    }
  }
}

walkBodyForDecls(ast.body, null, []);
vlog(`registered ${allDecls.size} declaration(s): ${[...allDecls.keys()].slice(0, 20).join(", ")}${allDecls.size > 20 ? ", …" : ""}`);

const callSitesByName = new Map();
const refsByName = new Map(); /* name -> [{start,end}] reference-position idents, original source offsets */
const writeOffsetsByName = new Map(); /* name -> [offset] binding reassignments, original offsets */
const fileWrites = new Set();
const simpleAssignsByName = new Map(); /* name -> [AssignmentExpression "x = expr"] */
const complexWrites = new Map(); /* name -> offsets of x += 1, x++, [x] = ..., for(x of ...) */
const noteComplex = (name, off) => {
  if(!complexWrites.has(name)) complexWrites.set(name, []);
  complexWrites.get(name).push(off);
};
{
  const fnStack = [];
  function walkSource(node, parent, key) {
    if(!node || typeof node !== "object") return;
    if(Array.isArray(node)) {
      for(const n of node) walkSource(n, parent, key);
      return;
    }
    const isFn = node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression";
    if(isFn) fnStack.push(node);

    if(node.type === "AssignmentExpression" && node.left?.type === "Identifier") {
      if(node.operator === "=") {
        if(!simpleAssignsByName.has(node.left.name)) simpleAssignsByName.set(node.left.name, []);
        simpleAssignsByName.get(node.left.name).push(node);
      } else noteComplex(node.left.name, node.start);
    }
    if(node.type === "UpdateExpression" && node.argument?.type === "Identifier") noteComplex(node.argument.name, node.start);
    if((node.type === "ForInStatement" || node.type === "ForOfStatement") && node.left?.type === "Identifier") noteComplex(node.left.name, node.start);
    if(node.type === "Identifier" && isReferencePosition(node, parent, key)) {
      if(!refsByName.has(node.name)) refsByName.set(node.name, []);
      refsByName.get(node.name).push({ start: node.start, end: node.end });
      if(isWritePosition(node, parent, key)) {
        fileWrites.add(node.name);
        if(!writeOffsetsByName.has(node.name)) writeOffsetsByName.set(node.name, []);
        writeOffsetsByName.get(node.name).push(node.start);
      }
    }
    /* destructuring / for-target writes are patterns, not bare idents.
       Property writes (left is a MemberExpression) are NOT binding writes.
       Bare-ident targets were already recorded in the Identifier branch. */
    if((node.type === "AssignmentExpression" || node.type === "ForInStatement" || node.type === "ForOfStatement") && (node.left.type === "ObjectPattern" || node.left.type === "ArrayPattern")) {
      for(const n of collectPatternNames(node.left)) {
        noteComplex(n, node.start);
        if(!writeOffsetsByName.has(n)) writeOffsetsByName.set(n, []);
        writeOffsetsByName.get(n).push(node.start);
      }
    }

    if(node.type === "CallExpression") {
      const calleeName =
        node.callee?.type === "Identifier"
          ? node.callee.name
          : node.callee?.type === "MemberExpression" && !node.callee.computed && node.callee.property?.type === "Identifier"
            ? node.callee.property.name
            : null;
      if(calleeName) {
        if(!callSitesByName.has(calleeName)) callSitesByName.set(calleeName, []);
        callSitesByName.get(calleeName).push({
          callNode: node,
          enclosingFn: fnStack[fnStack.length - 1] ?? null,
        });
      }
    }

    for(const k of Object.keys(node)) {
      if(["start", "end", "range", "loc", "type"].includes(k)) continue;
      walkSource(node[k], node, k);
    }
    if(isFn) fnStack.pop();
  }
  walkSource(ast, null, null);
}
vlog(`collected ${callSitesByName.size} distinct callee name(s), ${fileWrites.size} written identifier(s)`);
vlogExit();

const topLevelNames = new Set();
for(const stmt of ast.body) for(const b of getTopLevelBoundNames(stmt)) topLevelNames.add(b);
vlog(`top-level bound names: ${[...topLevelNames].join(", ") || "(none)"}`);

// ---------------------------------------------------------------------------
// Closure analysis with per-var lift strategy ('arg' | 'state')
// ---------------------------------------------------------------------------
/* a local function (declaration or const/let f = fn) of an enclosing function that
   the target calls; it can be copied to the destination when it needs nothing local */
function findHelperDecl(name, funcName, ancestorFns, targetNode) {
  const forced = !!(forcedHelperVars.get(funcName)?.has(name) || forcedHelperVars.get("*")?.has(name));
  for(let i = ancestorFns.length - 1; i >= 0; i--) {
    const anc = ancestorFns[i];
    for(const stmt of anc.body?.body || []) {
      if(stmt.start <= targetNode.start && stmt.end >= targetNode.end) continue;
      let fnNode = null;
      if(stmt.type === "FunctionDeclaration" && stmt.id?.name === name) fnNode = stmt;
      else if(stmt.type === "VariableDeclaration" && stmt.declarations.length === 1) {
        const d = stmt.declarations[0];
        if(d.id?.type === "Identifier" && d.id.name === name && (d.init?.type === "ArrowFunctionExpression" || d.init?.type === "FunctionExpression")) fnNode = d.init;
      }
      if(!fnNode) continue;
      if(fileWrites.has(name) && !forced) return null; /* reassigned: not a plain helper */
      /* the helper may only use its own locals, globals and top-level names */
      const locals = collectLocals(fnNode);
      const { refs } = collectIdentifierUsage(fnNode);
      const bad = [...refs].filter(r => r !== name && !locals.has(r) && !GLOBALS.has(r) && !topLevelNames.has(r) && !allDecls.has(r));
      if(bad.length) {
        console.warn(`  ! helper ${name} of ${funcName} uses ${bad.join(", ")} from its enclosing function: not copied`);
        return null;
      }
      return { ancestor: anc, stmt, fnNode, forced };
    }
  }
  return null;
}

function findClosureVars(funcName, declInfo) {
  vlogEnter(`closure analysis for ${funcName} ...`);
  const { node: targetNode, ancestorFns } = declInfo;
  const locals = collectLocals(targetNode);
  const { refs, writes } = collectIdentifierUsage(targetNode);
  const closure = new Map();
  const calls = callSitesByName.get(funcName) ?? [];
  vlog(`${locals.size} local(s), ${refs.size} referenced name(s), ${calls.length} call site(s), ${ancestorFns.length} enclosing fn(s)`);

  for(const name of refs) {
    if(locals.has(name) || GLOBALS.has(name)) continue;
    const helper = !funcNames.includes(name) && !isCtxFn(funcName) ? findHelperDecl(name, funcName, ancestorFns, targetNode) : null;
    if(helper) {
      closure.set(name, { ancestor: helper.ancestor, declNode: helper.stmt, fnNode: helper.fnNode, kind: "helper", mutatedInFn: false, mutatedInFile: fileWrites.has(name), strategy: "helper", forced: helper.forced });
      vlog(`  closure var ${name}: function-scoped helper → copied along${helper.forced ? " (forced)" : ""}`);
      continue;
    }
    /* --lift-ctx: a function declared in `main` that does not move is a closure variable like any other */
    const nestedStays = isCtxFn(funcName) && allDecls.get(name)?.depth > 0 && !funcNames.includes(name);
    if((allDecls.has(name) && !nestedStays) || topLevelNames.has(name)) continue;

    for(let i = ancestorFns.length - 1; i >= 0; i--) {
      const anc = ancestorFns[i];
      const paramNames = new Set();
      for(const p of anc.params || []) collectPatternNames(p, paramNames);
      if(paramNames.has(name)) {
        const forced = getForcedStrategy(funcName, name);
        const strategy = forced ?? "arg";
        closure.set(name, {
          ancestor: anc,
          declNode: null,
          kind: "param",
          mutatedInFn: writes.has(name),
          mutatedInFile: fileWrites.has(name),
          strategy,
          forced: !!forced,
        });
        vlog(`  closure var ${name}: param of enclosing fn → strategy=${strategy}${forced ? " (forced)" : ""}`);
        break;
      }

      const bodyStmts = anc.body?.body || [];
      let foundDecl = null;
      for(const stmt of bodyStmts) {
        if(stmt === targetNode || (stmt.start <= targetNode.start && stmt.end >= targetNode.end)) continue;
        const bound = getTopLevelBoundNames(stmt);
        if(bound.has(name)) {
          foundDecl = stmt;
          break;
        }
      }
      if(foundDecl) {
        const mutatedInFn = writes.has(name);
        const mutatedInFile = fileWrites.has(name);
        const inScopeAtCalls =
          calls.length > 0 &&
          calls.every(cs => {
            if(!cs.enclosingFn) return false;
            let cur = cs.enclosingFn;
            while(cur) {
              if(cur === anc) return true;
              const pIdx = ancestorFns.indexOf(cur);
              cur = pIdx > 0 ? ancestorFns[pIdx - 1] : null;
            }
            return false;
          });

        const forced = getForcedStrategy(funcName, name);
        let strategy = forced;
        if(!strategy) {
          if(!mutatedInFn && !mutatedInFile && inScopeAtCalls) strategy = "arg";
          else strategy = "state";
        }

        closure.set(name, {
          ancestor: anc,
          declNode: foundDecl,
          kind: foundDecl.type === "VariableDeclaration" ? "var" : "decl",
          mutatedInFn,
          mutatedInFile,
          inScopeAtCalls,
          strategy,
          forced: !!forced,
        });
        vlog(
          `  closure var ${name}: ${foundDecl.type} in enclosing fn → strategy=${strategy}${forced ? " (forced)" : ""} (mutFn=${mutatedInFn}, mutFile=${mutatedInFile}, inScopeAtCalls=${inScopeAtCalls})`,
        );
        break;
      }
    }
  }
  vlog(
    `closure for ${funcName}: ${closure.size} var(s) → arg=[${[...closure]
      .filter(([, c]) => c.strategy === "arg")
      .map(([k]) => k)
      .join(", ")}] state=[${[...closure]
      .filter(([, c]) => c.strategy === "state")
      .map(([k]) => k)
      .join(", ")}]`,
  );
  vlogExit();
  return closure;
}

// ---------------------------------------------------------------------------
// Dependency resolution (top-level)
// ---------------------------------------------------------------------------
function resolveDependencies(declInfo, { importsOnly = false } = {}) {
  const { node: targetNode } = declInfo;
  const locals = collectLocals(targetNode);
  const { refs } = collectIdentifierUsage(targetNode);
  const freeVars = new Set();
  for(const r of refs) if(!locals.has(r) && !GLOBALS.has(r)) freeVars.add(r);
  vlog(`  deps: ${freeVars.size} free var(s) initially: ${[...freeVars].join(", ") || "(none)"}`);

  const collectedDecls = [],
    collectedImports = [],
    collectedNames = new Set();
  let changed = true;
  while(changed) {
    changed = false;
    for(const stmt of ast.body) {
      if(stmt === targetNode) continue;
      const bound = getTopLevelBoundNames(stmt);
      if(bound.size === 0) continue;
      if(importsOnly && stmt.type !== "ImportDeclaration") continue; /* --lift-ctx: the rest of the file comes in ctx */
      let hit = false;
      for(const b of bound)
        if(freeVars.has(b) && !collectedNames.has(b)) {
          hit = true;
          break;
        }
      if(!hit) continue;

      if(stmt.type === "ImportDeclaration") {
        if(!collectedImports.includes(stmt)) collectedImports.push(stmt);
      } else {
        if(!collectedDecls.includes(stmt)) collectedDecls.push(stmt);
      }
      for(const b of bound) collectedNames.add(b);

      const nodeLocals = new Set(bound);
      walkAst(stmt, v => {
        if(!v || typeof v !== "object") return;
        if(v.type === "VariableDeclarator") collectPatternNames(v.id, nodeLocals);
        if((v.type === "FunctionDeclaration" || v.type === "FunctionExpression" || v.type === "ArrowFunctionExpression") && v.params) {
          for(const p of v.params) collectPatternNames(p, nodeLocals);
        }
      });

      const { refs: nodeRefs } = collectIdentifierUsage(stmt);
      for(const r of nodeRefs) {
        if(!nodeLocals.has(r) && !GLOBALS.has(r) && !collectedNames.has(r)) {
          if(!freeVars.has(r)) {
            freeVars.add(r);
            changed = true;
          }
        }
      }
    }
  }

  const unresolved = [...freeVars].filter(n => !collectedNames.has(n) && !GLOBALS.has(n));
  vlog(`  deps resolved: ${collectedImports.length} import(s), ${collectedDecls.length} decl(s), ${unresolved.length} unresolved`);
  return { imports: collectedImports, decls: collectedDecls, names: collectedNames, unresolved };
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------
function classifyFunction(funcName, targetNode, deps) {
  vlogEnter(`classify ${funcName} ...`);
  const fnTokens = new Set(tokenize(funcName));
  walkAst(targetNode, n => {
    if(!n || typeof n !== "object") return;
    if(n.type === "Identifier" && n.name) for(const t of tokenize(n.name)) fnTokens.add(t);
    if(n.type === "Literal" && typeof n.value === "string") for(const t of tokenize(n.value)) fnTokens.add(t);
  });
  vlog(`  fnTokens: ${[...fnTokens].join(", ") || "(none)"}`);

  const fnImports = new Set();
  for(const stmt of ast.body) {
    if(stmt.type === "ImportDeclaration" && stmt.source?.value) {
      for(const s of stmt.specifiers) {
        if(s.local?.name && (deps.names.has(s.local.name) || fnTokens.has(s.local.name))) {
          fnImports.add(stmt.source.value);
        }
      }
    }
  }
  for(const imp of deps.imports) if(imp.source?.value) fnImports.add(imp.source.value);
  if(fnImports.size) vlog(`  fnImports: ${[...fnImports].join(", ")}`);

  const scored = libIndex.map(entry => {
    let score = 0;
    const reasons = [];
    if(entry.names.includes(funcName)) {
      score += 100;
      reasons.push("exact export match");
    }
    for(const imp of fnImports) {
      const cleaned = imp.replace(/^\.\.?\//, "");
      if(cleaned.includes(entry.dir) || cleaned.includes(entry.base)) {
        score += 12;
        reasons.push(`import ${imp}`);
      }
    }
    const dirHits = [...fnTokens].filter(t => entry.dirTokens.has(t));
    if(dirHits.length) {
      score += dirHits.length * 4;
      reasons.push(`dir:${dirHits.join(",")}`);
    }
    const fileHits = [...fnTokens].filter(t => entry.fileTokens.has(t));
    if(fileHits.length) {
      score += fileHits.length * 5;
      reasons.push(`file:${fileHits.join(",")}`);
    }
    const expHits = [...fnTokens].filter(t => entry.exportTokens.has(t));
    if(expHits.length) {
      score += expHits.length * 2;
      reasons.push(`exports:${expHits.join(",")}`);
    }
    return { ...entry, score, reasons };
  });

  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, 3);
  for(const t of top) {
    if(t.score > 0) vlog(`    candidate ${String(t.score).padStart(4)}  ${t.file}  [${t.reasons.slice(0, 4).join("; ")}]`);
  }
  if(top.length === 0 || top[0].score === 0) vlog("    no candidate scored above 0");
  vlogExit();
  return scored;
}

// ---------------------------------------------------------------------------
// Function & call-site text helpers for lifting to argument
// ---------------------------------------------------------------------------
function collectPatternNamesFromParams(params) {
  const names = new Set();
  for(const p of params) collectPatternNames(p, names);
  return names;
}

function appendParamsToFnText(fnCode, fnNode, extraParams) {
  const existingParams = collectPatternNamesFromParams(fnNode.params || []);
  const toAdd = extraParams.filter(p => !existingParams.has(p));
  if(toAdd.length === 0) return fnCode;

  if(fnNode.type === "ArrowFunctionExpression") {
    const params = fnNode.params || [];
    if(params.length === 1 && params[0].type === "Identifier" && source[params[0].start - 1] !== "(") {
      const p0Start = params[0].start - fnNode.start;
      const p0End = params[0].end - fnNode.start;
      const origParam = fnCode.slice(p0Start, p0End);
      return fnCode.slice(0, p0Start) + `(${origParam}, ${toAdd.join(", ")})` + fnCode.slice(p0End);
    }
  }

  const relStart = fnNode.start;
  let closeParenIdx = -1;
  if(fnNode.params && fnNode.params.length > 0) {
    const lastParam = fnNode.params[fnNode.params.length - 1];
    closeParenIdx = source.indexOf(")", lastParam.end) - relStart;
  } else {
    closeParenIdx = source.indexOf(")", fnNode.start) - relStart;
  }
  if(closeParenIdx < 0) return fnCode;

  const hasExisting = (fnNode.params?.length ?? 0) > 0;
  const insertion = (hasExisting ? ", " : "") + toAdd.join(", ");
  return fnCode.slice(0, closeParenIdx) + insertion + fnCode.slice(closeParenIdx);
}

/**
 * The text of a function that moves out of another one, at top-level indentation: the nesting indent goes, and a
 * body that sits deeper than one level under its header is brought to 2 spaces. Lines inside a multi-line template
 * literal are never touched (their text is the program's).
 */
function dedentMoved(code, node) {
  const lineStart = source.lastIndexOf("\n", node.start - 1) + 1;
  const nest = source.slice(lineStart, node.start);
  const lines = code.split("\n");
  const keep = new Set();

  walkAst(node, n => {
    if(n.type !== "TemplateLiteral") return;
    const first = source.slice(node.start, n.start).split("\n").length - 1;
    const last = source.slice(node.start, n.end).split("\n").length - 1;
    for(let i = first + 1; i <= last; i++) keep.add(i);
  });

  const strip = (l, n) => {
    const lead = l.match(/^ */)[0].length;
    return l.slice(Math.min(n, lead));
  };

  let out = lines.map((l, i) => (i > 0 && !keep.has(i) && nest.trim() === "" ? strip(l, nest.length) : l));
  const body = out.map((l, i) => i).filter(i => i > 0 && i < out.length - 1 && !keep.has(i) && out[i].trim() !== "");
  const min = body.length ? Math.min(...body.map(i => out[i].match(/^ */)[0].length)) : 2;

  if(min > 2) out = out.map((l, i) => (i > 0 && i < out.length - 1 && !keep.has(i) ? strip(l, min - 2) : l));
  if(out.length > 1 && /^\s+}$/.test(out[out.length - 1])) out[out.length - 1] = "}";

  return out.join("\n");
}

/* the text of `fnNode` (a slice starting at fnNode.start) with every reference to `names` written as runtime.name */
function rewriteToRuntime(fnSlice, fnNode, names) {
  const local = collectLocals(fnNode);
  const cuts = [];
  const seen = new Set();

  walkAst(fnNode, (n, parent, key) => {
    if(n.type !== "Identifier" || !names.includes(n.name) || local.has(n.name) || !isReferencePosition(n, parent, key) || seen.has(n.start)) return;
    seen.add(n.start);
    const text = parent?.type === "Property" && parent.shorthand ? `${n.name}: runtime.${n.name}` : `runtime.${n.name}`;
    cuts.push({ start: n.start - fnNode.start, end: n.end - fnNode.start, text });
  });

  return applyEdits(fnSlice, cuts);
}

function buildMovedFunctionSnippet(plan) {
  if(plan.decl.kind === "state") return "";
  const argVars = plan.argVars;
  const fnNode = plan.decl.node;
  const wrapNode = plan.decl.wrapNode;

  let wrapCode = source.slice(wrapNode.start, wrapNode.end);
  if(argVars.length > 0) {
    let fnSlice = source.slice(fnNode.start, fnNode.end);
    let added = argVars;

    if(isCtxFn(plan.funcName)) {
      if(fnNode.body?.type !== "BlockStatement") throw new Error(`--lift-ctx: ${plan.funcName} has an expression body`);
      if(collectPatternNamesFromParams(fnNode.params || []).has("ctx")) throw new Error(`--lift-ctx: ${plan.funcName} already has a parameter ctx`);
      added = ctxRuntime ? [] : ["ctx"];
    }

    /* --ctx-runtime: a variable the function assigns is `runtime.name` everywhere in it (a copy taken at the start would go stale) */
    if(ctxRuntime && plan.runtimeWrites.length) fnSlice = rewriteToRuntime(fnSlice, fnNode, plan.runtimeWrites);

    const updatedFnSlice = added.length ? appendParamsToFnText(fnSlice, fnNode, added) : fnSlice;
    const fnOffsetStart = fnNode.start - wrapNode.start;
    const fnOffsetEnd = fnNode.end - wrapNode.start;
    wrapCode = wrapCode.slice(0, fnOffsetStart) + updatedFnSlice + wrapCode.slice(fnOffsetEnd);
  }
  /* moved out of a function: the text loses the indentation it had inside it */
  if(plan.decl.ancestorFns.length > 0) wrapCode = dedentMoved(wrapCode, wrapNode);
  /* the body starts with the destructuring of what it used to see through the closure */
  if(argVars.length > 0 && isCtxFn(plan.funcName)) {
    const m = /\)\s*\{\n/.exec(wrapCode);
    const names = [...argVars].filter(n => !(ctxRuntime && plan.runtimeWrites.includes(n))).sort();
    if(m && names.length) wrapCode = `${wrapCode.slice(0, m.index + m[0].length)}  const { ${names.join(", ")} } = ${ctxRuntime ? "runtime" : "ctx"};\n${wrapCode.slice(m.index + m[0].length)}`;
  }
  wrapCode = makeExportedDeclaration(wrapCode);
  if(plan.comment.hasComment) {
    return `${plan.comment.text}\n${wrapCode}`;
  }
  return wrapCode;
}

function getCallSiteArgEdits(funcName, argVars) {
  if(argVars.length === 0) return [];
  if(ctxRuntime && isCtxFn(funcName)) return [];
  if(isCtxFn(funcName)) argVars = [`${ctxFactory}()`];
  const calls = callSitesByName.get(funcName) ?? [];
  const edits = [];
  vlog(`  call-site edits for ${funcName}: ${calls.length} call(s), appending [${argVars.join(", ")}]`);

  for(const { callNode } of calls) {
    const args = callNode.arguments ?? [];
    if(args.length > 0) {
      const lastArg = args[args.length - 1];
      edits.push({
        start: lastArg.end,
        end: lastArg.end,
        text: `, ${argVars.join(", ")}`,
      });
    } else {
      const closeIdx = source.lastIndexOf(")", callNode.end - 1);
      if(closeIdx >= callNode.start) {
        edits.push({
          start: closeIdx,
          end: closeIdx,
          text: argVars.join(", "),
        });
      }
    }
  }
  return edits;
}

function applyEdits(text, edits) {
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let out = text;
  for(const e of sorted) {
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  return out;
}

function rewriteImportNodeForDest(stmt, fromFile, toFile) {
  const spec = stmt.source?.value;
  if(!spec || !spec.startsWith(".")) return stmt;

  const absTarget = path.resolve(path.dirname(fromFile), spec);
  const nextSpec = toRelativeImport(toFile, absTarget);
  if(nextSpec === spec) return stmt;

  const rawStmt = source.slice(stmt.start, stmt.end);
  const replaced = rawStmt.replace(new RegExp(`(["'])${spec.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\1`), `$1${nextSpec}$1`);

  try {
    const reparsed = parse(replaced, {
      sourceType: "module",
      module: true,
      next: true,
      ranges: true,
    });
    const decl = reparsed.body?.[0];
    if(decl?.type === "ImportDeclaration") return decl;
  } catch {}

  return stmt;
}

// ---------------------------------------------------------------------------
// Top-of-file import parsing & merging
// ---------------------------------------------------------------------------
function formatImportStatement(entry) {
  const parts = [];
  if(entry.defaultName) parts.push(entry.defaultName);
  if(entry.namespaceName) parts.push(`* as ${entry.namespaceName}`);
  if(entry.named.size > 0) {
    const specs = [...entry.named.entries()].map(([imported, local]) => (imported === local ? imported : `${imported} as ${local}`));
    parts.push(`{ ${specs.join(", ")} }`);
  }
  if(parts.length === 0) {
    return `import '${entry.source}';`;
  }
  return `import ${parts.join(", ")} from '${entry.source}';`;
}

/**
 * Parse an ImportDeclaration AST node into a normalized descriptor:
 * { source, defaultName, namespaceName, named: Map<importedName, localName> }
 */
function parseImportDeclNode(stmt) {
  const entry = {
    source: stmt.source.value,
    defaultName: null,
    namespaceName: null,
    named: new Map(),
  };
  for(const spec of stmt.specifiers || []) {
    if(spec.type === "ImportDefaultSpecifier") {
      entry.defaultName = spec.local.name;
    } else if(spec.type === "ImportNamespaceSpecifier") {
      entry.namespaceName = spec.local.name;
    } else if(spec.type === "ImportSpecifier") {
      const imported = spec.imported?.name ?? spec.imported?.value ?? spec.local.name;
      entry.named.set(imported, spec.local.name);
    }
  }
  return entry;
}

/**
 * Drops the names a move brought in (a whole import statement comes along) that nothing in the destination uses.
 * Names the file imported before stay as they were.
 */
function pruneAddedImports(text, importNodes) {
  const added = new Set();
  for(const n of importNodes) for(const sp of n.specifiers ?? []) added.add(sp.local.name);
  if(added.size === 0) return text;

  let ast;
  try {
    ast = parse(text, { sourceType: "module", module: true, next: true, ranges: true });
  } catch {
    return text;
  }

  const used = new Set();
  for(const st of ast.body) if(st.type !== "ImportDeclaration") for(const n of collectIdentifierUsage(st).refs) used.add(n);

  const cuts = [];
  for(const st of ast.body) {
    if(st.type !== "ImportDeclaration" || !st.specifiers?.length) continue;
    const keep = st.specifiers.filter(sp => !added.has(sp.local.name) || used.has(sp.local.name));
    if(keep.length === st.specifiers.length) continue;
    if(keep.length === 0) {
      let end = st.end;
      while(text[end] === "\n") end++;
      cuts.push({ start: st.start, end, text: "" });
      continue;
    }
    const entry = parseImportDeclNode({ ...st, specifiers: keep });
    cuts.push({ start: st.start, end: st.end, text: formatImportStatement(entry) });
  }

  return cuts.length ? applyEdits(text, cuts) : text;
}

/**
 * Merge `newImportNodes` (AST ImportDeclaration nodes) and `extraNamedImports`
 * (Array<{ source, names: string[] }>) with any existing ImportDeclarations
 * in `fileText`, placing all imports cleanly at the top of the file.
 *
 * If `destFile` is provided, any incoming import that resolves to `destFile`
 * itself is dropped (prevents self-imports when moving functions).
 */
function mergeImportsAtTop(fileText, newImportNodes = [], extraNamedImports = [], destFile = null) {
  if(newImportNodes.length === 0 && extraNamedImports.length === 0) {
    return fileText;
  }

  const destResolved = destFile ? path.resolve(destFile) : null;

  let shebang = "";
  let bodyText = fileText;
  if(bodyText.startsWith("#!")) {
    const nl = bodyText.indexOf("\n");
    if(nl >= 0) {
      shebang = bodyText.slice(0, nl + 1);
      bodyText = bodyText.slice(nl + 1);
    } else {
      shebang = bodyText + "\n";
      bodyText = "";
    }
  }

  let parsedBody = null;
  try {
    parsedBody = parse(bodyText, { sourceType: "module", module: true, next: true, ranges: true });
  } catch {}

  const existingImportStmts = [];
  if(parsedBody) {
    for(const stmt of parsedBody.body) {
      if(stmt.type === "ImportDeclaration") {
        existingImportStmts.push(stmt);
      }
    }
  }

  const orderedSources = [];
  const bySource = new Map();

  const ensureSource = src => {
    if(!bySource.has(src)) {
      orderedSources.push(src);
      bySource.set(src, { source: src, defaultName: null, namespaceName: null, named: new Map() });
    }
    return bySource.get(src);
  };

  const mergeEntry = incoming => {
    const target = ensureSource(incoming.source);
    if(incoming.defaultName && !target.defaultName) {
      target.defaultName = incoming.defaultName;
    }
    if(incoming.namespaceName && !target.namespaceName) {
      target.namespaceName = incoming.namespaceName;
    }
    for(const [impName, locName] of incoming.named) {
      if(!target.named.has(impName)) {
        target.named.set(impName, locName);
      }
    }
  };

  for(const stmt of existingImportStmts) {
    mergeEntry(parseImportDeclNode(stmt));
  }
  for(const stmt of newImportNodes) {
    if(destResolved && stmt.source?.value) {
      const resolved = resolveImportPath(destFile, stmt.source.value);
      if(resolved && path.resolve(resolved) === destResolved) continue;
    }
    mergeEntry(parseImportDeclNode(stmt));
  }
  for(const extra of extraNamedImports) {
    if(destResolved && extra.source) {
      const resolved = resolveImportPath(destFile, extra.source);
      if(resolved && path.resolve(resolved) === destResolved) continue;
    }
    const target = ensureSource(extra.source);
    for(const sym of extra.names) {
      if(!target.named.has(sym)) target.named.set(sym, sym);
    }
  }
  // Remove old ImportDeclarations wherever they appeared in bodyText
  let strippedBody = bodyText;
  if(existingImportStmts.length > 0) {
    const delEdits = existingImportStmts.map(stmt => {
      let end = stmt.end;
      while(end < bodyText.length && (bodyText[end] === "\n" || bodyText[end] === "\r")) end++;
      return { start: stmt.start, end, text: "" };
    });
    strippedBody = applyEdits(bodyText, delEdits);
  }

  strippedBody = strippedBody.replace(/^\s*\n+/, "");

  // --- split off a leading comment prologue so imports go AFTER it ---
  let prologue = "";
  const prologueMatch = strippedBody.match(/^(?:\s*\/\*[\s\S]*?\*\/\s*|\s*(?:\/\/[^\n]*\n)+)/);
  if(prologueMatch) {
    prologue = prologueMatch[0];
    strippedBody = strippedBody.slice(prologue.length);
    // Trim the blank lines that separated prologue from the body
    strippedBody = strippedBody.replace(/^\s*\n+/, "");
  }

  const mergedBlock = orderedSources.map(src => formatImportStatement(bySource.get(src))).join("\n");

  if(!mergedBlock) {
    const body = strippedBody ? `${prologue}${strippedBody}` : prologue;
    return `${shebang}${body}`;
  }

  if(!strippedBody) {
    return `${shebang}${prologue ? prologue.trimEnd() + "\n\n" : ""}${mergedBlock}\n`;
  }

  const prologuePart = prologue ? prologue.trimEnd() + "\n\n" : "";
  return `${shebang}${prologuePart}${mergedBlock}\n\n${strippedBody}`;
}

// ---------------------------------------------------------------------------
// Plan extraction
// ---------------------------------------------------------------------------
vlogEnter("Building plan ...");
const plans = [];
const blocked = [];

// Build a name -> explicit dest lookup from parsed fn specs
const explicitDests = new Map();
for(const spec of fnSpecs) {
  if(spec.dest) explicitDests.set(spec.name, spec.dest);
}

for(const funcName of funcNames) {
  vlog(`plan: ${funcName}`);
  const decl = allDecls.get(funcName) ?? stateDecls.get(funcName);
  if(!decl) {
    vlog(`  not found in source`);
    blocked.push({ funcName, reason: `function/class "${funcName}" not found` });
    continue;
  }
  vlog(`  found: kind=${decl.kind}, depth=${decl.depth}, parentFn=${decl.parentFn?.id?.name ?? "(top-level)"}`);

  let deps;
  if(decl.kind === "state") {
    /* the declaration itself moves; what its initializer needs comes along */
    const initNode = { type: "ArrowFunctionExpression", params: [], body: decl.init ?? { type: "Literal", start: decl.node.start, end: decl.node.end }, start: decl.node.start, end: decl.node.end };
    deps = noDeps ? { imports: [], decls: [], names: new Set(), unresolved: [] } : resolveDependencies({ node: initNode });
    deps.decls = [decl.node, ...deps.decls.filter(x => x !== decl.node)];
  } else {
    deps = noDeps ? { imports: [], decls: [], names: new Set(), unresolved: [] } : resolveDependencies(decl, { importsOnly: isCtxFn(funcName) });
  }
  const closure = !keepOuter && (promoteClosure || forcedArgVars.size > 0 || forcedStateVars.size > 0 || ctxFns.size > 0) && decl.ancestorFns.length > 0 ? findClosureVars(funcName, decl) : new Map();

  // Determine destination: explicit spec overrides classification
  let destination;
  let score;
  let reasons;
  const explicitDest = explicitDests.get(funcName);

  if(explicitDest) {
    destination = explicitDest;
    score = "explicit";
    reasons = [`explicit destination: ${explicitDest}`];
    vlog(`  destination=${destination} (EXPLICIT, classification skipped)`);
  } else {
    const candidates = classifyFunction(funcName, decl.node, deps);
    const best = candidates[0];

    if(!best || best.score < threshold) {
      if(!force || !best) {
        const suggestionDir = best ? `lib/${best.dir || "misc"}` : "lib/misc";
        const suggestion = `${suggestionDir}/${funcName.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase()}.js`;
        vlog(`  blocked: best score ${best?.score ?? 0} < threshold ${threshold}`);
        blocked.push({ funcName, reason: `no confident lib/ match (best score ${best?.score ?? 0} < ${threshold})`, suggestion, top: candidates.slice(0, 3) });
        continue;
      }
      vlog(`  --force applied, accepting score ${best.score}`);
    }
    destination = best.file;
    score = best.score;
    reasons = best.reasons;
    vlog(`  destination=${destination} (score ${score})`);
  }

  /* a top-level variable lifted to a parameter: it stays in the source, callers pass it */
  /* --lift-ctx: the top-level names of the source the function uses (state and functions that stay) travel in ctx */
  const ctxTop = isCtxFn(funcName) && decl.kind !== "state" ? deps.unresolved.filter(n => stateDecls.has(n)) : [];
  const ctxFnTop = isCtxFn(funcName) && decl.kind !== "state" ? deps.unresolved.filter(n => allDecls.get(n)?.depth === 0 && allDecls.get(n)?.kind === "fn" && !funcNames.includes(n)) : [];
  const topArgs = decl.kind === "state" ? [] : [...new Set([...(forcedArgVars.get(funcName) ?? []), ...(forcedArgVars.get("*") ?? []), ...ctxTop])].filter(n => stateDecls.has(n) && !closure.has(n));
  for(const n of ctxFnTop) {
    const { refs } = collectIdentifierUsage(decl.node);
    if(!refs.has(n) || closure.has(n)) continue;
    const d = allDecls.get(n);
    closure.set(n, { ancestor: null, declNode: d.wrapNode, kind: "top", mutatedInFn: false, mutatedInFile: false, strategy: "arg", forced: true });
    deps.unresolved = deps.unresolved.filter(x => x !== n);
    vlog(`  top-level function ${n}: passed in ctx to ${funcName}`);
  }
  for(const n of topArgs) {
    const { refs, writes } = collectIdentifierUsage(decl.node);
    if(!refs.has(n)) continue;
    if(writes.has(n) && !(ctxRuntime && isCtxFn(funcName))) {
      blocked.push({ funcName, reason: `${n} is written by ${funcName}: it cannot be passed as an argument` });
      continue;
    }
    closure.set(n, { ancestor: null, declNode: stateDecls.get(n).node, kind: "top", mutatedInFn: false, mutatedInFile: fileWrites.has(n), strategy: "arg", forced: true });
    deps.decls = deps.decls.filter(x => !getTopLevelBoundNames(x).has(n));
    vlog(`  top-level ${n}: lifted to an argument of ${funcName}`);
  }
  const argVars = [...closure.entries()].filter(([, c]) => c.strategy === "arg").map(([k]) => k);
  const runtimeWrites = ctxRuntime && isCtxFn(funcName) && decl.kind !== "state" ? argVars.filter(n => collectIdentifierUsage(decl.node).writes.has(n)) : [];
  const stateVars = [...closure.entries()].filter(([, c]) => c.strategy === "state").map(([k]) => k);
  const helperVars = [...closure.entries()].filter(([, c]) => c.strategy === "helper").map(([k]) => k);
  /* a copied helper brings the imports and top-level decls it needs */
  for(const hv of helperVars) {
    const hd = resolveDependencies({ node: closure.get(hv).fnNode });
    for(const imp of hd.imports) if(!deps.imports.includes(imp)) deps.imports.push(imp);
    for(const d of hd.decls) if(!deps.decls.includes(d)) deps.decls.push(d);
    deps.unresolved = deps.unresolved.filter(n => n !== hv && !hd.names.has(n));
  }
  deps.unresolved = deps.unresolved.filter(n => !helperVars.includes(n));
  const comment = extractLeadingComment(source, decl.wrapNode.start);

  plans.push({
    funcName,
    decl,
    deps,
    closure,
    argVars,
    runtimeWrites,
    stateVars,
    helperVars,
    comment,
    destination,
    score,
    reasons,
  });
}
/* shared top-level state the moved code writes and other code writes in a way a setter cannot replace */
if(!force) {
  for(const p of [...plans]) {
    for(const d of p.deps.decls) {
      for(const b of getTopLevelBoundNames(d)) {
        if(sharedWriteMode(b, d, p.destination).mode !== "unsupported") continue;
        blocked.push({ funcName: p.funcName, reason: `shared ${b} is written with ++, +=, destructuring or in another destination; move the writers too or make it an object (--force keeps a diverging copy)` });
        plans.splice(plans.indexOf(p), 1);
        break;
      }
      if(!plans.includes(p)) break;
    }
  }
}
vlogExit(`plan ready: ${plans.length} movable, ${blocked.length} blocked`);

if(blocked.length > 0) {
  console.error("\n=== ABORTED: unresolved destination(s) ===\n");
  for(const b of blocked) {
    console.error(`  ${b.funcName}: ${b.reason}`);
    if(b.suggestion) console.error(`    Suggested new file: ${b.suggestion}`);
    if(b.top) for(const t of b.top) if (t.score > 0) console.error(`    candidate ${String(t.score).padStart(3)}  ${t.file}  [${t.reasons.slice(0, 3).join("; ")}]`);
  }
  console.error("\nRe-run with --force, supply an explicit destination (fn:path.js), or create the suggested file first.");
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Plan report
// ---------------------------------------------------------------------------
console.log(`\n=== Plan: ${sourceFile} → lib/ ===\n`);
for(const p of plans) {
  const parent = p.decl.parentFn?.id?.name ?? null;
  const scoreStr = p.score === "explicit" ? "explicit destination" : `score ${p.score}`;
  console.log(`  ${p.funcName}  (depth ${p.decl.depth}${parent ? `, inside ${parent}` : ""})`);
  console.log(`    → ${p.destination}  (${scoreStr})`);
  console.log(`    deps: ${p.deps.imports.length} imports, ${p.deps.decls.length} decls${p.comment.hasComment ? ", +leading comment" : ""}`);
  if(p.reasons.length) console.log(`    why:  ${p.reasons.slice(0, 4).join("; ")}`);
  if(p.deps.unresolved.length) console.log(`    unresolved: ${p.deps.unresolved.join(", ")}`);
  if(p.argVars.length > 0) {
    const calls = callSitesByName.get(p.funcName) ?? [];
    console.log(`    lift-arg:   ${p.argVars.join(", ")} (updates ${calls.length} call site(s) in ${sourceFile})`);
  }
  if(p.helperVars.length > 0) console.log(`    lift-helper: ${p.helperVars.join(", ")} (copied into ${p.destination}, source keeps its own)`);
  if(p.stateVars.length > 0) {
    console.log(`    lift-state: ${p.stateVars.join(", ")} (promotes to exported state${sharedStateFile ? ` in ${sharedStateFile}` : ` in ${p.destination}`})`);
  }
}

if(dryRun) {
  for(const p of plans) {
    console.log(`\n--- ${p.funcName} → ${p.destination} ---\n`);
    const parts = [];
    for(const imp of p.deps.imports) parts.push(source.slice(imp.start, imp.end));
    for(const d of p.deps.decls) parts.push(makeExportedDeclaration(source.slice(d.start, d.end)));
    for(const vName of p.stateVars) {
      const info = p.closure.get(vName);
      if(info?.declNode) parts.push(makeExportedDeclaration(source.slice(info.declNode.start, info.declNode.end)));
    }
    for(const hv of p.helperVars) parts.push(source.slice(p.closure.get(hv).declNode.start, p.closure.get(hv).declNode.end));
    parts.push(buildMovedFunctionSnippet(p));
    console.log(parts.join("\n\n") + "\n");
  }
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Emit destination files & state exports (merging imports at the top)
// ---------------------------------------------------------------------------
vlogEnter("Emitting destination files ...");
const byDest = new Map();
for(const p of plans) {
  if(!byDest.has(p.destination)) byDest.set(p.destination, []);
  byDest.get(p.destination).push(p);
}

const statePromotions = new Map(); // varName -> { destFile, declNode }
const depPromotions = new Map(); /* name -> { destFile, declNode } */
const setterPromotions = new Map(); /* name -> { destFile, setter, nodes } shared let written outside the moved code */

/* How a pulled top-level decl that other code still writes can move:
   plain (no writes outside the moved code), setter (only "x = expr" writes
   outside: they become setX(expr)), or unsupported (x++, x += 1, [x] = ...). */
function sharedWriteMode(name, declNode, dest) {
  const insideMoved = (off, only) => plans.some(q => (only === undefined || (path.resolve(q.destination) === path.resolve(dest)) === only) && off >= q.decl.wrapNode.start && off < q.decl.wrapNode.end);
  const writes = writeOffsetsByName.get(name) ?? [];
  const outside = writes.filter(off => !insideMoved(off));
  const inOther = writes.filter(off => insideMoved(off, false));
  if(!outside.length && !inOther.length) return { mode: "plain" };
  const isPlainLet = declNode.type === "VariableDeclaration" && declNode.kind !== "const" && declNode.declarations.length === 1 && declNode.declarations[0].id?.type === "Identifier";
  const complexOutside = (complexWrites.get(name) ?? []).filter(off => !insideMoved(off) || insideMoved(off, false));
  if(!isPlainLet || inOther.length || complexOutside.length) return { mode: "unsupported" };
  const nodes = (simpleAssignsByName.get(name) ?? []).filter(n => !insideMoved(n.start));
  return { mode: "setter", nodes };
}
const sharedStateChunks = [];
const undoRecords = new Map(); /* absPath -> { path, abs, existed, preBuf, postHash } */

function sha256Hex(bufOrStr) {
  return crypto.createHash("sha256").update(bufOrStr).digest("hex");
}

function shQuote(str) {
  return `'${String(str).replace(/'/g, "'\\''")}'`;
}

function recordPreWrite(targetPath) {
  const abs = path.resolve(targetPath);
  if(undoRecords.has(abs)) return;
  const existed = fs.existsSync(abs);
  const preBuf = existed ? fs.readFileSync(abs) : null;
  undoRecords.set(abs, { path: targetPath, abs, existed, preBuf, postHash: null });
}

function recordPostWrite(targetPath, content) {
  const rec = undoRecords.get(path.resolve(targetPath));
  if(rec) rec.postHash = sha256Hex(content);
}

function resolveUndoOutputPath(explicitPath, plans) {
  if(explicitPath) {
    const dir = path.dirname(explicitPath);
    if(dir && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return { undoFile: explicitPath, linkLatest: false };
  }
  const undoDir = ".move-undo";
  if(!fs.existsSync(undoDir)) fs.mkdirSync(undoDir, { recursive: true });
  let maxN = 0;
  for(const entry of fs.readdirSync(undoDir)) {
    const m = entry.match(/^undo-(\d{3,})-/);
    if(m) maxN = Math.max(maxN, parseInt(m[1], 10));
  }
  const next = String(maxN + 1).padStart(3, "0");
  const firstFn = (plans[0]?.funcName || "move").replace(/[^a-zA-Z0-9_-]/g, "_");
  return { undoFile: path.join(undoDir, `undo-${next}-${firstFn}.sh`), linkLatest: true };
}

function emitUndoScript(plans) {
  if(noUndo || undoRecords.size === 0) return;
  const { undoFile, linkLatest } = resolveUndoOutputPath(undoScriptPath, plans);
  const recs = [...undoRecords.values()];
  const lines = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    `# Generated by move-function.js at ${new Date().toISOString()}`,
    `# Source: ${sourceFile}`,
    `# Moved: ${plans.map(p => `${p.funcName}->${p.destination}`).join(", ")}`,
    "",
    "FORCE=0",
    '[[ "${1:-}" == "--force" ]] && FORCE=1',
    "",
    "file_sha256() {",
    "  if command -v sha256sum >/dev/null 2>&1; then",
    "    sha256sum \"$1\" | awk '{print $1}'",
    "  else",
    "    shasum -a 256 \"$1\" | awk '{print $1}'",
    "  fi",
    "}",
    "",
    "check_hash() {",
    '  local file="$1" expected="$2"',
    '  [[ "$FORCE" -eq 1 ]] && return 0',
    '  if [[ ! -f "$file" ]]; then',
    '    echo "Refusing to undo: $file is missing (pass --force to override)" >&2',
    "    exit 1",
    "  fi",
    '  local actual; actual="$(file_sha256 "$file")"',
    '  if [[ "$actual" != "$expected" ]]; then',
    '    echo "Refusing to undo: $file was modified after move (pass --force to override)" >&2',
    "    exit 1",
    "  fi",
    "}",
    "",
    "# Phase 1: verify all post-move files before modifying anything",
  ];
  for(const rec of recs) {
    if(rec.postHash) lines.push(`check_hash ${shQuote(rec.path)} ${shQuote(rec.postHash)}`);
  }
  lines.push("", "# Phase 2: restore originals and remove newly created files");
  let restoredCount = 0;
  let removedCount = 0;
  for(const rec of recs) {
    const qPath = shQuote(rec.path);
    if(rec.existed) {
      restoredCount++;
      const qDir = shQuote(path.dirname(rec.path));
      const b64 = rec.preBuf.toString("base64").replace(/(.{76})/g, "$1\n");
      lines.push(`mkdir -p ${qDir}`, `base64 -d <<'__UNDO_EOF__' > ${qPath}`, b64.trimEnd(), "__UNDO_EOF__", "");
    } else {
      removedCount++;
      lines.push(
        `rm -f ${qPath}`,
        `d=${shQuote(path.dirname(rec.path))}`,
        'while [[ "$d" != "." && "$d" != "/" && -d "$d" ]] && [[ -z "$(ls -A "$d")" ]]; do',
        '  rmdir "$d" 2>/dev/null || break',
        '  d="$(dirname "$d")"',
        "done",
        "",
      );
    }
  }
  lines.push(`echo "Restored ${restoredCount} file(s), removed ${removedCount} newly created file(s)."`);

  fs.writeFileSync(undoFile, lines.join("\n") + "\n", { encoding: "utf8", mode: 0o755 });
  fs.chmodSync(undoFile, 0o755);
  if(linkLatest) {
    const latestPath = path.join(path.dirname(undoFile), "latest.sh");
    try {
      if(fs.existsSync(latestPath) || fs.lstatSync(latestPath)) fs.unlinkSync(latestPath);
    } catch {}
    try {
      fs.symlinkSync(path.basename(undoFile), latestPath);
    } catch {
      fs.copyFileSync(undoFile, latestPath);
    }
  }
  console.log(`Undo script: ${undoFile}`);
}

for(const [dest, group] of byDest) {
  vlog(`destination ${dest}: ${group.length} decl(s)`);
  const existing = fs.existsSync(dest) ? fs.readFileSync(dest, "utf8") : "";
  const existingNames = new Set();
  if(existing) {
    try {
      const dAst = parse(existing, { sourceType: "module", module: true, next: true });
      for(const n of dAst.body) {
        const d = n.type === "ExportNamedDeclaration" ? n.declaration : n;
        if(!d) continue;
        if((d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") && d.id?.name) existingNames.add(d.id.name);
        if(d.type === "VariableDeclaration") for(const dec of d.declarations) if (dec.id?.type === "Identifier") existingNames.add(dec.id.name);
      }
    } catch {}
  }

  const chunks = [];
  const importNodes = [];

  const destResolved = path.resolve(dest);
  for(const p of group) {
    for(const imp of p.deps.imports) {
      if(imp.source?.value) {
        const resolved = resolveImportPath(sourceFile, imp.source.value);
        if(resolved && path.resolve(resolved) === destResolved) continue;
      }
      const rewritten = rewriteImportNodeForDest(imp, sourceFile, dest);
      if(!importNodes.includes(rewritten)) importNodes.push(rewritten);
    }
  }
  if(importNodes.length) vlog(`  ${importNodes.length} import(s) to merge at top of ${dest}`);

  for(const p of group) {
    for(const d of p.deps.decls) {
      /* planned moves into this dest are emitted as function snippets, not deps */
      if(group.some(q => q.decl.kind !== "state" && (q.decl.wrapNode === d || q.decl.node === d))) continue;
      const dComment = extractLeadingComment(source, d.start);
      const rawCode = source.slice(d.start, d.end);
      let exportCode = makeExportedDeclaration(rawCode);
      for(const b of getTopLevelBoundNames(d)) {
        const sw = sharedWriteMode(b, d, dest);
        if(sw.mode === "setter" && !setterPromotions.has(b)) {
          const setter = `set${b[0].toUpperCase()}${b.slice(1)}`;
          exportCode += `\n\nexport function ${setter}(v) {\n  ${b} = v;\n  return v;\n}`;
          setterPromotions.set(b, { destFile: dest, setter, nodes: sw.nodes });
          console.log(`  shared ${b}: written outside the moved code -> export let + ${setter}() (${sw.nodes.length} write(s) rewritten)`);
        } else if(sw.mode === "unsupported") {
          console.warn(`  ! shared ${b}: written with ++/+=/destructuring outside the moved code; stays in the source (the copy in ${dest} diverges)`);
        }
      }
      const code = dComment.hasComment ? `${dComment.text}\n${exportCode}` : exportCode;
      if(!existing.includes(rawCode) && !existing.includes(exportCode) && !chunks.includes(code)) chunks.push(code);
      for(const b of getTopLevelBoundNames(d)) {
        if(!depPromotions.has(b)) depPromotions.set(b, { destFile: dest, declNode: d });
      }
    }
  }

  let promotedHereCount = 0;
  for(const p of group) {
    for(const vName of p.stateVars) {
      const info = p.closure.get(vName);
      if(!info?.declNode) continue;
      const vComment = extractLeadingComment(source, info.declNode.start);
      const rawCode = source.slice(info.declNode.start, info.declNode.end);
      const exportDecl = makeExportedDeclaration(rawCode);
      const exportCode = vComment.hasComment ? `${vComment.text}\n${exportDecl}` : exportDecl;
      const targetStateFile = sharedStateFile || dest;

      if(sharedStateFile) {
        if(!sharedStateChunks.includes(exportCode)) sharedStateChunks.push(exportCode);
      } else if(!existing.includes(rawCode) && !chunks.includes(exportCode)) {
        chunks.push(exportCode);
      }

      statePromotions.set(vName, { destFile: targetStateFile, declNode: info.declNode });
      promotedHereCount++;
      vlog(`  promote state ${vName} → ${targetStateFile}`);
    }
  }

  for(const p of group) {
    for(const hv of p.helperVars) {
      const hinfo = p.closure.get(hv);
      const hComment = extractLeadingComment(source, hinfo.declNode.start);
      const raw = source.slice(hinfo.declNode.start, hinfo.declNode.end);
      const code = hComment.hasComment ? `${hComment.text}\n${raw}` : raw;
      if(existingNames.has(hv) || existing.includes(raw)) vlog(`  helper ${hv} already in ${dest}`);
      else if(!chunks.includes(code)) chunks.push(code);
    }
  }

  for(const p of group) {
    if(existingNames.has(p.funcName)) {
      console.warn(`  ! ${dest} already defines ${p.funcName} — skipping`);
      vlog(`  skip ${p.funcName} (already defined in ${dest})`);
      continue;
    }

    const snippet = buildMovedFunctionSnippet(p);
    if(!snippet) continue; /* a state step: its declaration went out as a dependency */

    if(p.comment.hasComment) {
      chunks.push(snippet);
    } else {
      /* no "Moved from" line: history belongs in the ChangeLog, the comment of the function is written afterwards */
      chunks.push(snippet);
    }
  }

  let updatedDest = existing;
  if(chunks.length > 0) {
    let separator;
    if(!existing) {
      separator = "";
    } else {
      separator = "\n\n";
    }
    updatedDest = existing.trimEnd() + separator + chunks.join("\n\n") + "\n";
  }

  const runtimeImport = ctxRuntime && group.some(p => isCtxFn(p.funcName) && p.argVars.length > 0) ? [{ source: (r => (r.startsWith(".") ? r : `./${r}`))(path.relative(path.dirname(dest), runtimeModule)), names: ["runtime"] }] : [];
  updatedDest = mergeImportsAtTop(updatedDest, importNodes, runtimeImport, dest);
  updatedDest = pruneAddedImports(updatedDest, importNodes);

  recordPreWrite(dest);

  // Ensure parent dir exists for explicit destinations that don't yet exist
  const destDir = path.dirname(dest);
  if(destDir && !fs.existsSync(destDir)) {
    fs.mkdirSync(destDir, { recursive: true });
    vlog(`  created directory ${destDir}`);
  }

  fs.writeFileSync(dest, updatedDest, "utf8");
  recordPostWrite(dest, updatedDest);
  console.log(`Wrote ${dest}  (+${group.length} decls, +${promotedHereCount} state vars)`);
}
vlogExit();

if(sharedStateFile && sharedStateChunks.length > 0) {
  vlog(`Writing shared state file ${sharedStateFile} (+${sharedStateChunks.length} vars)`);
  const existingState = fs.existsSync(sharedStateFile) ? fs.readFileSync(sharedStateFile, "utf8") : "";
  const hasComment = sharedStateChunks.some(c => /^(\/\/|\/\*)/.test(c.trim()));
  const stateHeader = !existingState
    ? hasComment
      ? ""
      : `// Shared state extracted from ${path.basename(sourceFile)}\n\n`
    : hasComment
      ? "\n\n"
      : `\n\n// --- Shared state from ${path.basename(sourceFile)} ---\n\n`;
  const nextStateContent = existingState.trimEnd() + stateHeader + sharedStateChunks.join("\n\n") + "\n";
  recordPreWrite(sharedStateFile);
  const stateDir = path.dirname(sharedStateFile);
  if(stateDir && !fs.existsSync(stateDir)) fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(sharedStateFile, nextStateContent, "utf8");
  recordPostWrite(sharedStateFile, nextStateContent);
  console.log(`Wrote ${sharedStateFile}  (+${sharedStateChunks.length} exported state vars)`);
}

// ---------------------------------------------------------------------------
// Update source file via offset edits (call sites + removals + merged top imports)
// ---------------------------------------------------------------------------
vlogEnter("Updating source file ...");
const edits = [];
const seenNodes = new Set();
const movedFuncsInSource = [];

/* --ctx-runtime: `expose({ name: [() => name, v => (name = v)], ... })` of each enclosing function lists every variable the commands read */
if(ctxRuntime) {
  const byFn = new Map();
  for(const p of plans) {
    if(!isCtxFn(p.funcName) || p.argVars.length === 0 || !p.decl.ancestorFns.length) continue;
    const owner = p.decl.ancestorFns[p.decl.ancestorFns.length - 1];
    const e = byFn.get(owner) ?? { names: new Map(), first: p.decl.wrapNode || p.decl.node };
    for(const n of p.argVars) e.names.set(n, e.names.get(n) || p.runtimeWrites.includes(n));
    if((p.decl.wrapNode || p.decl.node).start < e.first.start) e.first = p.decl.wrapNode || p.decl.node;
    byFn.set(owner, e);
  }

  const entry = (n, setter) => `${n}: [() => ${n}${setter ? `, v => (${n} = v)` : ""}]`;
  for(const [owner, { names, first }] of byFn) {
    const stmts = owner.body?.body ?? [];
    const existing = stmts.find(st => st.type === "ExpressionStatement" && st.expression.type === "CallExpression" && st.expression.callee?.name === "expose");
    const obj = existing?.expression.arguments?.[0];

    if(obj?.type === "ObjectExpression") {
      const have = new Map(obj.properties.map(pr => [pr.key?.name, pr]));
      const missing = [];
      for(const [n, setter] of names) {
        const pr = have.get(n);
        if(!pr) missing.push(entry(n, setter));
        else if(setter && pr.value?.elements?.length === 1) edits.push({ start: pr.value.elements[0].end, end: pr.value.elements[0].end, text: `, v => (${n} = v)` });
      }
      if(missing.length) {
        const last = obj.properties[obj.properties.length - 1];
        const at = last ? last.end : obj.start + 1;
        edits.push({ start: at, end: at, text: `${last ? ", " : " "}${missing.join(", ")}${last ? "" : " "}` });
        vlog(`  expose: +${missing.length}`);
      }
    } else if(existing) {
      throw new Error("--ctx-runtime: expose(...) exists but its argument is not an object literal");
    } else if(doMove) {
      const lineStart = source.lastIndexOf("\n", first.start - 1) + 1;
      const indent = source.slice(lineStart, first.start).match(/^\s*/)[0];
      edits.push({ start: lineStart, end: lineStart, text: `${indent}expose({ ${[...names].map(([n, st]) => entry(n, st)).join(", ")} });\n\n` });
      vlog("  expose: created");
    }
  }
}

/* --lift-ctx: the factory `const makeCtx = () => ({ ... })` of each enclosing function lists every variable passed */
if(!ctxRuntime) {
  const byFn = new Map();
  for(const p of plans) {
    if(!isCtxFn(p.funcName) || p.argVars.length === 0 || !p.decl.ancestorFns.length) continue;
    const owner = p.decl.ancestorFns[p.decl.ancestorFns.length - 1];
    const e = byFn.get(owner) ?? { names: new Set(), first: p.decl.wrapNode || p.decl.node };
    p.argVars.forEach(n => e.names.add(n));
    if((p.decl.wrapNode || p.decl.node).start < e.first.start) e.first = p.decl.wrapNode || p.decl.node;
    byFn.set(owner, e);
  }

  for(const [owner, { names, first }] of byFn) {
    const stmts = owner.body?.body ?? [];
    const existing = stmts.find(st => st.type === "VariableDeclaration" && st.declarations.length === 1 && st.declarations[0].id?.name === ctxFactory);
    const obj = existing?.declarations[0].init?.body;

    if(obj?.type === "ObjectExpression") {
      const have = new Set(obj.properties.map(pr => pr.key?.name));
      const missing = [...names].filter(n => !have.has(n)).sort();
      if(missing.length) {
        const last = obj.properties[obj.properties.length - 1];
        edits.push({ start: last ? last.end : obj.start + 1, end: last ? last.end : obj.start + 1, text: `${last ? ", " : " "}${missing.join(", ")}${last ? "" : " "}` });
        vlog(`  ${ctxFactory}: +${missing.join(", ")}`);
      }
    } else if(existing) {
      throw new Error(`--lift-ctx: ${ctxFactory} exists but is not \`() => ({ ... })\``);
    } else if(doMove) {
      const lineStart = source.lastIndexOf("\n", first.start - 1) + 1;
      const indent = source.slice(lineStart, first.start).match(/^\s*/)[0];
      edits.push({ start: lineStart, end: lineStart, text: `${indent}const ${ctxFactory} = () => ({ ${[...names].sort().join(", ")} });\n\n` });
      vlog(`  ${ctxFactory}: created with ${[...names].sort().join(", ")}`);
    }
  }
}

for(const p of plans) {
  if(p.argVars.length > 0) {
    edits.push(...getCallSiteArgEdits(p.funcName, p.argVars));
  }

  if(doMove && p.decl.kind !== "state") {
    const node = p.decl.wrapNode || p.decl.node;
    if(!seenNodes.has(node)) {
      seenNodes.add(node);
      let start = p.comment.hasComment ? p.comment.start : node.start;
      /* a nested declaration owns its indentation: take it out with the text, or the next line gets it twice */
      const lineStart = source.lastIndexOf("\n", start - 1) + 1;
      if(p.decl.ancestorFns.length > 0 && source.slice(lineStart, start).trim() === "") start = lineStart;
      let end = node.end;
      while(end < source.length && (source[end] === "\n" || source[end] === "\r")) end++;
      edits.push({ start, end, text: "" });
      vlog(`  remove declaration ${p.funcName} (chars ${start}–${end})`);
    }
    movedFuncsInSource.push(p);
  }

  for(const vName of p.stateVars) {
    const info = p.closure.get(vName);
    if(info?.declNode && !seenNodes.has(info.declNode)) {
      seenNodes.add(info.declNode);
      const vComment = extractLeadingComment(source, info.declNode.start);
      const start = vComment.hasComment ? vComment.start : info.declNode.start;
      let end = info.declNode.end;
      while(end < source.length && (source[end] === "\n" || source[end] === "\r")) end++;
      edits.push({ start, end, text: "" });
      vlog(`  remove promoted state ${vName} (chars ${start}–${end})`);
    }
  }
}

const removedRanges = edits.filter(e => e.text === "" && e.end > e.start);
const inRemoved = off => removedRanges.some(e => off >= e.start && off < e.end);
const depRemovals = new Map(); /* name -> destFile */
if(doMove) {
  for(const [name, info] of depPromotions) {
    const writes = writeOffsetsByName.get(name) ?? [];
    const setter = setterPromotions.get(name);
    if(setter) {
      for(const n of setter.nodes) {
        let eq = source.indexOf("=", n.left.end) + 1;
        while(source[eq] === " " || source[eq] === "\t") eq++;
        edits.push({ start: n.left.start, end: eq, text: `${setter.setter}(` });
        edits.push({ start: n.end, end: n.end, text: ")" });
      }
    } else if(writes.some(off => !inRemoved(off))) {
      console.warn(`  ! dep ${name} is reassigned in ${sourceFile}; keeping it in source (dest copy may diverge)`);
      vlog(`  dep ${name}: kept in source (surviving write)`);
      continue;
    }
    if(!seenNodes.has(info.declNode)) {
      seenNodes.add(info.declNode);
      const dComment = extractLeadingComment(source, info.declNode.start);
      const start = dComment.hasComment ? dComment.start : info.declNode.start;
      let end = info.declNode.end;
      while(end < source.length && (source[end] === "\n" || source[end] === "\r")) end++;
      edits.push({ start, end, text: "" });
      vlog(`  remove top dep ${name} (chars ${start}–${end})`);
    }
    depRemovals.set(name, info.destFile);
  }
}
for(const [name, sp] of setterPromotions) if(!depRemovals.has(name)) setterPromotions.delete(name);

const needSourceUpdate = edits.length > 0 || statePromotions.size > 0;

if(needSourceUpdate) {
  let updated = applyEdits(source, edits);

  const importGroups = new Map(); // relPath -> Set<importedName>
  const addImport = (targetFile, symName) => {
    const rel = toRelativeImport(sourceFile, targetFile);
    if(!importGroups.has(rel)) importGroups.set(rel, new Set());
    importGroups.get(rel).add(symName);
  };

  for(const [vName, info] of statePromotions) {
    addImport(info.destFile, vName);
  }
  for(const [name, destFile] of depRemovals) {
    const refs = refsByName.get(name) ?? [];
    if(refs.some(r => !inRemoved(r.start))) addImport(destFile, name);
    const sp = setterPromotions.get(name);
    if(sp && sp.nodes.length) addImport(destFile, sp.setter);
  }
  if(doMove) {
    /* Import iff the name is still referenced in the surviving source.
       Removal ranges use ORIGINAL source offsets, same as refsByName. */
    for(const p of movedFuncsInSource) {
      const refs = refsByName.get(p.funcName) ?? [];
      const stillUsed = refs.some(r => !inRemoved(r.start));
      vlog(`  import ${p.funcName}: ${stillUsed ? "still referenced" : "no surviving refs"} (${refs.length} ref(s))`);
      if(stillUsed) addImport(p.destination, p.funcName);
    }
  }

  if(importGroups.size > 0) {
    const extraImports = [...importGroups.entries()].map(([src, syms]) => ({
      source: src,
      names: [...syms],
    }));
    vlog(`  merging ${extraImports.length} import group(s) into source: ${extraImports.map(e => `${e.source}=[${e.names.join(",")}]`).join("; ")}`);
    updated = mergeImportsAtTop(updated, [], extraImports, sourceFile);
  }

  recordPreWrite(sourceFile);
  fs.writeFileSync(sourceFile, updated, "utf8");
  recordPostWrite(sourceFile, updated);
  console.log(`Updated ${sourceFile}  (${edits.length} edits, +${importGroups.size} import group(s))`);
} else {
  console.log("(source unchanged; use --move to remove declarations)");
}
emitUndoScript(plans);
vlogExit("done");
