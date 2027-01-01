#!/usr/bin/env bun
/**
 * utilities/extract-js.js
 * Grade migratable functions/classes by migration cost (invasiveness +
 * destination fit), display cheapest/least-invasive first by default, exclude
 * 1-line arrow helpers from migration rows, list 1-line arrow helpers used
 * by 1+ listed migratable functions at the end, and generate migration scripts.
 *
 * Usage:
 *   extract-js.js <file.js> [options]
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execSync, spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { parse } from './lib/parse.js';
import { walkAst, collectPatternNames, collectIdentifierUsage, collectLocals, isReferencePosition, isWritePosition, GLOBALS } from './lib/ast.js';
import { runBranches } from './lib/branches-cli.js';
import { tokenize, toKebab } from './lib/words.js';
import { walkJs, extractExportsAndImports } from './lib/lib-index.js';
import { scriptPrologue, scriptStepBlock } from './lib/script.js';
import { findCycle, topoOrder } from './lib/graph.js';
import { pickModel, analysisPrompt, crossCheck, renderJsdoc } from './lib/ollama-facts.js';
import { ollamaUrl, installedModels, askJson, cacheKey, cacheGet, cachePut } from './lib/ollama.js';
import { leadingComment, needsComment, commentPrompt, checkComment, renderComment } from './lib/comments.js';
import { resolve as resolvePlan, moverArgs, normalizeSpec, canSelect, addWithDeps, removeWithDependents, moveStep } from './lib/migration-plan.js';

let scheduleRenderTui = null; /* set by runTui() */

/* ---------------------------------------------------------------------------
   CLI
   --------------------------------------------------------------------------- */
const argv = process.argv.slice(2);
if(argv.some(a => a === '--migrate-plan' || a.startsWith('--migrate-plan='))) {
  const m = await import('./lib/migrate.js');
  await m.cliPlan(argv.filter(a => a !== '--migrate-plan'));
}
let file = null;
let showAll = false;
let includeNested = true;
let maxDepth = 2;
let parentFilter = null;
let minLines = 0;
let maxLines = Infinity;
let grep = null;
let kind = null;
let sortBy = "free";
let colsOverride = null;
let libRoot = "lib";
let classThresh = 20;
let showClosures = false;
let showCode = false;
let explain = false;
let ollamaMode = "auto"; /* "auto" | "force" | "" (off) */
let ollamaUrlArg = "";
let ollamaModelArg = "";
let ollamaCache = true;
let applyJsdoc = false;
let applyComment = false;
let includeDocumented = false;
let planComments = false;
let assumeYes = false;
let asJson = false;
let listBranches = false;
let splitBranches = null; /* [{ line, name }] from --split-branch=LINE:NAME,... */
let outFile = null;
let planPct = null;
let planOutFile = null;
let moverScript = fs.existsSync("./tools/move-function.js") ? "./tools/move-function.js" : path.join(path.dirname(fileURLToPath(import.meta.url)), "move-function.js");
let useColor = process.stdout.isTTY !== false;
let thresholds = [25, 50, 75];
let smokeTestCmd = null;
let commitEach = false;
let commitMessageTpl = "migrate(%F): extract %N";
let requireCleanTree = true; /* --allow-dirty switches the check at the start of a script off */
let smokeEvery = 1;
let smokeTimeout = 0;
let noRollbackOnFailure = false;
let planDependencyOrder = true;
let showHelp = false;
let callerBiasThresh = 3;
let excludePatterns = [];
let onlyExisting = false;
let maxBlockers = Infinity;
let destMapFile = null; /* null: tools/dest-map.json next to this script if present */
let noDestMap = false;
let checkMap = false;
let planSpecFile = null; /* JSON spec of a hand-made plan (see doc/14_MIGRATION-PLANNER.md) */
let modelOutFile = null;
let semanticMode = "combine"; /* combine: static + semantic scores; legacy: semantic only overrides */
let semanticWeight = 0.5; /* share of the static score in the combined score */
let semanticFull = 0.6; /* similarity that counts as a full match */
let newFileFloor = 0.45; /* combined score a new file must beat */
let plainCard = false;
let includeDuplicates = false;
let layerCycles = false; /* off by default: lib/ has cycles already (session <-> tui) */
let existingMargin = 0.6; /* best existing file at >= margin * thresh beats a new file */
const CATCHALL_FILES = new Set(["look", "util", "utils", "helpers", "misc", "common"]);
let semanticAllowAnchoredOverride = true;

/* semantic search (CodeRankEmbed via coderank-query.js) */
let useSemantic = false;
let semanticIndex = null;
let semanticScript = null;
let semanticModel = null;
let semanticThresh = 0.2;
let semanticTop = 5;
let semanticQjsm = "qjsm";
let semanticVerbose = true;
let semanticCache = new Map();
let semanticMargin = 0.1;
let noSemanticOverride = false;
let semanticNoAnchoredOverride = false;
let semanticStrongThresh = 0.5;
let semanticStrongMargin = 0.15;
let semanticAuto = false;
let noAutoSemantic = false;
let semanticVerboseExplicit = false;

/* TUI flag */
let tui = false;

for(const a of argv) {
  if(a === "--all") showAll = true;
  else if(a === "--help" || a === "-h") showHelp = true;
  else if(a === "--tui") tui = true;
  else if(a === "--existing") onlyExisting = true;
  else if(a === "--semantic-no-anchored-override") {
    semanticNoAnchoredOverride = true;
    semanticAllowAnchoredOverride = false;
    useSemantic = true;
  } else if(a === "--no-semantic") {
    noAutoSemantic = true;
  } else if(a.startsWith("--caller-bias=")) callerBiasThresh = parseInt(a.slice(14), 10);
  else if(a.startsWith("--exclude=")) excludePatterns.push(a.slice(10));
  else if(a === "--top-only") includeNested = false;
  else if(a === "--nested") includeNested = true;
  else if(a.startsWith("--depth=")) {
    maxDepth = parseInt(a.slice(8), 10);
    includeNested = true;
  } else if(a.startsWith("--parent=")) {
    parentFilter = a.slice(9);
    includeNested = true;
  } else if(a.startsWith("--min=")) minLines = parseInt(a.slice(6), 10);
  else if(a.startsWith("--max=")) maxLines = parseInt(a.slice(6), 10);
  else if(a.startsWith("--grep=")) grep = a.slice(7);
  else if(a.startsWith("--kind=")) kind = a.slice(7);
  else if(a.startsWith("--sort=")) sortBy = a.slice(7);
  else if(a.startsWith("--dest-map=")) destMapFile = a.slice(11);
  else if(a === "--no-dest-map") noDestMap = true;
  else if(a === "--check-map") checkMap = true;
  else if(a === "--list-branches") listBranches = true;
  else if(a.startsWith("--split-branch=")) splitBranches = a.slice(15) === "all" ? [{ line: NaN, name: "" }] : a.slice(15).split(",").map(x => ({ line: +x.split(":")[0], name: x.split(":")[1] }));
  else if(a.startsWith("--plan-spec=")) planSpecFile = a.slice(12);
  else if(a.startsWith("--model-out=")) modelOutFile = a.slice(12);
  else if(a.startsWith("--semantic-mode=")) semanticMode = a.slice(16);
  else if(a.startsWith("--semantic-weight=")) semanticWeight = Number(a.slice(18));
  else if(a.startsWith("--semantic-full=")) semanticFull = Number(a.slice(16));
  else if(a.startsWith("--new-file-floor=")) newFileFloor = Number(a.slice(17));
  else if(a === "--plain-card") plainCard = true;
  else if(a === "--include-duplicates") includeDuplicates = true;
  else if(a === "--layer-cycles") layerCycles = true;
  else if(a.startsWith("--existing-margin=")) existingMargin = Number(a.slice(18));
  else if(a.startsWith("--max-blockers=")) maxBlockers = Number(a.slice(15));
  else if(a.startsWith("--cols=")) colsOverride = parseInt(a.slice(7), 10);
  else if(a.startsWith("--lib-dir=")) libRoot = a.slice(10);
  else if(a.startsWith("--thresh=")) classThresh = parseInt(a.slice(9), 10);
  else if(a === "--closures") showClosures = true;
  else if(a.startsWith("--out=")) outFile = a.slice(6);
  else if(a === "--plan") planPct = thresholds[0] ?? 25;
  else if(a.startsWith("--plan=")) planPct = parseFloat(a.slice(7));
  else if(a.startsWith("--plan-out=")) {
    planOutFile = a.slice(11);
    if(planPct === null) planPct = thresholds[0] ?? 25;
  } else if(a.startsWith("--mover=")) moverScript = a.slice(8);
  else if(a.startsWith("--thresholds=")) thresholds = a.slice(13).split(",").map(Number).filter(Boolean);
  else if(a === "--code") showCode = true;
  else if(a === "--explain") explain = true;
  else if(a === "--ollama") ollamaMode = "force";
  else if(a === "--no-ollama") ollamaMode = "";
  else if(a === "--apply-jsdoc") applyJsdoc = true;
  else if(a === "--apply-comment") applyComment = true;
  else if(a === "--include-documented") includeDocumented = true;
  else if(a === "--plan-comments") planComments = true;
  else if(a === "--yes") assumeYes = true;
  else if(a.startsWith("--ollama-model=")) ollamaModelArg = a.slice(15);
  else if(a.startsWith("--ollama-url=")) ollamaUrlArg = a.slice(13);
  else if(a === "--no-ollama-cache" || a === "--refresh-ollama") ollamaCache = false;
  else if(a === "--json") asJson = true;
  else if(a.startsWith("--smoke-test=")) smokeTestCmd = a.slice(13);
  else if(a === "--commit") commitEach = true;
  else if(a.startsWith("--commit-msg=")) commitMessageTpl = a.slice(13);
  else if(a === "--require-clean") requireCleanTree = true;
  else if(a === "--allow-dirty") requireCleanTree = false;
  else if(a.startsWith("--smoke-every=")) smokeEvery = Math.max(1, +a.slice(14) || 1);
  else if(a.startsWith("--smoke-timeout=")) smokeTimeout = Math.max(0, +a.slice(16) || 0);
  else if(a === "--no-rollback-on-fail") noRollbackOnFailure = true;
  else if(a === "--dep-order") planDependencyOrder = true;
  else if(a === "--no-dep-order") planDependencyOrder = false;
  else if(a === "--no-color") useColor = false;
  else if(a === "--semantic") useSemantic = true;
  else if(a.startsWith("--semantic-index=")) {
    semanticIndex = a.slice(17);
    useSemantic = true;
  } else if(a.startsWith("--semantic-script=")) {
    semanticScript = a.slice(18);
    useSemantic = true;
  } else if(a.startsWith("--semantic-model=")) {
    semanticModel = a.slice(17);
    useSemantic = true;
  } else if(a.startsWith("--semantic-thresh=")) {
    semanticThresh = parseFloat(a.slice(18));
    useSemantic = true;
  } else if(a.startsWith("--semantic-top=")) {
    semanticTop = parseInt(a.slice(15), 10) || 5;
    useSemantic = true;
  } else if(a.startsWith("--qjsm=")) {
    semanticQjsm = a.slice(8);
    useSemantic = true;
  } else if(a === "--no-semantic-verbose") semanticVerbose = false;
  else if(a === "--semantic-verbose") {
    semanticVerbose = true;
    semanticVerboseExplicit = true;
  } else if(a.startsWith("--semantic-margin=")) {
    semanticMargin = parseFloat(a.slice(18)) || 0.1;
    useSemantic = true;
  } else if(a === "--semantic-no-override") {
    noSemanticOverride = true;
    useSemantic = true;
  } else if(a.startsWith("--semantic-strong-thresh=")) {
    semanticStrongThresh = parseFloat(a.slice(24)) || 0.5;
    useSemantic = true;
  } else if(a.startsWith("--semantic-strong-margin=")) {
    semanticStrongMargin = parseFloat(a.slice(24)) || 0.15;
    useSemantic = true;
  } else if(!a.startsWith("--") && !file) file = a;
}

const HELP_TEXT = `extract-js.js — grade and plan migrations of functions/classes into lib/

Usage:
  extract-js.js <file.js> [options]
  extract-js.js --help

Selection & display
  --all                     Show all migratable declarations (no curation)
  --top-only                Only ast.body declarations
  --nested                  Include nested declarations (default)
  --depth=N                 Max nesting depth when scanning nested (default: 2)
  --parent=NAME             Only nested declarations inside this parent
  --min=N                   Minimum line span
  --max=N                   Maximum line span
  --grep=PATTERN            Name filter (substring or /regex/flags)
  --kind=fn|class           Only functions or classes
  --dest-map=FILE           Pinned destinations {"fn": "lib/x.js"} (default tools/dest-map.json)
  --no-dest-map             Ignore the destination map
  --layer-cycles            Also refuse a destination dir that would close an import cycle
  --explain                 Per item: everything its migration needs (imports to copy, decls that
                            move along, shared decls, call-site edits, collisions, layer)
  --ollama / --no-ollama    Force or disable the local Ollama analysis (default: automatic when it answers)
  --apply-jsdoc             Write the generated JSDoc above each shown item (dry run unless --yes; file.bak)
  --apply-comment           Write a project-style comment (summary, parameter columns) above each shown item
                            that has none or a one-liner (dry run unless --yes; file.bak); --all or --grep
                            chooses the items, the default list stops at 75% of the extractable lines
  --plan-comments           With --plan-spec/--plan-out: the script gets a "comments [--yes]" command (comments for the
                            functions it moves, before step 1)
  --include-documented      With --apply-comment / --apply-jsdoc: also items that already have a longer comment
  --yes                     Really write (with --apply-jsdoc / --apply-comment)
  --ollama-model=NAME       Model (default qwen2.5-coder:latest, else any coder model)
  --semantic-mode=M         combine (default: static + semantic score) or legacy (semantic only overrides)
  --semantic-weight=F       share of the static score in the combined score (default 0.5)
  --semantic-full=F         similarity counted as a full match (default 0.6)
  --new-file-floor=F        combined score an existing file must beat to replace a new one (0.45)
  --plain-card              Query with the function text only (no header with calls/imports/callers)
  --include-duplicates      Keep items in the plan whose name is already exported from lib/
  --plan-spec=FILE          Resolve a plan spec (ordered steps, one fate per top-level decl): report
                            errors, write the script with --plan-out; exit 1 on errors
  --model-out=FILE          Write what the planner knows (items, top-level decls) as JSON
  --list-branches           List the command branches (if(prompt === "/x") {...}) of the biggest arrow function: lines, size, outer locals used
  --split-branch=L:NAME,..  Turn each branch at line L into async function NAME (dry run prints the diff; --yes writes FILE, FILE.bak keeps the old one);
                            =all names every branch of the chain from its condition (/undo -> cmdUndo)
  --allow-dirty             The generated script starts with changes in tracked files (default: it refuses)
  --smoke-every=N           The generated script runs the smoke test after every Nth step and the last (default 1)
  --smoke-timeout=SECONDS   A smoke test that takes longer counts as failed (default: no limit)
  --check-map               Compare the classifier picks with the map, print the misses, exit
  --existing-margin=F       Take the best existing file when its score is >= F * thresh
                            instead of a new file (default 0.6; 1 = off)
  --max-blockers=N          Plan only items needing at most N decls of this file (0 = free)
  --sort=KEY                Sort by: free (default; fewest local deps first)|cost|gain|net|lines|hardness|score|name
                            (default: cost, cheapest first)
  --exclude=SPEC            Exclude matching items from display and plan.
                            SPEC forms:
                              parent:NAME   exclude children of NAME
                              NAME          exclude exact/substring name
                              /regex/flags  exclude by regex on item name
                            Repeatable.
  --cols=N                  Override detected terminal width
  --no-color                Disable ANSI colors

Destination classification
  --lib-dir=DIR             Library root for classification (default: lib)
  --thresh=N                Min classification score for existing file (default: 20)
  --caller-bias=N           Max callers for caller-majority destination bias
                            (default: 3; 0 disables caller bias)

Semantic destination refinement (CodeRankEmbed)
  Auto-detection: if <lib-dir>/.coderank-index.json or
  <project-root>/.coderank-index.json exists with valid files/dirs arrays,
  semantic mode is enabled automatically. Pass --no-semantic to disable
  even when an index is present.
  --no-semantic             Disable automatic semantic detection. Explicit
                            --semantic-* flags are also overridden by this flag.
  --semantic                Use CodeRankEmbed to refine destination fit.
                            Invokes coderank-query.js with --text-file holding
                            the function preamble comment + function body.
  --semantic-index=FILE     Path to .coderank-index.json
                            (default: <lib-dir>/.coderank-index.json)
  --semantic-script=FILE    Path to coderank-query.js
                            (default: ../../qjs-ort/examples/coderank-query.js)
  --semantic-model=DIR      CodeRankEmbed model directory
                            (default: ../../qjs-ort/models/sirasagi62--code-rank-embed-onnx)
  --semantic-thresh=N       Min cosine similarity to trust semantic match
                            (default: 0.20)
  --semantic-top=N          Number of candidates to request (default: 5)
  --qjsm=CMD                qjsm binary used to invoke query script (default: qjsm)
  --[no-]semantic-verbose   Log query launch and decision to stderr
  --semantic-margin=N       Required improvement over the current destination's
                            cosine to allow override (default: 0.10)
  --semantic-strong-thresh=N
                            Allow override even of anchored destinations when
                            top semantic match >= N (default: 0.50)
  --semantic-strong-margin=N
                            ...and beats current by >= N cosine (default: 0.15)
  --semantic-no-override    Only flag/annotate; never override static destination
  --semantic-no-anchored-override
                            Never override a destination chosen by an import/caller
                            anchor, even if it is a catch-all file (look/util/...)
  --semantic-allow-catchall-override
                            Allow semantic override of catch-all files (look, util,
                            helpers, misc, common) when semantic match is strong

Output
  --closures                Print detailed closure & similarity cluster breakdown
  --code                    Print source for shown entries
  --json                    Print JSON array (includes deps, dependents, planOrder)
  --out=FILE                Write extracted code for shown entries

Migration planning
  --plan[=PCT]              Plan migration up to PCT% of extractable lines
                            (default: first threshold, e.g. 25)
  --plan-out=FILE           Write generated migration script to FILE
  --existing                Plan only moves landing in existing lib/ files with
                            classification score >= --thresh (no new files).
  --mover=PATH              Path to move-function.js in generated script
                            (default: ./tools/move-function.js)
  --dep-order               Order plan by intra-file dependencies first (default: on)
  --no-dep-order            Disable dependency ordering (cost-only; may cause
                            circular imports)

Generated script behavior
  --smoke-test=CMD          Smoke test run after each migration. Placeholders:
                              %F source file, %N item name, %D dest path
  --commit                  Commit after each successful migration step
  --commit-msg=TPL          Commit message template. Placeholders:
                              %N name, %F source, %D dest label, %P dest path,
                              %L line range, %S span, %K cost, %G gain,
                              %C lift summary
                            (default: "migrate(%F): extract %N")
  --require-clean           Abort if working tree is dirty before a step
  --no-rollback-on-fail     Continue even if a smoke test fails
                            (default: rollback step & abort)
  --thresholds=25,50,75     Curation thresholds used by the table view

Closure lifting
  --lift-arg=NAME:A,B       (mover arg) Pass function-scoped closures as args
  --lift-helper=NAME:A,B    (mover arg) Inline or co-locate function-scoped
                            local helpers (arrow/fn); never exported as state
  --lift-state=NAME:A,B     (mover arg) Export mutable/shared closures as state

The generated plan script accepts a "rollback" argument to revert files and
commits made by that run.

Examples:
  extract-js.js repl.js
  extract-js.js repl.js --all --sort=gain --closures
  extract-js.js repl.js --plan=25 --plan-out=./migration-plan.sh \\
      --smoke-test='node --check %F' --commit --require-clean
  extract-js.js repl.js --plan=25 --semantic --semantic-thresh=0.25
`;

if(showHelp || argv.includes("--help") || argv.includes("-h")) {
  console.log(HELP_TEXT);
  process.exit(0);
}

if(!file) {
  console.error(
    "Usage: extract-js.js <file.js> [--all] [--top-only] [--depth=N] [--parent=NAME] [--exclude=SPEC] [--min=N] [--max=N] [--grep=PAT] [--kind=fn|class] [--sort=free|cost|gain|net|lines|hardness|score|name] [--cols=N] [--lib-dir=DIR] [--thresh=N] [--closures] [--code] [--json] [--out=FILE] [--plan[=PCT]] [--plan-out=FILE] [--existing] [--mover=PATH] [--smoke-test=CMD] [--commit] [--commit-msg=TPL] [--require-clean] [--no-rollback-on-fail] [--dep-order|--no-dep-order] [--no-color] [--thresholds=25,50,75] [--semantic] [--semantic-index=FILE] [--semantic-script=FILE] [--semantic-model=DIR] [--semantic-thresh=N] [--semantic-top=N] [--qjsm=CMD] [--semantic-margin=N] [--semantic-strong-thresh=N] [--semantic-strong-margin=N] [--semantic-no-override] [--semantic-no-anchored-override]",
  );
  process.exit(1);
}

/* ---------------------------------------------------------------------------
   Terminal width detection & strict line clamping
   --------------------------------------------------------------------------- */
function detectTermWidth() {
  if(Number.isFinite(colsOverride) && colsOverride >= 20) return colsOverride;
  if(process.stdout.columns && process.stdout.columns >= 20) return process.stdout.columns;
  if(process.stderr.columns && process.stderr.columns >= 20) return process.stderr.columns;
  const envCols = parseInt(process.env.COLUMNS || "", 10);
  if(Number.isFinite(envCols) && envCols >= 20) return envCols;
  try {
    const cols = execSync("tput cols </dev/tty 2>/dev/null || stty size </dev/tty 2>/dev/null | awk '{print $2}'", { stdio: ["ignore", "pipe", "ignore"], encoding: "utf8" }).trim();
    const n = parseInt(cols, 10);
    if(Number.isFinite(n) && n >= 20) return n;
  } catch {}
  return 100;
}

const termCols = detectTermWidth();
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\]8;;.*?\x1b\\/g;

function visibleLen(str) {
  return [...str.replace(ANSI_RE, "")].length;
}

function clampLine(str, maxW = termCols) {
  if(maxW <= 0) return "";
  if(visibleLen(str) <= maxW) return str;

  const limit = Math.max(0, maxW - 1);
  let out = "";
  let vis = 0;
  let i = 0;

  while(i < str.length && vis < limit) {
    if(str[i] === "\x1b") {
      const m = str.slice(i).match(/^\x1b\[[0-9;]*m/);
      if(m) {
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    const ch = [...str.slice(i)][0];
    out += ch;
    i += ch.length;
    vis++;
  }

  if(useColor && out.includes("\x1b[")) {
    out += "\x1b[0m";
  }
  return out + (maxW >= 1 ? "…" : "");
}

function padOrTrunc(str, width) {
  const s = String(str);
  const chars = [...s];
  if(chars.length <= width) return s.padEnd(width);
  if(width <= 1) return "…".slice(0, width);
  return chars.slice(0, width - 1).join("") + "…";
}

function outLine(str = "") {
  console.log(clampLine(str, termCols));
}

/* ---------------------------------------------------------------------------
   Colors & Segments (no green/yellow/red)
   --------------------------------------------------------------------------- */
const c = code => s => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const cyan = c("36");
const magenta = c("35");
const blue = c("94");
const slate = c("37");
const accent = c("93");
const dim = c("2");
const bold = c("1");
const orange = c("38;5;208"); /* yellow-orange (256-color) */

function segmentColor(seg) {
  if(seg === 0) return cyan;
  if(seg === 1) return magenta;
  if(seg === 2) return blue;
  return s => dim(slate(s));
}

function classifySegment(it) {
  if(it.net > 0 && !it.classification.isNewFile && it.cost <= 8) return 0;
  if(it.net > 0 && it.cost <= 22) return 1;
  if(it.net > 0 && it.cost <= 50) return 2;
  return 3;
}

/* ---------------------------------------------------------------------------
   Parse
   --------------------------------------------------------------------------- */
const source = fs.readFileSync(file, "utf8");
const totalLines = source.split("\n").length;

let ast;
try {
  ast = parse(source, {
    sourceType: "module",
    module: true,
    next: true,
    ranges: true,
    loc: true,
  });
} catch(err) {
  console.error(`Parse error in ${file}: ${err.message}`);
  process.exit(1);
}

if(listBranches || splitBranches) {
  runBranches({ source, ast, file, splitBranches, assumeYes });
  process.exit(0);
}

/* ---------------------------------------------------------------------------
   Host globals & lib/ classifier
   --------------------------------------------------------------------------- */


/* ---------------------------------------------------------------------------
   Broaden new-file names: strip role suffixes and action prefixes,
   then merge same-dir proposals sharing a stem token into one broader file.
   --------------------------------------------------------------------------- */
const ROLE_SUFFIXES = [
  "-gui",
  "-ui",
  "-view",
  "-pane",
  "-widget",
  "-control",
  "-ctl",
  "-helper",
  "-helpers",
  "-util",
  "-utils",
  "-manager",
  "-mgr",
  "-controller",
  "-handler",
  "-hook",
  "-hooks",
  "-tool",
  "-tools",
  "-row",
  "-rows",
  "-item",
  "-items",
  "-list",
  "-entry",
  "-entries",
];

const ACTION_PREFIXES = [
  "render",
  "draw",
  "show",
  "display",
  "format",
  "parse",
  "build",
  "make",
  "create",
  "compute",
  "calculate",
  "handle",
  "process",
  "update",
  "refresh",
  "load",
  "save",
  "get",
  "set",
  "find",
  "read",
  "write",
  "open",
  "close",
  "init",
  "start",
  "stop",
  "run",
  "exec",
  "apply",
  "check",
];

const ACTION_SUFFIXES = ["Now", "All", "Safe", "Checked", "Fast", "Simple", "Lite", "Default"];

function stripCamelSuffix(name) {
  for(const s of ACTION_SUFFIXES) {
    if(name.endsWith(s) && name.length > s.length + 2) return name.slice(0, -s.length);
  }
  return name;
}

function coarsenNewFileRel(relPath, fnName) {
  const dir = path.dirname(relPath) === "." ? "" : path.dirname(relPath);
  const base = path.basename(relPath, ".js");

  let stem = base;

  for(const suf of ROLE_SUFFIXES) {
    if(stem.endsWith(suf) && stem.length > suf.length + 1) {
      stem = stem.slice(0, -suf.length);
      break;
    }
  }

  for(const pre of ACTION_PREFIXES) {
    if(stem.startsWith(pre + "-") && stem.length > pre.length + 2) {
      stem = stem.slice(pre.length + 1);
      break;
    }
  }

  const camelRaw = stripCamelSuffix(fnName || "");
  const roleCamel = /(GUI|Ui|UI|View|Pane|Widget|Helper|Util|Manager|Controller|Handler|Hooks?|Row|Rows|Item|Items|Entry|Entries|List|Tool|Tools)$/;
  if(roleCamel.test(camelRaw)) {
    const stripped = camelRaw.replace(roleCamel, "");
    if(stripped.length >= 3) {
      const parts = toKebab(stripped).split("-").filter(Boolean);
      if(parts.length >= 2) stem = parts.slice(-1)[0];
      else if(parts.length === 1) stem = parts[0];
    }
  }

  const stemParts = stem.split("-").filter(Boolean);
  while(stemParts.length > 1 && ACTION_PREFIXES.includes(stemParts[0])) stemParts.shift();
  while(stemParts.length > 1 && ROLE_SUFFIXES.includes("-" + stemParts[stemParts.length - 1])) stemParts.pop();
  stem = stemParts.join("-");

  const finalBase = (stem || base) + ".js";
  return dir ? `${dir}/${finalBase}` : finalBase;
}

function reconcileNewFileTargets(enriched) {
  const broadGroups = new Map();
  for(const it of enriched) {
    if(!it.classification.isNewFile) continue;
    const destRel = it.classification.label.replace(/^\+/, "");
    const dir = path.dirname(destRel);
    const base = path.basename(destRel, ".js");
    const firstTok = base.split("-")[0];
    if(!firstTok || firstTok.length < 2) continue;
    const key = `${dir}::${firstTok}`;
    if(!broadGroups.has(key)) broadGroups.set(key, []);
    broadGroups.get(key).push(it);
  }

  for(const [key, items] of broadGroups) {
    if(items.length < 2) continue;
    const [dir, firstTok] = key.split("::");
    const broadRel = dir === "." ? `${firstTok}.js` : `${dir}/${firstTok}.js`;
    const broadNoExt = broadRel.replace(/\.js$/, "");
    const existing = libIndex.find(e => e.rel === broadNoExt);

    if(existing) {
      logSemantic(`broad-merge ${key}: ${items.map(i => i.name).join(", ")} -> ${existing.rel} (ex)`);
      for(const it of items) {
        it.classification = {
          ...it.classification,
          destFile: existing.file,
          destDir: existing.dir || ".",
          isNewFile: false,
          label: `${existing.rel} (ex)`,
          reasons: [...(it.classification.reasons || []), `broad-merge:${existing.rel}`],
        };
        it.destLabel = it.classification.label;
      }
    } else {
      logSemantic(`broad-merge ${key}: ${items.map(i => i.name).join(", ")} -> +${broadRel}`);
      for(const it of items) {
        const currentRel = it.classification.label.replace(/^\+/, "");
        if(currentRel === broadRel) continue;
        const newPath = path.join(effectiveLibRoot, broadRel);
        it.classification = {
          ...it.classification,
          destFile: newPath,
          destDir: dir === "." ? "." : dir,
          label: `+${broadRel}`,
          reasons: [...(it.classification.reasons || []), `broad-merge:${broadRel}`],
        };
        it.destLabel = it.classification.label;
      }
    }
  }
}

function resolveLibRoot() {
  if(fs.existsSync(libRoot)) return libRoot;
  const candidate = path.resolve(path.dirname(file), "..", libRoot);
  if(fs.existsSync(candidate)) return candidate;
  return libRoot;
}

function findAutoSemanticIndex(libRoot, projectFile) {
  const candidates = [
    path.join(libRoot, ".coderank-index.json"),
    path.join(path.dirname(path.resolve(projectFile)), "lib", ".coderank-index.json"),
    path.join(path.dirname(path.resolve(projectFile)), ".coderank-index.json"),
  ];
  for(const p of candidates) {
    try {
      if(!fs.existsSync(p)) continue;
      const j = JSON.parse(fs.readFileSync(p, "utf8"));
      if(j && (Array.isArray(j.files) || Array.isArray(j.dirs))) return p;
    } catch {}
  }
  return null;
}

const effectiveLibRoot = resolveLibRoot();
const semanticIndexPath = findAutoSemanticIndex(effectiveLibRoot, file);
if(!noAutoSemantic && !useSemantic) {
  semanticAuto = !!semanticIndexPath;
}
const libFiles = walkJs(effectiveLibRoot);
const libIndex = libFiles.map(lf => {
  const normRoot = effectiveLibRoot.replace(/\/+$/, "");
  const rel = lf.startsWith(normRoot + "/") ? lf.slice(normRoot.length + 1).replace(/\.js$/, "") : lf.replace(/^lib\//, "").replace(/\.js$/, "");
  const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
  const base = rel.split("/").pop();
  const { names, exported, imports, banner, idents } = extractExportsAndImports(lf);
  return {
    file: lf,
    rel,
    dir,
    base,
    names,
    exported,
    imports,
    dirTokens: new Set(tokenize(dir.split("/").join(" "))),
    fileTokens: new Set(tokenize(base)),
    exportTokens: new Set(names.flatMap(tokenize)),
    bannerTokens: new Set(tokenize(banner)),
    idents,
    importIds: new Set(imports.map(sp => (sp.startsWith(".") ? path.resolve(path.dirname(lf), sp).replace(/\.js$/, "") : sp))),
  };
});

/* document frequencies: a word or import shared by few files says more */
const identDf = new Map();
const importDf = new Map();
for(const e of libIndex) {
  for(const t of e.idents) identDf.set(t, (identDf.get(t) || 0) + 1);
  for(const t of e.importIds) importDf.set(t, (importDf.get(t) || 0) + 1);
}
const rarity = (df, n) => (df && df <= Math.max(3, n * 0.15) ? Math.log(n / df) : 0);

/* banner words that most files share (the, file, function...) say nothing */
{
  const df = new Map();
  for(const e of libIndex) for(const t of e.bannerTokens) df.set(t, (df.get(t) || 0) + 1);
  for(const e of libIndex) e.bannerTokens = new Set([...e.bannerTokens].filter(t => t.length >= 4 && df.get(t) <= Math.max(3, libIndex.length * 0.08)));
}

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const explicitSemantic = useSemantic;
if(noAutoSemantic) {
  useSemantic = false;
  semanticAuto = false;
}
if(!useSemantic && semanticAuto && semanticIndexPath) {
  useSemantic = true;
  semanticIndex = semanticIndexPath;
}
if(useSemantic) {
  if(!semanticIndex) semanticIndex = path.resolve(effectiveLibRoot, ".coderank-index.json");
  if(!semanticScript) semanticScript = path.resolve(scriptDir, "../../qjs-ort/examples/coderank-query.js");
  if(!semanticModel) semanticModel = path.resolve(scriptDir, "../../qjs-ort/models/sirasagi62--code-rank-embed-onnx");
}
if(useSemantic) {
  const semMode = semanticAuto ? "auto" : "explicit";
  const semMissing = !fs.existsSync(semanticIndex) || !fs.existsSync(semanticScript) || !fs.existsSync(semanticModel);
  if(semanticAuto && semMissing) {
    process.stderr.write("extract-js: semantic index found but model/query missing; continuing without semantic refinement\n");
    useSemantic = false;
    semanticAuto = false;
  } else if(semanticVerbose) {
    process.stderr.write(`[sem] index=${semanticIndex} auto=${semanticAuto ? "yes" : "no"} mode=${semMode}\n`);
  }
} else if(!noAutoSemantic && !explicitSemantic && !semanticIndexPath && semanticVerboseExplicit) {
  process.stderr.write("[sem] no .coderank-index.json found; staying static-only\n");
}

/* ---------------------------------------------------------------------------
   Line helpers
   --------------------------------------------------------------------------- */
function lineOf(offset) {
  let n = 1;
  for(let i = 0; i < offset && i < source.length; i++) if(source[i] === "\n") n++;
  return n;
}

function nodeSpan(node) {
  const startLine = node.loc?.start?.line ?? lineOf(node.start);
  const endLine = node.loc?.end?.line ?? lineOf(node.end);
  return { startLine, endLine, span: endLine - startLine + 1 };
}

function matchesGrep(name) {
  if(!grep) return true;
  if(grep.startsWith("/") && grep.lastIndexOf("/") > 0) {
    const last = grep.lastIndexOf("/");
    return new RegExp(grep.slice(1, last), grep.slice(last + 1)).test(name);
  }
  return name.includes(grep);
}

function matchesExclude(it) {
  for(const pat of excludePatterns) {
    if(pat.startsWith("parent:")) {
      const p = pat.slice(7);
      if(it.parent === p) return true;
      if(it.ancestorFns?.some(fn => fn.id?.name === p)) return true;
    } else if(pat.startsWith("/") && pat.lastIndexOf("/") > 0) {
      const last = pat.lastIndexOf("/");
      if(new RegExp(pat.slice(1, last), pat.slice(last + 1)).test(it.name)) return true;
    } else {
      if(it.name === pat || it.name.includes(pat)) return true;
    }
  }
  return false;
}

/* ---------------------------------------------------------------------------
   AST walking
   --------------------------------------------------------------------------- */

function memberKeyName(keyNode) {
  if(!keyNode) return null;
  if(keyNode.type === "Identifier") return keyNode.name;
  if(keyNode.type === "Literal" || keyNode.type === "StringLiteral") return String(keyNode.value);
  return null;
}

/* ---------------------------------------------------------------------------
   Declaration info
   --------------------------------------------------------------------------- */
function declInfo(node, className = null) {
  if(!node || typeof node !== "object") return null;
  if(node.type === "FunctionDeclaration" && node.id?.name) {
    const fnName = className ? `${className}.${node.id.name}` : node.id.name;
    return { name: fnName, rawName: node.id.name, className, kind: "fn", node, async: !!node.async, generator: !!node.generator };
  }
  if(node.type === "ClassDeclaration" && node.id?.name) {
    return { name: node.id.name, rawName: node.id.name, className: null, kind: "class", node };
  }
  if((node.type === "MethodDefinition" || node.type === "PropertyDefinition") && className) {
    const prop = memberKeyName(node.key);
    const val = node.value;
    if(prop && val && (val.type === "FunctionExpression" || val.type === "ArrowFunctionExpression")) {
      return {
        name: `${className}.${prop}`,
        rawName: prop,
        className,
        kind: "fn",
        node: val,
        wrapNode: node,
        async: !!val.async,
        generator: !!val.generator,
      };
    }
    return null;
  }
  if(node.type === "VariableDeclaration") {
    const out = [];
    for(const d of node.declarations) {
      if(!d.id || d.id.type !== "Identifier" || !d.init) continue;
      const fnName = className ? `${className}.${d.id.name}` : d.id.name;
      if(d.init.type === "FunctionExpression" || d.init.type === "ArrowFunctionExpression") {
        out.push({ name: fnName, rawName: d.id.name, className, kind: "fn", node: d.init, declNode: d, async: !!d.init.async, generator: !!d.init.generator });
      } else if(d.init.type === "ClassExpression") {
        out.push({ name: fnName, rawName: d.id.name, className, kind: "class", node: d.init, declNode: d });
      }
    }
    return out.length ? out : null;
  }
  if(node.type === "ExportNamedDeclaration" || node.type === "ExportDefaultDeclaration") {
    const inner = declInfo(node.declaration, className);
    if(!inner) return null;
    if(Array.isArray(inner)) return inner.map(i => ({ ...i, exported: true, wrapNode: node }));
    return { ...inner, exported: true, wrapNode: node };
  }
  if(node.type === "ExpressionStatement" && node.expression?.type === "AssignmentExpression") {
    const left = node.expression.left,
      right = node.expression.right;
    const raw = left?.type === "Identifier" ? left.name : left?.type === "MemberExpression" && left.property?.name ? left.property.name : null;
    if(!raw) return null;
    const fnName = className ? `${className}.${raw}` : raw;
    /* `control.onPing = fn` assigns a property: nothing to move (X.prototype.m is fine) */
    const memberAssign = left?.type === "MemberExpression" && left.object?.property?.name !== "prototype";
    if(right?.type === "FunctionExpression" || right?.type === "ArrowFunctionExpression") {
      return { name: fnName, rawName: raw, className, kind: "fn", node: right, wrapNode: node, async: !!right.async, generator: !!right.generator, memberAssign };
    }
    if(right?.type === "ClassExpression") {
      return { name: fnName, rawName: raw, className, kind: "class", node: right, wrapNode: node };
    }
  }
  return null;
}

/* ---------------------------------------------------------------------------
   Collect declarations with ancestors
   --------------------------------------------------------------------------- */
const allItems = [];

function collectFromBody(body, depth, parentFn, ancestorFns, currentClass = null) {
  if(!Array.isArray(body)) return;
  for(const stmt of body) {
    const infos = declInfo(stmt, currentClass);
    const list = Array.isArray(infos) ? infos : infos ? [infos] : [];

    for(const info of list) {
      const rangeNode = info.wrapNode ?? info.node;
      const loc = nodeSpan(rangeNode);
      const isOneLineArrow = info.kind === "fn" && info.node?.type === "ArrowFunctionExpression" && loc.span === 1;

      allItems.push({
        ...info,
        depth,
        parent: parentFn?.id?.name ?? currentClass ?? null,
        ancestorFns,
        start: rangeNode.start,
        end: rangeNode.end,
        startLine: loc.startLine,
        endLine: loc.endLine,
        span: loc.span,
        isOneLineArrow,
      });

      if(includeNested && depth < maxDepth) {
        const nextClass = info.kind === "class" ? info.rawName : currentClass;
        recurseInto(info.node, depth + 1, info.node, [...ancestorFns, info.node], nextClass);
      }
    }
  }
}

function recurseInto(node, nextDepth, parentFn, ancestorFns, currentClass) {
  if(!node) return;
  if(node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression") {
    collectFromBody(node.body?.body ?? [], nextDepth, parentFn, ancestorFns, currentClass);
    return;
  }
  if(node.type === "ClassDeclaration" || node.type === "ClassExpression") {
    const clsName = node.id?.name ?? currentClass;
    for(const el of node.body?.body || []) {
      const mInfo = declInfo(el, clsName);
      if(mInfo) {
        const rangeNode = mInfo.wrapNode ?? mInfo.node;
        const loc = nodeSpan(rangeNode);
        const isOneLineArrow = mInfo.kind === "fn" && mInfo.node?.type === "ArrowFunctionExpression" && loc.span === 1;
        allItems.push({
          ...mInfo,
          depth: nextDepth,
          parent: clsName,
          ancestorFns,
          start: rangeNode.start,
          end: rangeNode.end,
          startLine: loc.startLine,
          endLine: loc.endLine,
          span: loc.span,
          isOneLineArrow,
        });
        if(includeNested && nextDepth < maxDepth && el.value?.body?.body) {
          collectFromBody(el.value.body.body, nextDepth + 1, el.value, [...ancestorFns, el.value], clsName);
        }
      } else if(el.type === "MethodDefinition" && el.value?.body) {
        collectFromBody(el.value.body.body || [], nextDepth, parentFn, ancestorFns, clsName);
      }
    }
  }
}

collectFromBody(ast.body, 0, null, [], null);

const oneLineArrows = allItems.filter(it => it.isOneLineArrow);
const oneLineArrowsByName = new Map();
for(const arrow of oneLineArrows) {
  oneLineArrowsByName.set(arrow.rawName, arrow);
  oneLineArrowsByName.set(arrow.name, arrow);
}

function isMainLocalUnownedArrow(it) {
  if(it.kind !== "fn" || it.isOneLineArrow) return false;
  if(it.node?.type !== "ArrowFunctionExpression") return false;
  if(it.parent !== "main") return false;

  const mainNode = allItems.find(x => x.name === "main" && x.kind === "fn")?.node;
  if(!mainNode) return false;

  const isLocalVarInMain = (mainNode.body?.body ?? []).some(stmt => {
    if(stmt.type !== "VariableDeclaration") return false;
    return stmt.declarations.some(d => d.init && d.init.start <= it.start && d.init.end >= it.end);
  });
  if(!isLocalVarInMain) return false;

  const refName = it.rawName || it.name;
  const callers = callSitesByName.get(refName) ?? [];
  const usedByMainFn = callers.some(cs => {
    if(!cs.enclosingFn) return false;
    const isInsideMain = cs.enclosingFn.start >= mainNode.start && cs.enclosingFn.end <= mainNode.end;
    const isMainItself = cs.enclosingFn === mainNode;
    return isInsideMain && !isMainItself;
  });

  return !usedByMainFn;
}

const migratableItems = allItems.filter(it => !it.isOneLineArrow && !it.memberAssign);

/* ---------------------------------------------------------------------------
   Top-level bound names + import tracking + call-site index
   --------------------------------------------------------------------------- */
const topLevelBound = new Set();
const topLevelDeclNodes = new Map();
const importLocalNames = new Set();

for(const stmt of ast.body) {
  if(stmt.type === "ImportDeclaration") {
    for(const s of stmt.specifiers) if(s.local?.name) importLocalNames.add(s.local.name);
  } else if(stmt.type === "VariableDeclaration") {
    for(const d of stmt.declarations) {
      const names = collectPatternNames(d.id);
      for(const n of names) {
        topLevelBound.add(n);
        topLevelDeclNodes.set(n, stmt);
      }
    }
  } else if((stmt.type === "FunctionDeclaration" || stmt.type === "ClassDeclaration") && stmt.id?.name) {
    topLevelBound.add(stmt.id.name);
    topLevelDeclNodes.set(stmt.id.name, stmt);
  } else if(stmt.type === "ExpressionStatement" && stmt.expression?.type === "AssignmentExpression") {
    const left = stmt.expression.left;
    if(left?.type === "Identifier") {
      topLevelBound.add(left.name);
      topLevelDeclNodes.set(left.name, stmt);
    }
  }
}
for(const stmt of ast.body) {
  if(stmt.type === "VariableDeclaration") {
    for(const d of stmt.declarations) {
      if(d.init?.type === "CallExpression" && d.init.callee?.name === "require" && typeof d.init.arguments?.[0]?.value === "string") {
        if(d.id?.type === "Identifier") importLocalNames.add(d.id.name);
        else if(d.id?.type === "ObjectPattern") {
          for(const p of d.id.properties || []) if(p.value?.type === "Identifier") importLocalNames.add(p.value.name);
        }
      }
    }
  }
}

const importOriginByLocal = new Map();
for(const stmt of ast.body) {
  if(stmt.type === "ImportDeclaration" && stmt.source?.value) {
    for(const s of stmt.specifiers) {
      if(s.local?.name) importOriginByLocal.set(s.local.name, stmt.source.value);
    }
  } else if(stmt.type === "VariableDeclaration") {
    for(const d of stmt.declarations) {
      if(d.init?.type === "CallExpression" && d.init.callee?.name === "require" && typeof d.init.arguments?.[0]?.value === "string") {
        const spec = d.init.arguments[0].value;
        if(d.id?.type === "Identifier") importOriginByLocal.set(d.id.name, spec);
        else if(d.id?.type === "ObjectPattern") {
          for(const p of d.id.properties || []) {
            if(p.value?.type === "Identifier") importOriginByLocal.set(p.value.name, spec);
          }
        }
      }
    }
  }
}

const callSitesByName = new Map();
{
  const fnStack = [];
  function walkCalls(node) {
    if(!node || typeof node !== "object") return;
    if(Array.isArray(node)) {
      for(const n of node) walkCalls(n);
      return;
    }
    const isFn = node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression";
    if(isFn) fnStack.push(node);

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
      walkCalls(node[k]);
    }
    if(isFn) fnStack.pop();
  }
  walkCalls(ast);
}

const refCountByName = new Map();
walkAst(ast, (node, parent, key) => {
  if(node.type === "Identifier" && isReferencePosition(node, parent, key)) {
    refCountByName.set(node.name, (refCountByName.get(node.name) || 0) + 1);
  }
});

function countRefsInNode(root, targetName) {
  let n = 0;
  walkAst(root, (node, parent, key) => {
    if(node.type === "Identifier" && node.name === targetName && isReferencePosition(node, parent, key)) n++;
  });
  return n;
}

const fileWrites = new Set();
walkAst(ast, (node, parent, key) => {
  if(node.type === "Identifier" && isReferencePosition(node, parent, key) && isWritePosition(node, parent, key)) {
    fileWrites.add(node.name);
  }
});

function countNestedSpans(item) {
  const inside = migratableItems.filter(o => o !== item && o.start >= item.start && o.end <= item.end && o.depth > item.depth);
  const nestedLines = inside.reduce((s, o) => s + o.span, 0);
  return { nestedCount: inside.length, nestedLines };
}

function declScopeLabel(item, closureHit) {
  const Y = "\x1b[38;5;214m";
  const CY = "\x1b[36m";
  const D = "\x1b[2m";
  const R = "\x1b[0m";
  const nameC = s => (useColor ? Y + s + R : s);
  const dimC = s => (useColor ? D + s + R : s);
  const cyanC = s => (useColor ? CY + s + R : s);

  const parts = [];

  const scopeNames = [];
  for(const anc of item.ancestorFns || []) {
    if(anc.type === "FunctionDeclaration") {
      scopeNames.push(cyanC("function") + " " + nameC(anc.id?.name ?? "(anon)"));
    } else if(anc.type === "FunctionExpression" || anc.type === "ArrowFunctionExpression") {
      const owner = anc.id?.name;
      scopeNames.push(cyanC("function") + " " + nameC(owner ?? "(anonymous)"));
    } else if(anc.type === "ClassDeclaration" || anc.type === "ClassExpression") {
      scopeNames.push(cyanC("class") + " " + nameC(anc.id?.name ?? "(anon)"));
    }
  }
  if(scopeNames.length) {
    parts.push(dimC("in ") + scopeNames.join(dimC(" › ")));
  }

  const declNode = closureHit.declNode ?? closureHit.ancestor;
  const lineNo = declNode?.loc?.start?.line ?? (declNode?.start != null ? lineOf(declNode.start) : null);
  if(lineNo) parts.push(fileLinkLabel(path.basename(file), lineNo));
  return parts.join(dimC(" · "));
}

function fileLinkLabel(base, line) {
  const label = `${base}:${line}`;
  if(!useColor) return label;
  const abs = path.resolve(file);
  const url = `file://${abs}#L${line}`;
  return `\x1b]8;;${url}\x1b\\\x1b[4m${label}\x1b[24m\x1b]8;;\x1b\\`;
}

/* ---------------------------------------------------------------------------
   Semantic destination refinement via CodeRankEmbed (coderank-query.js)
   --------------------------------------------------------------------------- */
function logSemantic(...args) {
  if(!useSemantic || !semanticVerbose) return;
  if(tui && !semanticVerboseExplicit) return;
  const prefix = useColor ? "\x1b[35m[sem]\x1b[0m" : "[sem]";
  console.error(`${prefix} ${args.join(" ")}`);
}

function extractPreambleComment(startOffset) {
  const lineStart = source.lastIndexOf("\n", Math.max(0, startOffset - 1)) + 1;
  if(lineStart <= 0) return "";

  let cursor = source.lastIndexOf("\n", lineStart - 2);
  if(cursor < 0) return "";

  const collected = [];
  while(cursor >= 0) {
    const nextNl = source.indexOf("\n", cursor + 1);
    const lineEnd = nextNl < 0 ? source.length : nextNl;
    const line = source.slice(cursor + 1, lineEnd);
    const trimmed = line.trim();

    if(trimmed === "" || trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*") || trimmed.startsWith("*/")) {
      collected.unshift(line);
      if(cursor === 0) break;
      cursor = source.lastIndexOf("\n", cursor - 1);
    } else {
      break;
    }
  }

  while(collected.length && collected[0].trim() === "") collected.shift();
  return collected.join("\n");
}

/* doc-comment header for the query: what the function calls, reads, imports and who calls it */
function semanticHeader(item) {
  const own = item.rawName || item.name;
  const calls = new Set();
  const reads = new Set();
  walkAst(item.node, (n, parent, key) => {
    if(n.type === "CallExpression") {
      const c = n.callee;
      const nm = c?.type === "Identifier" ? c.name : c?.type === "MemberExpression" && !c.computed ? c.property?.name : null;
      if(nm && nm !== own) calls.add(nm);
    }
    if(n.type === "MemberExpression" && !n.computed && n.property?.name && key !== "callee" && n.object?.type === "Identifier") reads.add(`${n.object.name}.${n.property.name}`);
  });
  const imps = [...item.deps.imports].map(nm => {
    const sp = importOriginByLocal.get(nm);
    return sp ? `${nm} (${sp.replace(/^.*\//, "")})` : nm;
  });
  const callers = [];
  for(const cs of callSitesByName.get(own) ?? []) {
    const ci = cs.enclosingFn ? enrichedByNode.get(cs.enclosingFn) : null;
    if(!ci || ci === item) continue;
    const dest = ci.classification?.isNewFile ? "" : ` -> ${path.relative(effectiveLibRoot, ci.classification?.destFile ?? "").replace(/\.js$/, "")}`;
    if(!callers.some(x => x.startsWith(ci.name))) callers.push(`${ci.name}${dest}`);
  }
  const lines = [`${item.kind} ${own}`];
  if(calls.size) lines.push(`calls: ${[...calls].slice(0, 12).join(", ")}`);
  if(reads.size) lines.push(`reads: ${[...reads].slice(0, 12).join(", ")}`);
  if(imps.length) lines.push(`uses: ${imps.slice(0, 10).join(", ")}`);
  if(item.deps.globals.size) lines.push(`globals: ${[...item.deps.globals].slice(0, 8).join(", ")}`);
  if(callers.length) lines.push(`called from: ${callers.slice(0, 6).join(", ")}`);
  return `/*\n${lines.map(l => ` * ${l}`).join("\n")}\n */`;
}

function extractFunctionCard(item) {
  const preamble = extractPreambleComment(item.start);
  const body = source.slice(item.start, item.end);
  return [plainCard ? "" : semanticHeader(item), preamble, body].filter(Boolean).join("\n");
}

function querySemanticAsync(item) {
  const cacheKey = `${item.name}:${item.start}:${item.end}`;
  if(semanticCache.has(cacheKey)) return Promise.resolve(semanticCache.get(cacheKey));

  const card = extractFunctionCard(item);
  const tmp = path.join(os.tmpdir(), `.semantic-card-${process.pid}-${item.start}.txt`);

  logSemantic(`launch (async): ${semanticQjsm} ${semanticScript} ${semanticIndex} --text-file=${tmp}`);

  return new Promise(resolve => {
    try {
      fs.writeFileSync(tmp, card, "utf8");
    } catch(err) {
      logSemantic(`async write failed: ${err.message}`);
      return resolve(null);
    }

    const args = [semanticScript, semanticIndex, `--text-file=${tmp}`, `--model=${semanticModel}`, `--top=${semanticTop}`];

    const child = spawn(semanticQjsm, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let errOut = "";

    child.stdout.on("data", d => {
      out += d.toString("utf8");
    });
    child.stderr.on("data", d => {
      errOut += d.toString("utf8");
    });

    child.on("error", err => {
      try {
        fs.unlinkSync(tmp);
      } catch {}
      logSemantic(`async query failed: ${err.message}`);
      semanticCache.set(cacheKey, null);
      resolve(null);
    });

    child.on("close", code => {
      try {
        fs.unlinkSync(tmp);
      } catch {}
      if(code !== 0) {
        logSemantic(`async query exit ${code}: ${errOut.split("\n")[0]}`);
        semanticCache.set(cacheKey, null);
        return resolve(null);
      }
      const rows = [];
      for(const line of out.split("\n")) {
        const m = line.match(/^\s*([0-9.]+)\s+\[(file|dir|export)\]\s+(.+)$/);
        if(!m) continue;
        const row = { sim: parseFloat(m[1]), kind: m[2], path: m[3].trim() };
        if(row.kind === "export") {
          const [fp, nm] = row.path.split("#");
          row.path = fp;
          row.name = nm;
        }
        rows.push(row);
      }
      const result = rows.length ? rows : null;
      semanticCache.set(cacheKey, result);
      resolve(result);
    });
  });
}

/* static score and semantic similarity (file and best export) weighed together */
function applyCombined(item, rows) {
  const normRoot = effectiveLibRoot.replace(/\/+$/, "");
  const relOf = f => (f.startsWith(normRoot + "/") ? f.slice(normRoot.length + 1) : f).replace(/\.js$/, "");
  const cur = item.classification;
  const curRel = relOf(cur.destFile);
  const clamp = v => Math.max(0, Math.min(1, v));

  const sim = new Map();
  const viaExport = new Map();
  for(const r of rows) {
    if(r.kind === "dir") continue;
    const rel = r.path.replace(/\.js$/, "");
    if(r.sim > (sim.get(rel) ?? 0)) {
      sim.set(rel, r.sim);
      if(r.kind === "export") viaExport.set(rel, r.name);
      else viaExport.delete(rel);
    }
  }
  const stat = new Map((cur.ranked ?? []).map(e => [e.rel, e.score]));

  const cands = new Map();
  for(const rel of new Set([...sim.keys(), ...stat.keys()])) {
    const sc = stat.get(rel) ?? 0;
    if(sc < 0) continue; /* layer violation */
    const combined = semanticWeight * clamp(sc / 60) + (1 - semanticWeight) * clamp((sim.get(rel) ?? 0) / semanticFull);
    cands.set(rel, { rel, combined, sc, sim: sim.get(rel) ?? 0 });
  }
  const curScore = cur.isNewFile ? newFileFloor : (cands.get(curRel)?.combined ?? 0);
  const best = [...cands.values()].sort((a, b) => b.combined - a.combined)[0];
  const targetAbs = best ? path.join(normRoot, best.rel + ".js") : null;
  const better = best && best.rel !== curRel && best.combined > curScore + 0.05 && fs.existsSync(targetAbs);

  logSemantic(`combine ${item.name}: static=${curRel}${cur.isNewFile ? " (new)" : ""} ${curScore.toFixed(2)}, best=${best?.rel} ${best?.combined.toFixed(2)} (static ${best?.sc}, sim ${best?.sim.toFixed(2)}${viaExport.get(best?.rel) ? `, export ${viaExport.get(best.rel)}` : ""}) ${better ? "OVERRIDE" : "keep"}`);
  if(better) {
    item.classification = {
      ...cur,
      destFile: targetAbs,
      destDir: path.dirname(targetAbs),
      isNewFile: false,
      label: `${best.rel} (sem)`,
      semantic: { sim: best.sim, combined: best.combined, overriddenFrom: curRel, kind: "combined", via: viaExport.get(best.rel), top: rows.slice(0, 3) },
    };
    item.destLabel = item.classification.label;
  } else {
    item.classification = { ...cur, semantic: { sim: cands.get(curRel)?.sim ?? 0, combined: curScore, top: rows.slice(0, 3) } };
  }
}

function applySemanticRows(item, rows) {
  if(item.classification?.pinned) return;
  if(semanticMode === "combine") return applyCombined(item, rows);
  const staticDest = item.classification.destFile;
  const staticIsNew = item.classification.isNewFile;
  const staticReasons = item.classification.reasons || [];

  if(!rows || !rows.length) {
    logSemantic(`decision ${item.name}: no semantic candidates (kept static ${item.destLabel})`);
    return;
  }

  const normRoot = effectiveLibRoot.replace(/\/+$/, "");
  const currentRel = staticDest.startsWith(normRoot + "/") ? staticDest.slice(normRoot.length + 1).replace(/\.js$/, "") : staticDest.replace(/\.js$/, "");
  const currentBase = path.basename(currentRel);

  const isCatchall = CATCHALL_FILES.has(currentBase.toLowerCase());

  const anchoredReasons = staticReasons.filter(r => r.startsWith("import-origin:") || r.startsWith("imp-file:") || r.startsWith("imp-dir:"));
  const callerBiased = !!item.classification.bias;
  const coarseHit = staticReasons.some(r => r.startsWith("coarse-hit:"));

  const hardAnchored = callerBiased || coarseHit || (anchoredReasons.length > 0 && !isCatchall);

  const currentHit = rows.find(
    r => r.kind === "file" && (r.path === currentRel + ".js" || r.path === currentRel || r.path === path.basename(currentRel) + ".js" || r.path === path.basename(currentRel)),
  );

  const currentSim = currentHit ? currentHit.sim : 0;
  const topHit = rows.find(r => r.kind === "file") || rows[0];

  const strongSemanticOverride =
    !noSemanticOverride &&
    !staticIsNew &&
    topHit &&
    topHit.sim >= semanticStrongThresh &&
    topHit.sim >= currentSim + semanticStrongMargin &&
    !callerBiased &&
    !coarseHit &&
    !semanticNoAnchoredOverride;

  const notHardAnchored = semanticNoAnchoredOverride ? false : !hardAnchored || (semanticAllowAnchoredOverride && isCatchall);
  const standardOverride =
    !noSemanticOverride && !staticIsNew && notHardAnchored && (!currentHit || currentSim < semanticThresh) && topHit && topHit.sim >= semanticThresh && topHit.sim >= currentSim + semanticMargin;

  const canOverride = strongSemanticOverride || standardOverride;
  const overrideKind = strongSemanticOverride ? "strong" : standardOverride ? "standard" : "none";

  logSemantic(
    `compare ${item.name}: static dest=${currentRel}` +
      ` (${currentHit ? `sim=${currentSim.toFixed(4)}` : "not in candidates"})` +
      `, new=${staticIsNew ? "yes" : "no"}` +
      `, anchored=${anchoredReasons.length ? "yes" : "no"}` +
      `, catchall=${isCatchall ? "yes" : "no"}` +
      `, hardAnchored=${hardAnchored ? "yes" : "no"}` +
      `, threshold=${semanticThresh.toFixed(2)}, margin=${semanticMargin.toFixed(2)}` +
      `, strongThresh=${semanticStrongThresh.toFixed(2)}, strongMargin=${semanticStrongMargin.toFixed(2)}` +
      `, best=${topHit.path} (${topHit.sim.toFixed(4)}), canOverride=${canOverride ? overrideKind : "no"}`,
  );

  if(canOverride) {
    const targetRel = topHit.path.replace(/\.js$/, "");
    const targetAbs = path.join(normRoot, targetRel + ".js");

    if(fs.existsSync(targetAbs)) {
      logSemantic(`override ${item.name} [${overrideKind}]: ${currentRel} -> ${targetRel}` + ` (top ${topHit.sim.toFixed(4)} vs current ${currentSim.toFixed(4)})`);
      item.classification = {
        ...item.classification,
        destFile: targetAbs,
        destDir: path.dirname(targetAbs),
        isNewFile: false,
        label: `${targetRel} (sem)`,
        semantic: {
          sim: topHit.sim,
          currentSim,
          top: rows.slice(0, 3),
          overriddenFrom: currentRel,
          threshold: semanticThresh,
          margin: semanticMargin,
          kind: overrideKind,
        },
      };
      item.destLabel = item.classification.label;
      return;
    }
  }

  const flagged = currentSim < semanticThresh && !staticIsNew;
  logSemantic(`keep ${item.name}: ${currentRel}` + ` (${staticIsNew ? "new file" : flagged ? "LOW" : "ok"} sim=${currentSim.toFixed(4)})`);

  item.classification = {
    ...item.classification,
    semantic: {
      sim: currentSim,
      flagged,
      top: rows.slice(0, 3),
      threshold: semanticThresh,
      margin: semanticMargin,
    },
  };
}

async function applySemanticClassification(item) {
  const rows = await querySemanticAsync(item);
  if(!rows || !rows.length) {
    logSemantic(`decision ${item.name}: no semantic candidates (kept static ${item.destLabel})`);
    return;
  }
  applySemanticRows(item, rows);
}

/* ---------------------------------------------------------------------------
   Lazy semantic classification (TUI on-demand) — serialized queue
   --------------------------------------------------------------------------- */
const semanticApplied = new Set();
const semanticStatus = new Map();

const semanticQueue = [];
let semanticQueueRunning = false;

function semanticStatusOf(item) {
  if(!useSemantic) return "off";
  if(semanticStatus.has(item)) return semanticStatus.get(item);
  return "pending";
}

async function drainSemanticQueue() {
  if(semanticQueueRunning) return;
  semanticQueueRunning = true;

  while(semanticQueue.length > 0) {
    const item = semanticQueue.shift();
    if(!item || semanticApplied.has(item)) continue;

    semanticApplied.add(item);
    semanticStatus.set(item, "running");
    scheduleRenderTui?.();

    try {
      const rows = await querySemanticAsync(item);
      applySemanticRows(item, rows);
      semanticStatus.set(item, "done");
    } catch(err) {
      semanticStatus.set(item, "error");
      logSemantic(`lazy semantic failed for ${item.name}: ${err.message?.split("\n")[0] ?? err}`);
    }
    scheduleRenderTui?.();
  }

  semanticQueueRunning = false;
}

function ensureSemanticForItem(item) {
  if(!useSemantic) return;
  if(semanticApplied.has(item)) return;
  if(semanticStatus.get(item) === "running" || semanticStatus.get(item) === "queued") return;

  semanticStatus.set(item, "queued");
  semanticQueue.push(item);
  scheduleRenderTui?.();

  drainSemanticQueue();
}

/* ---------------------------------------------------------------------------
   Layer check: a destination must not make lib/ directories import each other
   in a circle, nor pull the UI (tui/) into a lower layer
   --------------------------------------------------------------------------- */
const LAYER_UI_DIR = "tui";

const dirImports = new Map(); /* lib dir -> Set of lib dirs it imports */
for(const e of libIndex) {
  for(const spec of e.imports) {
    if(!spec.startsWith(".")) continue;
    const target = path.relative(effectiveLibRoot, path.resolve(path.dirname(e.file), spec)).replace(/\.js$/, "");
    if(target.startsWith("..")) continue;
    const td = target.includes("/") ? target.slice(0, target.lastIndexOf("/")) : "";
    if(td === e.dir) continue;
    if(!dirImports.has(e.dir)) dirImports.set(e.dir, new Set());
    dirImports.get(e.dir).add(td);
  }
}

function dirReaches(from, to, seen = new Set()) {
  if(from === to) return true;
  if(seen.has(from)) return false;
  seen.add(from);
  for(const n of dirImports.get(from) ?? []) if(dirReaches(n, to, seen)) return true;
  return false;
}

/* lib dirs the item's imports come from (paths are relative to the source file) */
function importedLibDirs(importNames) {
  const dirs = new Set();
  for(const stmt of ast.body) {
    if(stmt.type !== "ImportDeclaration" || !stmt.source?.value?.startsWith(".")) continue;
    if(!stmt.specifiers.some(sp => importNames.has(sp.local?.name))) continue;
    const target = path.relative(effectiveLibRoot, path.resolve(path.dirname(file), stmt.source.value)).replace(/\.js$/, "");
    if(target.startsWith("..")) continue;
    dirs.add(target.includes("/") ? target.slice(0, target.lastIndexOf("/")) : "");
  }
  return dirs;
}

/* share of migratable items whose text uses a name imported from spec */
const popularityCache = new Map();
function importPopularity(spec) {
  if(popularityCache.has(spec)) return popularityCache.get(spec);
  const names = [];
  for(const stmt of ast.body) if(stmt.type === "ImportDeclaration" && stmt.source?.value === spec) for(const sp of stmt.specifiers) if(sp.local?.name) names.push(sp.local.name);
  const re = names.length ? new RegExp(`\\b(${names.join("|")})\\b`) : null;
  const n = re ? migratableItems.filter(it => re.test(source.slice(it.start, it.end))).length : 0;
  const pop = migratableItems.length ? n / migratableItems.length : 0;
  popularityCache.set(spec, pop);
  return pop;
}

/* returns why the entry's dir may not take an item importing from itemDirs, or "" */
function layerViolation(entry, itemDirs) {
  for(const d of itemDirs) {
    if(d === entry.dir) continue;
    if(d === LAYER_UI_DIR && entry.dir !== LAYER_UI_DIR && !dirImports.get(entry.dir)?.has(LAYER_UI_DIR)) return `${entry.dir || "."} would import ${d}`;
    if(layerCycles && dirReaches(d, entry.dir)) return `${d} already imports ${entry.dir || "."}`;
  }
  return "";
}

/* ---------------------------------------------------------------------------
   Classification into lib/
   --------------------------------------------------------------------------- */
let lastRanked = [];
function classifyDestination(item, deps) {
  const c = classifyDestinationInner(item, deps);
  const own = item.rawName || item.name;
  c.ranked = lastRanked;
  c.dupExport = libIndex.filter(e => e.exported.includes(own)).map(e => e.rel);
  c.privateCopy = libIndex.filter(e => !e.exported.includes(own) && e.names.includes(own)).map(e => e.rel);
  return c;
}

function classifyDestinationInner(item, deps) {
  const fnTokens = new Set(tokenize(item.name));
  walkAst(item.node, n => {
    if(!n || typeof n !== "object") return;
    if(n.type === "Identifier" && n.name) for(const t of tokenize(n.name)) fnTokens.add(t);
    if(n.type === "Literal" && typeof n.value === "string") for(const t of tokenize(n.value)) fnTokens.add(t);
  });

  const fnImports = new Map();
  for(const stmt of ast.body) {
    if(stmt.type !== "ImportDeclaration" || !stmt.source?.value) continue;
    for(const s of stmt.specifiers) {
      const local = s.local?.name;
      if(!local) continue;
      if(!(deps.imports.has(local) || deps.topDeps.has(local) || fnTokens.has(local))) continue;
      const spec = stmt.source.value;
      const cleaned = spec.replace(/^\.\.?\//, "").replace(/\.js$/, "");
      fnImports.set(cleaned, spec);
    }
  }

  const itemDirs = importedLibDirs(deps.imports);
  const itemIdents = new Set();
  walkAst(item.node, n => {
    if(n?.type === "Identifier" && n.name.length >= 4) itemIdents.add(n.name);
    if(n?.type === "Literal" && n.regex?.pattern) for(const t of tokenize(n.regex.pattern)) if(t.length >= 4) itemIdents.add(`re:${t}`);
  });
  const itemImportIds = new Set();
  for(const nm of deps.imports) {
    const sp = importOriginByLocal.get(nm);
    if(sp) itemImportIds.add(sp.startsWith(".") ? path.resolve(path.dirname(file), sp).replace(/\.js$/, "") : sp);
  }
  /* an import many functions use (loadFile, runCommand) anchors weakly */
  const anchorWeight = spec => (importPopularity(spec) > 0.08 ? 0.4 : 1);

  const importAnchoredEntries = (() => {
    if(fnImports.size === 0) return [];
    const hits = [];
    for(const entry of libIndex) {
      if(CATCHALL_FILES.has(entry.base.toLowerCase())) continue;
      if(layerViolation(entry, itemDirs)) continue;
      for(const [impRel, spec] of fnImports) {
        const inDir = entry.dir && (impRel === entry.dir || impRel.startsWith(entry.dir + "/") || entry.dir.endsWith(impRel));
        const inFile = entry.rel === impRel || entry.base === path.basename(impRel);
        if(inDir || inFile) {
          hits.push({ entry, score: Math.round((inFile ? 60 : 35) * anchorWeight(spec)), reason: `import-origin:${spec}` });
        }
      }
    }
    return hits;
  })();

  const scored = libIndex
    .map(entry => {
      let score = 0;
      const reasons = [];
      if(entry.exported.includes(item.rawName || item.name)) {
        score += 100;
        reasons.push("exact export");
      } else if(entry.names.includes(item.rawName || item.name)) {
        reasons.push("private copy");
      }
      for(const [impRel, spec] of fnImports) {
        const inDir = entry.dir && (impRel === entry.dir || impRel.startsWith(entry.dir + "/") || entry.dir.endsWith(impRel));
        const inFile = entry.rel === impRel || entry.base === path.basename(impRel);
        if(inFile) {
          score += 60;
          reasons.push(`imp-file:${spec}`);
        } else if(inDir) {
          score += 35;
          reasons.push(`imp-dir:${spec}`);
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
        reasons.push(`exp:${expHits.join(",")}`);
      }
      /* the file banner says what the file is for: shared words count */
      const bannerHits = [...fnTokens].filter(t => entry.bannerTokens.has(t) && !entry.exportTokens.has(t));
      if(bannerHits.length) {
        score += Math.min(5, bannerHits.length) * 2;
        reasons.push(`banner:${bannerHits.slice(0, 5).join(",")}`);
      }
      /* cohesion: words and regexes the file's code already uses */
      let cohesion = 0;
      const shared = [];
      for(const t of itemIdents) {
        const r = rarity(identDf.get(t), libIndex.length);
        if(r > 0 && entry.idents.has(t)) {
          cohesion += r;
          shared.push(t);
        }
      }
      if(cohesion > 0) {
        score += Math.min(40, Math.round((cohesion * 1.5) / Math.max(1, Math.sqrt(entry.idents.size / 60))));
        reasons.push(`cohesion:${shared.slice(0, 4).join(",")}`);
      }
      /* the file already imports what the function needs */
      let impFit = 0;
      const impShared = [];
      for(const id of itemImportIds) {
        if(entry.importIds.has(id)) {
          impFit += rarity(importDf.get(id), libIndex.length) + 0.5;
          impShared.push(path.basename(id));
        }
      }
      if(impFit > 0) {
        score += Math.min(18, Math.round(impFit * 3));
        reasons.push(`imports:${impShared.join(",")}`);
      }
      const bad = layerViolation(entry, itemDirs);
      if(bad) {
        score = -1000;
        reasons.push(`layer:${bad}`);
      }
      return { ...entry, score, reasons };
    })
    .sort((a, b) => b.score - a.score);
  lastRanked = scored.slice(0, 15).map(e => ({ rel: e.rel, score: e.score }));

  let best = null;
  if(importAnchoredEntries.length) {
    importAnchoredEntries.sort((a, b) => b.score - a.score);
    const top = importAnchoredEntries[0].entry;
    best = { ...top, score: Math.max(top.score ?? 0, importAnchoredEntries[0].score), reasons: [importAnchoredEntries[0].reason] };
  } else {
    best = scored[0];
  }

  if(best && best.score >= classThresh) {
    return {
      destFile: best.file,
      destDir: best.dir || ".",
      isNewFile: false,
      score: best.score,
      reasons: best.reasons,
      label: `${best.rel || best.file} (ex)`,
    };
  }

  /* an existing file that nearly fits beats a new file */
  if(best && !importAnchoredEntries.length && best.score >= classThresh * existingMargin) {
    return {
      destFile: best.file,
      destDir: best.dir || ".",
      isNewFile: false,
      score: best.score,
      reasons: [...(best.reasons ?? []), "prefer-existing"],
      label: `${best.rel || best.file} (ex)`,
    };
  }

  let chosenDir = "";
  if(importAnchoredEntries.length) {
    chosenDir = importAnchoredEntries[0].entry.dir || "";
  } else if(best?.dir) {
    chosenDir = best.dir;
  }
  if(!chosenDir && libIndex.length > 0) {
    const withDir = libIndex.find(e => e.dir);
    chosenDir = withDir ? withDir.dir : "";
  }

  const kebab = `${toKebab(item.rawName || item.name)}.js`;
  const rawRel = chosenDir ? `${chosenDir}/${kebab}` : kebab;
  const coarseRel = coarsenNewFileRel(rawRel, item.rawName || item.name);
  const existingCoarse = libIndex.find(e => e.rel === coarseRel.replace(/\.js$/, ""));

  if(existingCoarse) {
    return {
      destFile: existingCoarse.file,
      destDir: existingCoarse.dir || ".",
      isNewFile: false,
      score: best?.score ?? 0,
      reasons: [...(best?.reasons ?? []), `coarse-hit:${coarseRel}`],
      label: `${existingCoarse.rel} (ex)`,
    };
  }

  const newFile = path.join(effectiveLibRoot, coarseRel);
  return {
    destFile: newFile,
    destDir: path.dirname(coarseRel) === "." ? "." : path.dirname(coarseRel),
    isNewFile: true,
    score: best?.score ?? 0,
    reasons: best?.reasons ?? [],
    label: `+${coarseRel}`,
  };
}

/* ---------------------------------------------------------------------------
   Caller-based destination bias
   --------------------------------------------------------------------------- */
function computeCallerVotes(item, enrichedByName, enrichedByNode) {
  const calls = callSitesByName.get(item.rawName || item.name) ?? [];
  const votes = new Map();
  const details = new Map();
  const sourceAbs = path.resolve(file);

  for(const cs of calls) {
    const callerItem = cs.enclosingFn ? enrichedByNode.get(cs.enclosingFn) : null;
    const dest = callerItem ? callerItem.classification.destFile : sourceAbs;
    votes.set(dest, (votes.get(dest) || 0) + 1);
    if(!details.has(dest)) details.set(dest, new Set());
    details.get(dest).add(callerItem ? callerItem.name : "<top-level>");
  }

  return { votes, details, callerCount: calls.length };
}

const UI_PATTERN = /\\x1b|\\u001b|\\e\[|console\.(log|error)|stdout|stderr|isatty|columns|spinner|render|paint|cursor/i;
function isUiSpecific(item) {
  return UI_PATTERN.test(source.slice(item.start, item.end));
}

function pickCallerDestination(item, enrichedByName, enrichedByNode) {
  const { votes, details, callerCount } = computeCallerVotes(item, enrichedByName, enrichedByNode);

  if(callerCount === 0 || callerCount > callerBiasThresh) return null;

  let bestDest = null;
  let bestCount = 0;
  for(const [dest, count] of votes) {
    if(count > bestCount) {
      bestCount = count;
      bestDest = dest;
    }
  }

  const sourceAbs = path.resolve(file);
  if(!bestDest || bestDest === sourceAbs) return null;
  if(bestCount < 2) return null;
  /* a pure helper does not follow its callers into the UI dir */
  if(path.relative(effectiveLibRoot, bestDest).startsWith(`${LAYER_UI_DIR}/`) && !isUiSpecific(item)) return null;
  if(bestCount <= (votes.get(sourceAbs) || 0)) return null;

  const callerNames = [...(details.get(bestDest) || [])];
  return {
    destFile: bestDest,
    callerCount,
    voteCount: bestCount,
    totalVotes: callerCount,
    callerNames,
  };
}

/* ---------------------------------------------------------------------------
   Dependency & closure lifting analysis
   --------------------------------------------------------------------------- */
function analyzeDeps(item) {
  const node = item.node;
  const locals = collectLocals(node);
  const { refs, writes } = collectIdentifierUsage(node);

  const imports = new Set();
  const globals = new Set();
  const closures = new Map();
  const topDeps = new Set();
  const referencedOneliners = new Set();

  for(const refName of refs) {
    if(oneLineArrowsByName.has(refName)) {
      const arrowObj = oneLineArrowsByName.get(refName);
      if(arrowObj && arrowObj.node !== item.node) referencedOneliners.add(arrowObj);
    }
  }

  const calls = callSitesByName.get(item.rawName || item.name) ?? [];

  for(const name of refs) {
    if(locals.has(name)) continue;
    if(importLocalNames.has(name)) {
      imports.add(name);
      continue;
    }

    let closureHit = null;
    for(let i = item.ancestorFns.length - 1; i >= 0; i--) {
      const anc = item.ancestorFns[i];
      const ancParams = new Set();
      for(const p of anc.params || []) collectPatternNames(p, ancParams);
      if(ancParams.has(name)) {
        closureHit = { ancestor: anc, declNode: null, kind: "param" };
        break;
      }

      const bodyStmts = anc.body?.body ?? [];
      for(const stmt of bodyStmts) {
        if(stmt.start <= item.node.start && stmt.end >= item.node.end) continue;
        if(stmt === item.node) continue;
        const bound = new Set();
        if(stmt.type === "VariableDeclaration") for(const d of stmt.declarations) collectPatternNames(d.id, bound);
        else if((stmt.type === "FunctionDeclaration" || stmt.type === "ClassDeclaration") && stmt.id?.name) bound.add(stmt.id.name);
        if(bound.has(name)) {
          closureHit = { ancestor: anc, declNode: stmt, kind: stmt.type === "VariableDeclaration" ? "var" : "decl" };
          break;
        }
      }
      if(closureHit) break;
    }

    if(closureHit) {
      const mutatedInFn = writes.has(name);
      const mutatedInFile = fileWrites.has(name);
      const inScopeAtCalls =
        calls.length > 0 &&
        calls.every(cs => {
          if(!cs.enclosingFn) return false;
          const csLocals = collectLocals(cs.enclosingFn);
          if(csLocals.has(name)) return true;
          let cur = cs.enclosingFn;
          while(cur) {
            if(cur === closureHit.ancestor) return true;
            const pIdx = item.ancestorFns.indexOf(cur);
            cur = pIdx > 0 ? item.ancestorFns[pIdx - 1] : null;
          }
          return false;
        });

      const declNode = closureHit.declNode;
      const isFunctionScoped = closureHit.ancestor && closureHit.ancestor.type !== "Program";

      const localFunctionBinding = (() => {
        if(!declNode) return null;
        if(declNode.type === "VariableDeclaration") {
          for(const d of declNode.declarations) {
            const names = collectPatternNames(d.id);
            if(!names.has(name)) continue;
            if(d.init && (d.init.type === "ArrowFunctionExpression" || d.init.type === "FunctionExpression")) return { kind: "var-fn", reassigned: false };
          }
          return null;
        }
        if(declNode.type === "FunctionDeclaration") {
          if(declNode.id?.name === name) return { kind: "fn-decl", reassigned: false };
        }
        return null;
      })();

      const isLocalFunction = !!(localFunctionBinding && isFunctionScoped);
      const isReassigned = mutatedInFn || mutatedInFile;

      let strategy = "arg";
      let reason = "read-only closure available at call sites -> clean parameter";

      if(isLocalFunction && !isReassigned) {
        strategy = "helper";
        reason = "function-scoped local helper (arrow/fn) -> convert to normal fn on move, not reassigned (never export as state)";
      } else if(isLocalFunction && isReassigned) {
        strategy = "state";
        reason = "function-scoped local helper is reassigned -> export let (mutable binding)";
      } else if(mutatedInFn || mutatedInFile) {
        strategy = "state";
        reason = mutatedInFn ? "mutated inside function -> needs shared state export" : "mutated outside function -> shared mutable state across scopes";
      } else if(!inScopeAtCalls) {
        strategy = "state";
        reason = calls.length === 0 ? "no local call sites with var in scope -> export as state" : "not in scope at all call sites -> export as state";

        const isParamOfImmediateAncestor = closureHit.kind === "param" && closureHit.ancestor && closureHit.ancestor === item.ancestorFns[item.ancestorFns.length - 1];
        if(isParamOfImmediateAncestor && !isReassigned) {
          strategy = "arg";
          reason = "enclosing function parameter -> pass as arg";
        }
      } else if(refs.size > 0 && item.kind === "fn" && (item.node.params?.length ?? 0) >= 4) {
        strategy = "state";
        reason = "function already has many parameters -> export as state";
      }

      closures.set(name, {
        ...closureHit,
        isOneLineArrow: oneLineArrowsByName.has(name),
        isFunction: !!localFunctionBinding || closureHit.kind === "decl",
        mutatedInFn,
        mutatedInFile,
        inScopeAtCalls,
        strategy,
        reason,
        declScope: declScopeLabel(item, closureHit),
      });
      continue;
    }

    if(GLOBALS.has(name)) {
      globals.add(name);
      continue;
    }
    if(topLevelBound.has(name)) {
      topDeps.add(name);
      continue;
    }

    globals.add(name);
  }

  return { imports, globals, closures, topDeps, referencedOneliners };
}

function duplicationCost(item, deps) {
  let cost = 0;
  cost += deps.imports.size * 1;
  for(const name of deps.topDeps) {
    const node = topLevelDeclNodes.get(name);
    if(node) cost += nodeSpan(node).span;
    else cost += 5;
  }
  let stateClosures = 0;
  for(const [, info] of deps.closures) if(info.strategy === "state") stateClosures++;
  cost += stateClosures * 1;
  return cost;
}

/* ---------------------------------------------------------------------------
   Enrich migratable items
   --------------------------------------------------------------------------- */
const enriched = [];

for(const it of migratableItems) {
  if(isMainLocalUnownedArrow(it)) continue;
  if(parentFilter && it.parent !== parentFilter) continue;
  if(kind === "fn" && it.kind !== "fn") continue;
  if(kind === "class" && it.kind !== "class") continue;
  if(!matchesGrep(it.name)) continue;
  if(matchesExclude(it)) continue;
  if(it.span < minLines || it.span > maxLines) continue;

  const deps = analyzeDeps(it);
  const { nestedCount, nestedLines } = countNestedSpans(it);
  const dupCost = duplicationCost(it, deps);
  const classification = classifyDestination(it, deps);

  const argClosures = [...deps.closures.entries()].filter(([, c]) => c.strategy === "arg").map(([k]) => k);
  const stateClosures = [...deps.closures.entries()].filter(([, c]) => c.strategy === "state").map(([k]) => k);
  const helperClosures = [...deps.closures.entries()].filter(([, c]) => c.strategy === "helper").map(([k]) => k);
  const hasAnyMutation = [...deps.closures.values()].some(c => c.mutatedInFn || c.mutatedInFile);

  const liftsToPureFn = deps.closures.size === 1 && argClosures.length === 1 && !hasAnyMutation && deps.topDeps.size === 0 && deps.imports.size === 0;

  const leverage = it.span;
  const net = leverage - dupCost;

  let closureFriction = 0;
  if(liftsToPureFn) {
    closureFriction = 1;
  } else {
    for(const [, info] of deps.closures) {
      if(info.strategy === "arg") closureFriction += info.mutatedInFn ? 6 : 2.5;
      else if(info.strategy === "helper") closureFriction += 1.5;
      else closureFriction += 5;
    }
    if(deps.closures.size >= 3) closureFriction += (deps.closures.size - 2) * 3;
  }

  const friction = closureFriction + deps.imports.size * 2 + deps.topDeps.size * 2 + deps.globals.size * 0.5 + (nestedCount > 0 ? 10 + nestedCount * 2 : 0);

  const existingDestDelta = classification.isNewFile ? 10 : -15;
  const callSiteCount = callSitesByName.get(it.rawName || it.name)?.length ?? 0;
  const argEditCost = argClosures.length * Math.max(1, callSiteCount) * 1.5;
  const netReductionCredit = net > 0 ? Math.min(12, net * 0.25) : 0;

  const cost = Math.max(0.5, friction + argEditCost + existingDestDelta - netReductionCredit);

  const effectiveFriction = Math.max(0.5, friction);
  const gain = net / effectiveFriction;
  const score = net / (1 + friction / 10);

  const liftSummary = deps.closures.size === 0 ? "none" : [...argClosures.map(n => `${n}->arg`), ...helperClosures.map(n => `${n}->helper`), ...stateClosures.map(n => `${n}->state`)].join(", ");

  const itemObj = {
    ...it,
    deps,
    nestedCount,
    nestedLines,
    dupCost,
    leverage,
    net,
    friction,
    cost,
    gain,
    score,
    liftsToPureFn,
    argClosures,
    helperClosures,
    stateClosures,
    liftSummary,
    classification,
    destLabel: classification.label,
    importCount: deps.imports.size,
    globalCount: deps.globals.size,
    closureCount: deps.closures.size,
    topDepCount: deps.topDeps.size,
    /* decls of this file it needs: top-level names + enclosing-scope bindings */
    blockers: deps.topDeps.size + deps.closures.size,
  };

  const isEntrypoint = it.name === "main" || it.rawName === "main" || (it.kind === "fn" && it.parent === null && /^main$|^run$|^cli$/.test(it.rawName || ""));
  itemObj.isEntrypoint = isEntrypoint;

  itemObj.segment = classifySegment(itemObj);
  enriched.push(itemObj);
}

for(const it of enriched) {
  it.hasNestedMigratableChildren = enriched.some(o => o !== it && o.start >= it.start && o.end <= it.end && o.depth > it.depth);
}

/* ---------------------------------------------------------------------------
   Second-pass destination bias from callers
   --------------------------------------------------------------------------- */
const enrichedByName = new Map();
const enrichedByNode = new Map();
for(const it of enriched) {
  enrichedByName.set(it.name, it);
  if(it.rawName) enrichedByName.set(it.rawName, it);
  enrichedByNode.set(it.node, it);
  if(it.wrapNode) enrichedByNode.set(it.wrapNode, it);
}

const MAX_BIAS_ROUNDS = 3;
let biasChanges = 0;

for(let round = 0; round < MAX_BIAS_ROUNDS; round++) {
  let changed = 0;
  for(const it of enriched) {
    const pick = pickCallerDestination(it, enrichedByName, enrichedByNode);
    if(!pick) continue;
    if(pick.destFile === it.classification.destFile) continue;

    if(it.classification.reasons?.some(r => r.startsWith("import-origin:") || r.startsWith("imp-file:") || r.startsWith("imp-dir:"))) continue;

    const currentIsNew = it.classification.isNewFile;
    const callerIsExisting = libIndex.some(e => path.resolve(e.file) === path.resolve(pick.destFile));
    const alreadyTargeted = enriched.some(o => o !== it && o.classification.destFile === pick.destFile);

    if(!currentIsNew && !callerIsExisting && !alreadyTargeted) continue;

    const relLib = (() => {
      const normRoot = effectiveLibRoot.replace(/\/+$/, "");
      const p = pick.destFile;
      const rel = p.startsWith(normRoot + "/") ? p.slice(normRoot.length + 1).replace(/\.js$/, "") : p;
      return rel;
    })();
    const newLabel = callerIsExisting ? `${relLib} (ex)` : `+${relLib}.js`;

    it.classification = {
      ...it.classification,
      destFile: pick.destFile,
      destDir: path.dirname(pick.destFile),
      isNewFile: !callerIsExisting,
      label: newLabel,
      bias: {
        reason: `caller majority (${pick.voteCount}/${pick.totalVotes})`,
        callers: pick.callerNames,
      },
    };
    it.destLabel = newLabel;
    it.cost = Math.max(0.5, it.cost + (callerIsExisting ? -4 : 4));
    changed++;
  }
  biasChanges += changed;
  if(changed === 0) break;
}

/* pinned destinations: ground truth, applied after every other pass */
/* no prototype: a function named toString or constructor has no entry */
function readDestMap() {
  const map = Object.create(null);
  if(noDestMap) return map;
  const f = destMapFile ?? "tools/dest-map.json";
  if(!fs.existsSync(f)) {
    if(destMapFile) {
      console.error(`dest-map: not found: ${f}`);
      process.exit(1);
    }
    return map;
  }
  return Object.assign(map, JSON.parse(fs.readFileSync(f, "utf8")));
}
const destMapPreview = readDestMap();

/* ---------------------------------------------------------------------------
   Semantic refinement pass (after caller bias)
   --------------------------------------------------------------------------- */
if(useSemantic) {
  if(!fs.existsSync(semanticIndex)) {
    console.error(`semantic: index not found: ${semanticIndex}`);
    process.exit(1);
  }
  if(!fs.existsSync(semanticScript)) {
    console.error(`semantic: query script not found: ${semanticScript}`);
    process.exit(1);
  }
  if(!fs.existsSync(semanticModel)) {
    console.error(`semantic: model dir not found: ${semanticModel}`);
    process.exit(1);
  }
  logSemantic(`index=${semanticIndex}`);
  logSemantic(`script=${semanticScript}`);
  logSemantic(`model=${semanticModel}`);
  logSemantic(`thresh=${semanticThresh} top=${semanticTop} margin=${semanticMargin} strongThresh=${semanticStrongThresh} strongMargin=${semanticStrongMargin} qjsm=${semanticQjsm}`);
  if(!tui) {
    /* --check-map only needs the pinned ones */
    for(const it of enriched) if(!checkMap || destMapPreview[it.rawName || it.name]) await applySemanticClassification(it);
  }
}

/* pinned destinations: ground truth, applied after every other pass */
const destMap = destMapPreview;


function applyDestMap(it) {
  const rel = destMap[it.rawName || it.name] ?? destMap[it.name];
  if(!rel) return;
  const abs = path.resolve(rel);
  const entry = libIndex.find(e => path.resolve(e.file) === abs);
  const libRel = path.relative(effectiveLibRoot, abs).replace(/\.js$/, "");
  it.classification = {
    ...it.classification,
    destFile: abs,
    destDir: path.dirname(abs),
    isNewFile: !entry && !fs.existsSync(abs),
    label: entry || fs.existsSync(abs) ? `${libRel} (ex)` : `+${libRel}.js`,
    pinned: true,
  };
  it.destLabel = it.classification.label;
}
if(checkMap) {
  let hit = 0;
  let total = 0;
  for(const it of enriched) {
    const want = destMap[it.rawName || it.name];
    if(!want) continue;
    total++;
    const got = path.relative(process.cwd(), it.classification.destFile);
    if(got === want) hit++;
    else if(process.env.CHECK_DEBUG) {
      const w = libIndex.find(e => path.relative(process.cwd(), e.file) === want);
      console.log(`${(it.rawName || it.name).padEnd(20)} pick ${it.classification.score} [${(it.classification.reasons ?? []).join(" ")}] want-file exists=${!!w}`);
    } else console.log(`miss ${(it.rawName || it.name).padEnd(20)} want ${want.padEnd(34)} got ${got}${it.classification.isNewFile ? " (new)" : ""}`);
  }
  console.log(`${hit}/${total} picks match the map`);
  process.exit(0);
}
for(const it of enriched) applyDestMap(it);

reconcileNewFileTargets(enriched);

/* ---------------------------------------------------------------------------
   Intra-file dependency graph between migratable items
   --------------------------------------------------------------------------- */
const itemByName = new Map();
const itemByRawName = new Map();
for(const it of enriched) {
  itemByName.set(it.name, it);
  if(it.rawName) itemByRawName.set(it.rawName, it);
}

function directDepsOf(item) {
  const out = new Set();
  for(const name of item.deps.topDeps) {
    const target = itemByRawName.get(name) ?? itemByName.get(name);
    if(target && target !== item) out.add(target);
  }
  return out;
}

const depsGraph = new Map();
for(const it of enriched) depsGraph.set(it, directDepsOf(it));

function dependentsOf(item) {
  const out = [];
  for(const [k, deps] of depsGraph) if(deps.has(item)) out.push(k);
  return out;
}

/* imp / top / fun dependency breakdown for the table columns.
imp = imported bindings, top = top-level decls of this file,
fun = other local/global functions: closure-over-fn bindings (helpers,
one-line arrows, fn/class decls in ancestor scopes), in-file migratable
fn deps, and non-host global callees. fun intentionally may overlap top
(a top-level function dep counts in both). */
function funDepNames(it) {
  const names = new Set();
  for(const d of depsGraph.get(it) ?? []) names.add(d.name);
  for(const a of it.deps.referencedOneliners) names.add(a.name);
  for(const [n, info] of it.deps.closures) {
    if(info.isFunction || info.isOneLineArrow) names.add(n);
  }
  for(const g of it.deps.globals) {
    if(GLOBALS.has(g)) continue;
    if(callSitesByName.has(g) || itemByRawName.has(g) || itemByName.has(g)) names.add(g);
  }
  names.delete(it.name);
  if(it.rawName) names.delete(it.rawName);
  return names;
}
/* ---------------------------------------------------------------------------
   Group similar functions by shared closure vars & shared destination
   --------------------------------------------------------------------------- */
const closureToItems = new Map();
for(const it of enriched) {
  for(const cName of it.deps.closures.keys()) {
    if(!closureToItems.has(cName)) closureToItems.set(cName, []);
    closureToItems.get(cName).push(it);
  }
}

const similarityClusters = [];
{
  const visited = new Set();
  for(const it of enriched) {
    if(visited.has(it.name)) continue;
    const sharedClosurePeers = new Set();
    for(const cName of it.deps.closures.keys()) {
      for(const peer of closureToItems.get(cName) ?? []) if(peer.name !== it.name) sharedClosurePeers.add(peer);
    }
    const sameDestPeers = enriched.filter(o => o.name !== it.name && o.classification.destFile === it.classification.destFile);

    const groupMembers = [it, ...sharedClosurePeers];
    if(groupMembers.length >= 2) {
      for(const m of groupMembers) visited.add(m.name);
      const commonClosures = [...new Set(groupMembers.flatMap(m => [...m.deps.closures.keys()]))];
      similarityClusters.push({
        key: commonClosures.slice(0, 3).join("+") || it.destLabel,
        members: groupMembers.map(m => m.name),
        closures: commonClosures,
        dest: it.destLabel,
        type: "shared-closure",
      });
    } else if(sameDestPeers.length >= 1) {
      const destGroup = [it, ...sameDestPeers];
      for(const m of destGroup) visited.add(m.name);
      similarityClusters.push({
        key: it.destLabel,
        members: destGroup.map(m => m.name),
        closures: [],
        dest: it.destLabel,
        type: "shared-dest",
      });
    }
  }
}

const clusterByMember = new Map();
for(const cl of similarityClusters) for(const m of cl.members) if(!clusterByMember.has(m)) clusterByMember.set(m, cl.key);
for(const it of enriched) it.clusterKey = clusterByMember.get(it.name) ?? "-";

/* ---------------------------------------------------------------------------
   Curation & sorting
   --------------------------------------------------------------------------- */
const totalExtractable = enriched.reduce((s, it) => s + it.span, 0);

let shown = [...enriched];

const comparator = (a, b) => {
  if(sortBy === "name") return a.name.localeCompare(b.name);
  if(sortBy === "lines") return b.span - a.span;
  if(sortBy === "hardness") return a.friction - b.friction;
  if(sortBy === "score") return b.score - a.score;
  if(sortBy === "net") return b.net - a.net || a.cost - b.cost;
  if(sortBy === "gain") return b.gain - a.gain || a.cost - b.cost;
  if(sortBy === "cost") return a.cost - b.cost || b.net - a.net;
  /* free (default): nothing local to migrate first, imports are fine */
  return a.blockers - b.blockers || a.cost - b.cost || b.net - a.net;
};

shown.sort(comparator);

if(!showAll && thresholds.length > 0 && totalExtractable > 0) {
  const maxPct = thresholds[thresholds.length - 1];
  const maxTargetLines = (totalExtractable * maxPct) / 100;
  const curated = [];
  let acc = 0;
  for(const it of shown) {
    if(acc >= maxTargetLines && curated.length > 0) break;
    curated.push(it);
    acc += it.span;
  }
  shown = curated;
}

const usedOneliners = [];
{
  const shownByName = new Set(shown.map(s => s.name));
  for(const arrow of oneLineArrows) {
    const users = [];
    for(const s of shown) {
      if(!shownByName.has(s.name)) continue;
      const usesArrow = [...s.deps.referencedOneliners].some(a => a === arrow);
      if(usesArrow && !users.includes(s.name)) users.push(s.name);
    }
    if(users.length >= 1) usedOneliners.push({ arrow, users });
  }
}

const shownIndex = new Map();
shown.forEach((it, i) => shownIndex.set(it, i + 1));

for(const it of shown) {
  const depsInPlan = [...(depsGraph.get(it) ?? [])]
    .map(d => ({ d, idx: shownIndex.get(d) }))
    .filter(x => x.idx != null)
    .sort((a, b) => b.idx - a.idx);

  if(depsInPlan.length === 0) {
    it.chainRef = null;
  } else {
    const latest = depsInPlan[0];
    it.chainRef = {
      idx: latest.idx,
      immediate: latest.idx === shownIndex.get(it) - 1,
      all: depsInPlan.map(x => x.idx),
    };
  }
}

/* ---------------------------------------------------------------------------
   Migration plan generator
   --------------------------------------------------------------------------- */
const scriptOpts = () => ({ file, smokeTestCmd, commitEach, requireCleanTree, noRollbackOnFailure, smokeEvery, smokeTimeout, specFile: planSpecFile ? path.resolve(planSpecFile) : "" });

function buildMigrationPlan(targetPercent) {
  if(totalExtractable <= 0) return { items: [], coveredLines: 0, targetLines: 0, pct: 0 };
  const targetLines = (totalExtractable * targetPercent) / 100;

  const eligible = enriched.filter(it => {
    if(it.hasNestedMigratableChildren) return false;
    if(it.isEntrypoint || it.name === "main" || it.rawName === "main") return false;
    if(it.blockers > maxBlockers) return false;
    if(it.classification.dupExport?.length && !includeDuplicates) return false; /* the name is exported from lib/ already: dedupe by hand */
    if(onlyExisting) {
      if(it.classification.isNewFile) return false;
      if((it.classification.score ?? 0) < classThresh) return false;
    }
    return true;
  });

  let orderedItems;
  let cyclicItems = [];
  if(planDependencyOrder) {
    const topo = topoOrder(eligible, depsGraph);
    orderedItems = topo.order;
    cyclicItems = topo.leftover;
  } else {
    orderedItems = [...eligible].sort((a, b) => a.blockers - b.blockers || a.cost - b.cost || b.net - a.net);
  }

  const selected = [];
  const selectedSet = new Set();
  let coveredLines = 0;

  for(const it of orderedItems) {
    if(coveredLines >= targetLines) break;
    if(it.net <= 0) continue;
    if(it.hasNestedMigratableChildren) continue;
    if(it.isEntrypoint || it.name === "main" || it.rawName === "main") continue;

    const overlapsChosen = selected.some(s => (it.start >= s.start && it.end <= s.end) || (s.start >= it.start && s.end <= it.end));
    if(overlapsChosen) continue;

    selected.push(it);
    selectedSet.add(it);
    coveredLines += it.span;
  }

  if(planDependencyOrder && cyclicItems.length > 0) {
    for(const it of cyclicItems) {
      if(coveredLines >= targetLines) break;
      if(selectedSet.has(it)) continue;
      if(it.net <= 0) continue;
      if(it.hasNestedMigratableChildren) continue;
      if(it.isEntrypoint || it.name === "main" || it.rawName === "main") continue;

      selected.push(it);
      selectedSet.add(it);
      coveredLines += it.span;
    }
  }

  const stepCount = selected.length;

  const lines = [
    "#!/bin/sh",
    "set -eu",
    "",
    `# Migration plan for ${file} up to ${targetPercent}% of extractable lines (cheapest first, dependency-ordered)`,
    `# Target: ${Math.ceil(targetLines)} / ${totalExtractable} lines | Selected: ${selected.length} items (${coveredLines} lines, ${((100 * coveredLines) / totalExtractable).toFixed(1)}%)`,
    `# Usage: $0 [rollback]`,
    "",
  ];

  if(planDependencyOrder) {
    const cyc = findCycle(selected, depsGraph);
    if(cyc && cyc.length) {
      lines.push(`# WARNING: dependency cycle detected in selected items:`);
      lines.push(`#   ${cyc.map(i => i.name).join(" -> ")}`);
      lines.push(`# Cycle members cannot be migrated independently; expect to move them together.`);
      lines.push("");
    }
  }

  lines.push(...scriptPrologue(scriptOpts(), stepCount));

  selected.forEach((it, i) => {
    const slot = i + 1;
    const shq = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
    /* name:dest so the mover uses the destination graded here */
    const destFile = it.classification?.destFile;
    const spec = destFile ? `${it.rawName || it.name}:${path.relative(process.cwd(), destFile)}` : it.name;
    const args = ["bun", shq(moverScript), shq(file), shq(spec)];
    if(it.argClosures.length > 0) args.push(`--lift-arg=${shq(`${it.name}:${it.argClosures.join(",")}`)}`);
    if(it.helperClosures?.length > 0) args.push(`--lift-helper=${shq(`${it.name}:${it.helperClosures.join(",")}`)}`);
    if(it.stateClosures.length > 0) args.push(`--lift-state=${shq(`${it.name}:${it.stateClosures.join(",")}`)}`);
    args.push("--move");

    lines.push(`# ---- step ${slot}/${stepCount}: ${it.name} ----`);
    lines.push(`#   source: ${file}:${it.startLine}-${it.endLine} (${it.span}L, ${it.kind})`);
    lines.push(`#   dest:   ${it.classification.isNewFile ? "[NEW] " : ""}${it.destLabel}${it.classification.isNewFile ? " (new file)" : " (existing lib file)"}`);
    lines.push(`#   why:    cost=${it.cost.toFixed(1)} gain=${it.gain.toFixed(2)} net=${it.net}${it.classification.bias ? ` | bias: ${it.classification.bias.reason}` : ""}`);

    if(it.classification.semantic) {
      const sm = it.classification.semantic;
      if(sm.overriddenFrom) {
        lines.push(`#   semantic: ${sm.sim.toFixed(3)} (overridden from ${sm.overriddenFrom}; kind=${sm.kind ?? "standard"}; thresh=${sm.threshold})`);
      } else if(sm.flagged) {
        lines.push(`#   semantic: ${sm.sim.toFixed(3)} (LOW — review; thresh=${sm.threshold}; top: ${sm.top.map(t => `${t.path}:${t.sim.toFixed(2)}`).join(", ")})`);
      } else {
        lines.push(`#   semantic: ${sm.sim.toFixed(3)} (thresh=${sm.threshold})`);
      }
      if(sm.top?.length) lines.push(`#   semantic-top: ${sm.top.map(t => `${t.path}=${t.sim.toFixed(4)}`).join(", ")}`);
    }

    lines.push(
      `#   lift:   ${it.liftsToPureFn ? `pure via arg (${it.argClosures[0]})` : it.closureCount ? it.liftSummary : "none"}${it.deps.imports.size ? ` | imports: ${[...it.deps.imports].join(",")}` : ""}${it.deps.topDeps.size ? ` | top-deps: ${[...it.deps.topDeps].join(",")}` : ""}`,
    );

    if(planDependencyOrder) {
      const deps = [...(depsGraph.get(it) ?? [])];
      const moved = deps.filter(d => selectedSet.has(d)).map(d => d.name);
      const left = deps.filter(d => !selectedSet.has(d)).map(d => d.name);
      if(moved.length) lines.push(`#   deps (moved earlier in this plan): ${moved.join(", ")}`);
      if(left.length) lines.push(`#   ! dep stays in source: ${left.join(", ")} (mover must keep/rewrite import)`);
    }

    for(const [cName, cInfo] of it.deps.closures) lines.push(`#   - ${cName}: ${cInfo.strategy} (${cInfo.reason})`);

    let commit = null;
    if(commitEach) {
      const destKind = it.classification.isNewFile ? "new" : "existing";
      const destPath = it.classification.destFile;
      const srcLines = `${it.startLine}-${it.endLine}`;
      const subject = `migrate: ${it.name}  ${path.basename(file)} -> ${it.destLabel}`;

      const bodyParts = [];
      bodyParts.push(`Moved: ${it.name} (${it.span}L, cost ${it.cost.toFixed(1)}, gain ${it.gain.toFixed(2)})`);
      bodyParts.push(`  from ${path.basename(file)}:${srcLines}`);
      bodyParts.push(`  to   ${destPath} (${destKind})`);
      if(it.classification.semantic) {
        const sm = it.classification.semantic;
        const semLine = sm.overriddenFrom ? `semantic ${sm.sim.toFixed(3)} (overridden from ${sm.overriddenFrom})` : `semantic ${sm.sim.toFixed(3)}${sm.flagged ? " (LOW)" : ""}`;
        bodyParts.push(`  ${semLine}`);
      }
      bodyParts.push("");
      if(it.closureCount === 0) {
        bodyParts.push(`Lifted along: none`);
      } else {
        bodyParts.push(`Lifted along:`);
        for(const [cName, cInfo] of it.deps.closures) bodyParts.push(`  - ${cName} (${cInfo.strategy}): ${cInfo.reason}`);
      }
      if(it.deps.imports.size > 0) {
        bodyParts.push("");
        bodyParts.push(`Imports touched: ${[...it.deps.imports].join(", ")}`);
      }
      if(it.deps.topDeps.size > 0) bodyParts.push(`Top-level deps: ${[...it.deps.topDeps].join(", ")}`);

      const bodyText = bodyParts.join("\n");
      commit = { subject, body: bodyText };
    }
    lines.push(...scriptStepBlock(scriptOpts(), slot, stepCount, { name: it.name, destLabel: it.destLabel, destFile: it.classification.destFile, argsLine: args.join(" "), commit }));
  });

  lines.push(`log "Migration complete: $STEP_DONE/${stepCount} steps, ${coveredLines} lines"`);
  if(commitEach) {
    lines.push(`log "Commits made: $MADE_COMMITS (rollback with: $0 rollback)"`);
  } else {
    lines.push(`log "Rollback with: $0 rollback"`);
  }
  lines.push("");

  return {
    items: selected,
    coveredLines,
    targetLines,
    pct: (100 * coveredLines) / totalExtractable,
    script: lines.join("\n"),
  };
}

/* ---------------------------------------------------------------------------
   Human-readable plan summary
   --------------------------------------------------------------------------- */
function renderPlanSummary(plan) {
  const total = plan.items.length;
  outLine("");
  outLine(bold(`Migration plan: ${path.basename(file)} -> ${planPct}% target`));
  if(useSemantic) {
    outLine(`${bold("Semantic:")} index=${semanticIndex} script=${semanticScript} thresh=${semanticThresh} top=${semanticTop}`);
  }
  outLine(
    `${bold("Target:")} ${planPct}% (${Math.ceil(plan.targetLines)}L of ${totalExtractable}L extractable)  ` + `${bold("Selected:")} ${total} items / ${plan.coveredLines}L (${plan.pct.toFixed(1)}%)`,
  );
  outLine(dim("Each step below is executed in order by the generated script."));
  outLine("");

  plan.items.forEach((it, i) => {
    const slot = i + 1;
    const src = `${path.basename(file)}:${it.startLine}-${it.endLine}`;

    outLine(bold(`[${slot}/${total}] `) + accent(it.name) + dim(`  (${it.kind}, ${it.span}L)`) + dim("  ") + src);

    outLine(
      `    ${bold("dest:")} ${it.destLabel}` +
        (it.classification.isNewFile ? ` ${accent("[NEW]")}` : "") +
        `  ${dim("|")}  ${bold("cost:")} ${it.cost.toFixed(1)}` +
        `  ${dim("|")}  ${bold("gain:")} ${it.gain.toFixed(2)}` +
        `  ${dim("|")}  ${bold("net:")} ${it.net}`,
    );

    const reasons = [];
    if(it.classification.bias) {
      reasons.push(`caller majority ${it.classification.bias.reason} [${it.classification.bias.callers.slice(0, 3).join(", ")}${it.classification.bias.callers.length > 3 ? "…" : ""}]`);
    }
    if(it.classification.reasons?.length) reasons.push(`lib-fit: ${it.classification.reasons.slice(0, 3).join(", ")}`);
    if(it.classification.isNewFile) reasons.push("new file");
    else reasons.push("existing lib file");
    outLine(`    ${bold("why:")} ${reasons.join(" · ")}`);

    if(it.classification.semantic) {
      const sm = it.classification.semantic;
      const tag = sm.overriddenFrom ? accent("overridden") : sm.flagged ? accent("LOW") : dim("ok");
      outLine(`    ${bold("semantic:")} ${sm.sim.toFixed(3)} (${tag})  ${dim(sm.top.map(t => `${t.path} ${t.sim.toFixed(2)}`).join(" · "))}`);
    }

    const lifted = [];
    if(it.liftsToPureFn) {
      lifted.push(`pure via arg (${it.argClosures[0]})`);
    } else if(it.closureCount > 0) {
      for(const [cName, cInfo] of it.deps.closures) lifted.push(`${cName} -> ${cInfo.strategy} (${cInfo.reason})`);
    }
    if(it.nestedCount > 0) lifted.push(`${it.nestedCount} nested decl(s) inside`);
    if(it.deps.imports.size > 0) lifted.push(`imports: ${[...it.deps.imports].join(", ")}`);
    if(it.deps.topDeps.size > 0) lifted.push(`top-deps: ${[...it.deps.topDeps].join(", ")}`);

    if(lifted.length) outLine(`    ${bold("lifted along:")} ${lifted.join(" · ")}`);
    else outLine(`    ${bold("lifted along:")} ${dim("none")}`);

    if(planDependencyOrder) {
      const deps = [...(depsGraph.get(it) ?? [])];
      const moved = deps.filter(d => plan.items.includes(d)).map(d => `${d.name}`);
      const left = deps.filter(d => !plan.items.includes(d)).map(d => `${d.name}`);
      if(moved.length) outLine(`    ${bold("deps moved earlier:")} ${moved.join(", ")}`);
      if(left.length) outLine(`    ${bold("deps stay in source:")} ${left.join(", ")}`);
    }

    for(const [cName, cInfo] of it.deps.closures) outLine(`      - ${cName}: ${cInfo.strategy} — ${cInfo.reason}`);
    outLine("");
  });

  if(planDependencyOrder) {
    const cyc = findCycle(plan.items, depsGraph);
    if(cyc && cyc.length) {
      outLine(accent(`WARNING: dependency cycle in selected items: ${cyc.map(i => i.name).join(" -> ")}`));
      outLine(dim("Cycle members cannot be migrated independently; move them together."));
      outLine("");
    }
  }
}

/* ---------------------------------------------------------------------------
   JSON output
   --------------------------------------------------------------------------- */
if((applyJsdoc || applyComment) && !ollamaMode) {
  console.error("--apply-jsdoc and --apply-comment need Ollama (drop --no-ollama)");
  process.exit(1);
}
const commentResults = await commentShown(applyComment ? shown : []);
const ollamaResults = await analyzeShown(explain || asJson || applyJsdoc || ollamaMode === "force" ? shown : []);
if(asJson && !tui) {
  console.log(
    JSON.stringify(
      {
        items: shown.map(it => ({
          name: it.name,
          kind: it.kind,
          depth: it.depth,
          parent: it.parent,
          span: it.span,
          startLine: it.startLine,
          endLine: it.endLine,
          leverage: it.leverage,
          dupCost: it.dupCost,
          net: it.net,
          friction: Number(it.friction.toFixed(2)),
          cost: Number(it.cost.toFixed(2)),
          gain: Number(it.gain.toFixed(2)),
          score: Number(it.score.toFixed(2)),
          segment: it.segment,
          cluster: it.clusterKey,
          ollama: ollamaResults.get(it) ?? undefined,
          destination: it.classification,
          semantic: it.classification.semantic ?? null,
          liftsToPureFn: it.liftsToPureFn,
          argClosures: it.argClosures,
          helperClosures: it.helperClosures,
          stateClosures: it.stateClosures,
          closureDetails: Object.fromEntries(
            [...it.deps.closures.entries()].map(([k, v]) => [
              k,
              {
                strategy: v.strategy,
                mutatedInFn: v.mutatedInFn,
                mutatedInFile: v.mutatedInFile,
                inScopeAtCalls: v.inScopeAtCalls,
                reason: v.reason,
              },
            ]),
          ),
          imports: [...it.deps.imports],
          globals: [...it.deps.globals],
          closures: [...it.deps.closures.keys()],
          topDeps: [...it.deps.topDeps],
          nestedCount: it.nestedCount,
          dependsOn: [...(depsGraph.get(it) ?? [])].map(d => d.name),
          dependents: dependentsOf(it).map(d => d.name),
        })),
        planOrder: (planDependencyOrder ? topoOrder(enriched, depsGraph).order : [...enriched].sort((a, b) => a.cost - b.cost)).map(i => i.name),
        cyclicItems: planDependencyOrder ? topoOrder(enriched, depsGraph).leftover.map(i => i.name) : [],
        usedOneLineArrows: usedOneliners.map(({ arrow, users }) => ({
          name: arrow.name,
          line: arrow.startLine,
          usedBy: users,
        })),
        semanticMode: noAutoSemantic ? "disabled" : useSemantic ? (semanticAuto ? "auto" : "explicit") : "static",
        semanticIndex: useSemantic ? semanticIndex : null,
      },
      null,
      2,
    ),
  );

  process.exitCode = 0;
}

/* ---------------------------------------------------------------------------
Table & plan output (non-TUI)
--------------------------------------------------------------------------- */
function renderTable() {
  const depCell = n => (n === 0 ? "·" : String(n)).padStart(4);
  const fixed = 4 + 6 + 6 + 4 + 4 + 4 + 7 + 7 + 6; /* idx kind lines imp top fun cost gain net */
  const slack = Math.max(0, termCols - fixed - 40);
  const nameW = Math.min(60, Math.max(14, slack - 15));
  const destW = Math.min(60, Math.max(12, slack - nameW - 3));
  outLine(bold(`Migratable declarations in ${file} — sort=${sortBy} (no local deps first by default)`));
  outLine(dim(`${shown.length} shown of ${enriched.length} migratable · ${totalExtractable} extractable lines · thresholds ${thresholds.join("/")}% · lib=${effectiveLibRoot}`));
  outLine(
    dim(
      padOrTrunc("  # name", 4 + nameW) +
        padOrTrunc("kind", 6) +
        "lines".padStart(6) +
        "imp".padStart(4) +
        "top".padStart(4) +
        "fun".padStart(4) +
        "cost".padStart(7) +
        "gain".padStart(7) +
        "net".padStart(6) +
        "  " +
        padOrTrunc("destination", destW) +
        " lift",
    ),
  );
  let acc = 0;
  const marks = new Set(thresholds);
  shown.forEach((it, i) => {
    const segCol = segmentColor(it.segment);
    const lift = it.liftsToPureFn ? `pure via ${it.argClosures[0]}` : it.liftSummary;
    outLine(
      segCol(
        String(i + 1).padStart(3) +
          " " +
          padOrTrunc(it.name, nameW) +
          " " +
          padOrTrunc(it.kind, 6) +
          String(it.span).padStart(6) +
          depCell(it.importCount) +
          depCell(it.topDepCount) +
          depCell(funDepNames(it).size) +
          it.cost.toFixed(1).padStart(7) +
          it.gain.toFixed(2).padStart(7) +
          String(it.net).padStart(6) +
          "  " +
          padOrTrunc(it.destLabel, destW) +
          " " +
          dim(lift),
      ),
    );
    acc += it.span;
    for(const t of [...marks].sort((a, b) => a - b)) {
      if(acc >= (totalExtractable * t) / 100) {
        marks.delete(t);
        outLine(dim(`  ── ${t}% of extractable lines (${acc}/${totalExtractable}) ──`));
      }
    }
  });
  const shownSpan = shown.reduce((s, it) => s + it.span, 0);
  outLine(dim(`  ${shown.length} rows · ${shownSpan}L shown of ${totalExtractable}L extractable`));
  outLine(dim("  cols: imp=imports · top=top-level decls · fun=other local/global fns · 0 shown as ·"));
  outLine(dim("  segments: ") + cyan("net>0 cheap") + dim(" · ") + magenta("net>0 medium") + dim(" · ") + blue("net>0 costly") + dim(" · ") + slate("net<=0 / hard"));
}
function renderClosureDetails() {
  outLine("");
  outLine(bold(`Similarity clusters (${similarityClusters.length})`));
  for(const cl of similarityClusters) {
    outLine(`  ${magenta(cl.key)} ${dim(`[${cl.type}]`)} ${cl.members.join(", ")} ${dim(`-> ${cl.dest}`)}`);
  }
  outLine("");
  outLine(bold("Closure & dependency breakdown"));
  for(const it of shown) {
    outLine("");
    outLine(`  ${accent(it.name)} ${dim(`(${it.kind}, ${it.span}L, cost ${it.cost.toFixed(1)}, gain ${it.gain.toFixed(2)}, net ${it.net})`)} -> ${it.destLabel}`);
    for(const [n, info] of it.deps.closures) outLine(`    - ${cyan(n)}: ${info.strategy} — ${info.reason} ${dim(info.declScope ?? "")}`);
    if(it.deps.imports.size) outLine(`    imports: ${[...it.deps.imports].join(", ")}`);
    if(it.deps.topDeps.size) outLine(`    top-deps: ${[...it.deps.topDeps].join(", ")}`);
    if(it.deps.globals.size) outLine(`    globals: ${[...it.deps.globals].join(", ")}`);
    const deps = [...(depsGraph.get(it) ?? [])].map(d => d.name);
    if(deps.length) outLine(`    depends-on: ${deps.join(", ")}`);
    const dependents = dependentsOf(it).map(d => d.name);
    if(dependents.length) outLine(`    dependents: ${dependents.join(", ")}`);
  }
}
function renderCodeDump() {
  for(const it of shown) {
    outLine("");
    outLine(bold(`---- ${it.name}  ${file}:${it.startLine}-${it.endLine} (${it.span}L) ----`));
    for(const l of source.slice(it.start, it.end).split("\n")) outLine(l);
  }
}
/* ---------------------------------------------------------------------------
   --explain: what one migration needs
   --------------------------------------------------------------------------- */
const stmtRefs = new Map(); /* top-level statement -> Set of identifier names it uses */
function refsOf(node) {
  let set = stmtRefs.get(node);
  if(set) return set;
  set = new Set();
  walkAst(node, n => {
    if(n.type === "Identifier") set.add(n.name);
  });
  stmtRefs.set(node, set);
  return set;
}

const stmtLabel = stmt => {
  const names = [...topLevelDeclNodes].filter(([, st]) => st === stmt).map(([n]) => n);
  return names.length ? names.join(",") : `${stmt.type}@${lineOf(stmt.start)}`;
};

/* import path of spec as seen from the destination file */
function specFromDest(spec, destFile) {
  if(!spec.startsWith(".")) return spec;
  const rel = path.relative(path.dirname(destFile), path.resolve(path.dirname(file), spec));
  return rel.startsWith(".") ? rel : `./${rel}`;
}

/* the AST side of an item for crossCheck: names it assigns that are not
 * its own locals, and the closure variables it uses */
function astFacts(it) {
  const { writes } = collectIdentifierUsage(it.node);
  const locals = collectLocals(it.node);
  return { externalWrites: [...writes].filter(n => !locals.has(n)), closures: [...analyzeDeps(it).closures.keys()] };
}

/* the facts the prompt is built from: the function text and the
 * declarations of the enclosing names it uses */
function promptFacts(it) {
  const deps = analyzeDeps(it);
  const scope = [...deps.closures.values()].map(c => c.declNode && source.slice(c.declNode.start, c.declNode.end).split("\n")[0].slice(0, 120)).filter(Boolean);
  return { file: path.basename(file), name: it.name, kind: it.kind, code: source.slice(it.start, it.end), scope, topDeps: [...deps.topDeps], imports: [...deps.imports] };
}

/* item -> analysis, for the given items; an empty Map when Ollama is
 * off, down or has no model */
async function analyzeShown(items) {
  const results = new Map();
  if(!ollamaMode || !items.length) return results;
  const url = ollamaUrl(ollamaUrlArg);
  const installed = await installedModels(url);
  if(!installed) {
    if(ollamaMode === "force") console.error(`ollama: no answer from ${url}`);
    return results;
  }
  const model = pickModel(installed, ollamaModelArg);
  if(!model) return results;
  for(const it of items) {
    const messages = analysisPrompt(promptFacts(it));
    const key = cacheKey(messages, model);
    let got = ollamaCache ? cacheGet(key) : null;
    if(!got) {
      const r = await askJson(url, model, messages);
      if(!r) {
        results.set(it, { error: "no valid JSON from " + model });
        continue;
      }
      got = r.obj;
      cachePut(key, got);
    }
    const { analysis, disagreements } = crossCheck(got, astFacts(it));
    results.set(it, { model, ...analysis, disagreements, jsdoc: renderJsdoc(analysis, { params: (it.node.params ?? []).map(p => p.name ?? p.left?.name ?? "_"), isAsync: !!it.node.async }) });
  }
  return results;
}

/* writes each generated JSDoc above its declaration (bottom first so
 * offsets hold); dry run unless --yes; file.bak is the backup */
function applyJsdocBlocks(items) {
  const jobs = items
    .map(it => ({ it, r: ollamaResults.get(it) }))
    .filter(j => j.r?.jsdoc && needsComment(leadingComment(source, j.it.start), includeDocumented))
    .sort((a, b) => b.it.start - a.it.start);
  let text = source;
  for(const { it, r } of jobs) {
    const lineStart = text.lastIndexOf("\n", it.start - 1) + 1;
    const indent = text.slice(lineStart, it.start).match(/^\s*/)[0];
    const above = text.slice(0, lineStart).match(/\/\*\*(?:(?!\*\/)[\s\S])*\*\/[ \t]*\n?$/); /* a JSDoc right above is replaced */
    const from = above ? lineStart - above[0].length : lineStart;
    const block = r.jsdoc.split("\n").map(l => indent + l).join("\n") + "\n";
    outLine(`  ${it.name}: ${above ? "replace" : "add"} JSDoc`);
    console.log(block.trimEnd());
    text = text.slice(0, from) + block + text.slice(lineStart);
  }
  if(!jobs.length) return outLine("no JSDoc to apply");
  if(!assumeYes) return outLine("dry run: add --yes to write (backup: " + file + ".bak)");
  fs.copyFileSync(file, file + ".bak");
  fs.writeFileSync(file, text);
  outLine(`wrote ${jobs.length} JSDoc block(s) to ${file}`);
}

/* the endpoint and model to use, or null (Ollama off, down, or no model) */
async function ollamaBackend() {
  if(!ollamaMode) return null;
  const url = ollamaUrl(ollamaUrlArg);
  const installed = await installedModels(url);
  if(!installed) {
    if(ollamaMode === "force" || applyComment) console.error(`ollama: no answer from ${url}`);
    return null;
  }
  const model = pickModel(installed, ollamaModelArg);
  return model ? { url, model } : null;
}

/* the parameter names of an item, "_" for a pattern */
function paramNames(it) {
  return (it.node.params ?? []).map(p => p.name ?? p.left?.name ?? p.argument?.name ?? "_");
}

/* item -> { spec } | { error } | { skip }, for the items that need a
 * comment (none, or a one-liner); asks the local model once per item */
async function commentShown(items) {
  const results = new Map();
  if(!items.length) return results;
  const backend = await ollamaBackend();
  if(!backend) return results;
  for(const it of items) {
    const c = leadingComment(source, it.start);
    if(!needsComment(c, includeDocumented)) {
      results.set(it, { skip: `has a comment of ${c.lines} lines` });
      continue;
    }
    const keep = c && c.lines === 1 && !c.text.startsWith("@") ? c.text : "";
    const names = paramNames(it);
    const messages = commentPrompt({ file: path.basename(file), name: it.name, kind: it.kind, code: source.slice(it.start, it.end), params: names.filter(n => n !== "_"), existing: keep });
    const key = cacheKey(messages, backend.model);
    let got = ollamaCache ? cacheGet(key) : null;
    if(!got) {
      const r = await askJson(backend.url, backend.model, messages);
      if(!r) {
        results.set(it, { error: "no valid JSON from " + backend.model });
        continue;
      }
      got = r.obj;
      cachePut(key, got);
    }
    const checked = checkComment(got, names);
    results.set(it, checked.spec ? { spec: checked.spec, keep, indent: c?.indent ?? "", replace: c } : checked);
  }
  return results;
}

/* writes the generated comments (bottom first so offsets hold); a
 * one-liner is replaced and its words stay the summary; dry run unless
 * --yes; file.bak is the backup */
function applyCommentBlocks(items) {
  const jobs = items
    .map(it => ({ it, r: commentResults.get(it) }))
    .filter(j => j.r)
    .sort((a, b) => b.it.start - a.it.start);
  let text = source;
  let n = 0;
  for(const { it, r } of jobs) {
    if(r.skip) {
      outLine(`  ${it.name}: skipped, ${r.skip}`);
      continue;
    }
    if(r.error) {
      outLine(`  ${it.name}: no comment, ${r.error}`);
      continue;
    }
    const lineStart = text.lastIndexOf("\n", it.start - 1) + 1;
    const indent = text.slice(lineStart, it.start).match(/^\s*/)[0];
    const block = renderComment(r.spec, { indent, keep: r.keep });
    const from = r.replace ? r.replace.from : lineStart;
    outLine(`  ${it.name}: ${r.replace ? "replace" : "add"} comment`);
    console.log(block.trimEnd());
    text = text.slice(0, from) + block + text.slice(lineStart);
    n++;
  }
  if(!n) return outLine("no comment to apply");
  if(!assumeYes) return outLine("dry run: add --yes to write (backup: " + file + ".bak)");
  fs.copyFileSync(file, file + ".bak");
  fs.writeFileSync(file, text);
  outLine(`wrote ${n} comment(s) to ${file}`);
}

function printOllama(it) {
  const r = ollamaResults.get(it);
  if(!r) return;
  if(r.error) return void outLine(`    ollama: ${r.error}`);
  outLine(`    ollama (${r.model}): ${r.pure === true ? "pure" : r.pure === false ? "impure" : "unknown"}${r.purityReasons?.length ? `: ${r.purityReasons.join("; ")}` : ""}`);
  for(const d of r.disagreements) outLine(`      ! model said ${d.model}; AST: ${d.ast}`);
  if(r.summary) outLine(`      ${r.summary}`);
}

function explainItem(it) {
  const destFile = it.classification.destFile;
  const own = it.rawName || it.name;
  const itemStmt = ast.body.find(st => st.start <= it.start && st.end >= it.end) ?? null;
  const migratableByStmt = new Map();
  for(const o of enriched) {
    const st = ast.body.find(x => x.start <= o.start && x.end >= o.end);
    if(st && o.depth === 0) migratableByStmt.set(st, o);
  }

  /* transitive top-level names the item needs, split into other migratable items and plain decls */
  const needFirst = new Set(); /* migratable items: migrate before this one */
  const pulled = new Set(); /* plain top-level statements that move along */
  const seen = new Set([itemStmt]);
  const queue = [...it.deps.topDeps];
  while(queue.length) {
    const name = queue.pop();
    const st = topLevelDeclNodes.get(name);
    if(!st || seen.has(st)) continue;
    seen.add(st);
    const mig = migratableByStmt.get(st);
    if(mig && mig !== it) {
      needFirst.add(mig);
      continue;
    }
    pulled.add(st);
    for(const r of refsOf(st)) if(topLevelBound.has(r) && !seen.has(topLevelDeclNodes.get(r))) queue.push(r);
  }

  /* pulled decls that other code still uses: they cannot just move */
  const moved = new Set([itemStmt, ...pulled]);
  /* writes to a name outside the moved code: "x = e" can become setX(e), x++ / x += 1 cannot */
  const writeKinds = name => {
    const out = { simple: 0, complex: 0 };
    walkAst(ast, n => {
      if(n.type === "AssignmentExpression" && n.left?.type === "Identifier" && n.left.name === name) {
        if(n.start >= it.start && n.end <= it.end) return;
        n.operator === "=" ? out.simple++ : out.complex++;
      } else if(n.type === "UpdateExpression" && n.argument?.type === "Identifier" && n.argument.name === name) {
        if(n.start >= it.start && n.end <= it.end) return;
        out.complex++;
      }
    });
    return out;
  };
  const shared = [];
  for(const st of pulled) {
    const names = [...topLevelDeclNodes].filter(([, x]) => x === st).map(([n]) => n);
    const users = [];
    for(const other of ast.body) {
      if(moved.has(other) || other === st) continue;
      if(other.type === "ImportDeclaration") continue;
      if(names.some(n => refsOf(other).has(n))) users.push(migratableByStmt.get(other)?.name ?? stmtLabel(other));
    }
    if(users.length) shared.push({ names, users, writes: names.map(writeKinds).reduce((a, w) => ({ simple: a.simple + w.simple, complex: a.complex + w.complex }), { simple: 0, complex: 0 }) });
  }

  /* imports the moved code needs, grouped by source as seen from the destination */
  const importNames = new Set(it.deps.imports);
  for(const st of pulled) for(const r of refsOf(st)) if(importLocalNames.has(r)) importNames.add(r);
  const bySpec = new Map();
  const inDest = [];
  for(const n of importNames) {
    const spec = importOriginByLocal.get(n);
    if(!spec) continue;
    const to = specFromDest(spec, destFile);
    if(spec.startsWith(".") && path.resolve(path.dirname(file), spec) === destFile.replace(/\.js$/, "") + (spec.endsWith(".js") ? ".js" : "")) {
      if(!inDest.includes(n)) inDest.push(n);
      continue;
    }
    if(!bySpec.has(to)) bySpec.set(to, []);
    bySpec.get(to).push(n);
  }

  const sites = (callSitesByName.get(own) ?? []).filter(cs => cs.callNode.start < it.start || cs.callNode.end > it.end);
  const importLine = path.relative(path.dirname(path.resolve(file)), destFile).replace(/\.js$/, "");
  const entry = libIndex.find(e => path.resolve(e.file) === path.resolve(destFile));
  const otherExport = libIndex.filter(e => e !== entry && e.exported.includes(own)).map(e => e.rel);
  const layer = entry ? layerViolation(entry, importedLibDirs(importNames)) : "";

  return { it, own, destFile, inDest, refs: Math.max(sites.length, (refCountByName.get(own) ?? 0) - 0), needFirst: [...needFirst], pulled: [...pulled], shared, bySpec, sites, importLine: `./${importLine}.js`, sameExport: !!entry?.exported.includes(own), otherExport, privateCopy: it.classification.privateCopy ?? [], layer };
}

/* ---------------------------------------------------------------------------
   Planner model and plan spec (core: utilities/lib/migration-plan.js)
   --------------------------------------------------------------------------- */
/* writes to a top-level name anywhere: "x = e" can become setX(e), x++ / x += 1 cannot */
function fileWriteKinds(name, skipStmt) {
  const out = { simple: 0, complex: 0 };
  walkAst(ast, n => {
    if(skipStmt && n.start >= skipStmt.start && n.end <= skipStmt.end) return;
    if(n.type === "AssignmentExpression" && n.left?.type === "Identifier" && n.left.name === name) n.operator === "=" ? out.simple++ : out.complex++;
    else if(n.type === "UpdateExpression" && n.argument?.type === "Identifier" && n.argument.name === name) out.complex++;
  });
  return out;
}

function buildPlanModel() {
  const rel = f => path.relative(process.cwd(), f);
  /* a nested function is an item too when its plain name is unique (the mover finds it by that name) */
  const rawCount = new Map();
  for(const it of enriched) rawCount.set(it.rawName || it.name, (rawCount.get(it.rawName || it.name) ?? 0) + 1);
  const top = enriched.filter(it => (it.kind === "fn" || it.kind === "class") && !it.hasNestedMigratableChildren && !it.isEntrypoint && it.name !== "main" && rawCount.get(it.rawName || it.name) === 1);
  const itemByRaw = new Map(top.map(it => [it.rawName || it.name, it]));
  const model = { source: file, items: {}, decls: {} };

  for(const it of top) {
    const own = it.rawName || it.name;
    const fnDeps = [...(depsGraph.get(it) ?? [])].map(d => d.rawName || d.name).filter(n => itemByRaw.has(n) && n !== own);
    const topDeps = [...it.deps.topDeps].filter(n => !fnDeps.includes(n) && n !== own);
    const writes = [];
    walkAst(it.node, n => {
      const target = n.type === "AssignmentExpression" ? n.left : n.type === "UpdateExpression" ? n.argument : null;
      if(target?.type === "Identifier" && topLevelBound.has(target.name) && !writes.includes(target.name)) writes.push(target.name);
    });
    const closures = {};
    for(const [v, info] of it.deps.closures) closures[v] = info.strategy;
    model.items[own] = { name: own, kind: it.kind, dest: rel(it.classification.destFile), fnDeps, topDeps, closures, writes, span: it.span, line: it.startLine };
  }

  /* every top-level name the items need, with what its own initializer needs */
  const names = new Set(Object.values(model.items).flatMap(i => i.topDeps));
  const queue = [...names];
  while(queue.length) {
    const nm = queue.pop();
    const st = topLevelDeclNodes.get(nm);
    if(!st) continue;
    for(const r of refsOf(st)) if(r !== nm && topLevelBound.has(r) && topLevelDeclNodes.get(r) !== st && !names.has(r) && !itemByRaw.has(r)) (names.add(r), queue.push(r));
  }
  for(const nm of names) {
    const st = topLevelDeclNodes.get(nm);
    if(!st) continue;
    const needs = [...refsOf(st)].filter(r => r !== nm && topLevelBound.has(r) && topLevelDeclNodes.get(r) !== st);
    const users = [];
    for(const other of ast.body) {
      if(other === st || other.type === "ImportDeclaration") continue;
      if(!refsOf(other).has(nm)) continue;
      const mig = top.find(o => o.start >= other.start && o.end <= other.end);
      users.push(mig ? mig.rawName || mig.name : stmtLabel(other));
    }
    const isVar = st.type === "VariableDeclaration" && st.declarations.length === 1 && st.declarations[0].id?.type === "Identifier" && !["FunctionExpression", "ArrowFunctionExpression", "ClassExpression"].includes(st.declarations[0].init?.type);
    model.decls[nm] = {
      name: nm,
      line: lineOf(st.start),
      isVar,
      needs,
      users,
      writtenBy: Object.values(model.items).filter(i => i.writes.includes(nm)).map(i => i.name),
      writes: fileWriteKinds(nm, st),
    };
  }
  return model;
}

/* the script of a resolved plan: one mover call per step */
function buildScriptFromSteps(resolved) {
  const shq = x => `'${String(x).replace(/'/g, `'\\''`)}'`;
  const steps = resolved.steps;
  const fnNames = steps.filter(st => st.kind !== "state").flatMap(st => st.names);
  /* the comments of the functions about to move, from the local model (run before step 1: the mover carries the comment along) */
  const commentsCmd = planComments ? ["bun", shq(fileURLToPath(import.meta.url)), shq(file), "--no-semantic", "--no-color", "--all", shq(`--grep=/^(${fnNames.join("|")})$/`), "--apply-comment"].join(" ") : "";
  const lines = ["#!/bin/sh", "set -eu", "", `# Migration plan for ${file} from a plan spec (${steps.length} steps, order as listed)`, `# Usage: $0 [rollback${commentsCmd ? "|comments [--yes]" : ""}]`, ""];
  lines.push(...scriptPrologue({ ...scriptOpts(), commentsCmd }, steps.length));
  steps.forEach((st, i) => {
    const slot = i + 1;
    const name = st.names.join("+");
    const destFile = path.resolve(st.dest);
    const comment = [];
    comment.push(`# ---- step ${slot}/${steps.length}: ${name} (${st.kind === "state" ? "state" : st.names.length > 1 ? "group" : "function"}) -> ${st.dest} ----`);
    for(const [f, v] of Object.entries(st.liftArg)) comment.push(`#   lift-arg:    ${f}: ${v.join(", ")}`);
    for(const [f, v] of Object.entries(st.liftState)) comment.push(`#   lift-state:  ${f}: ${v.join(", ")}`);
    for(const [f, v] of Object.entries(st.liftHelper)) comment.push(`#   lift-helper: ${f}: ${v.join(", ")}`);
    lines.push(...comment);
    const argsLine = ["bun", shq(moverScript), shq(file), ...moverArgs(st).map(shq)].join(" ");
    const commit = commitEach ? { subject: `migrate: ${name}  ${path.basename(file)} -> ${st.dest}`, body: comment.slice(1).map(l => l.replace(/^#\s+/, "")).join("\n") || `Moved: ${name}` } : null;
    lines.push(...scriptStepBlock(scriptOpts(), slot, steps.length, { name, destLabel: st.dest, destFile, argsLine, commit }));
  });
  lines.push(`log "Migration complete: $STEP_DONE/${steps.length} steps"`);
  lines.push(`log "Rollback with: $0 rollback"`);
  lines.push("");
  return lines.join("\n");
}

function runPlanSpec() {
  const model = buildPlanModel();
  if(modelOutFile) {
    fs.writeFileSync(modelOutFile, JSON.stringify(model, null, 2) + "\n");
    console.error(`wrote model: ${modelOutFile} (${Object.keys(model.items).length} items, ${Object.keys(model.decls).length} top-level decls)`);
  }
  if(!planSpecFile) return;
  const spec = normalizeSpec(JSON.parse(fs.readFileSync(planSpecFile, "utf8")));
  const resolved = resolvePlan(model, spec);
  outLine(bold(`Plan from ${planSpecFile}: ${resolved.steps.length} steps`));
  resolved.steps.forEach((st, i) => {
    const how = Object.entries({ arg: st.liftArg, state: st.liftState, helper: st.liftHelper })
      .flatMap(([k, m]) => Object.entries(m).map(([f, v]) => `${k} ${f}: ${v.join(",")}`))
      .join("; ");
    outLine(`  ${String(i + 1).padStart(2)}. ${st.kind === "state" ? dim("state   ") : "function"} ${st.names.join(", ")}  ->  ${st.dest}${how ? dim(`   [${how}]`) : ""}`);
  });
  for(const [n, f] of Object.entries(resolved.decls)) outLine(dim(`  decl ${n}: ${f.mode === "arg" ? "argument" : `move to ${f.dest}${f.along ? " (along)" : ""}`}${f.defaulted ? " (default)" : ""}`));
  for(const w of resolved.warnings) outLine(`  warning: ${w}`);
  for(const e of resolved.errors) outLine(`  ERROR: ${e}`);
  if(resolved.errors.length) process.exit(1);
  if(planOutFile) {
    fs.writeFileSync(planOutFile, buildScriptFromSteps(resolved) + "\n");
    console.error(`wrote migration script: ${planOutFile} (${resolved.steps.length} steps)`);
  }
}

function renderExplain() {
  outLine("");
  outLine(bold("Migration needs"));
  for(const it of shown) {
    const x = explainItem(it);
    const dest = path.relative(process.cwd(), x.destFile);
    outLine("");
    outLine(`  ${accent(it.name)} ${dim(`(${it.kind}, ${it.span}L, ${file}:${it.startLine})`)}  ->  ${dest}${it.classification.isNewFile ? dim(" [new file]") : ""}`);
    printOllama(it);
    if(x.sameExport) outLine(`    ! ${dest} already exports ${x.own}: dedupe, do not append`);
    if(x.otherExport.length) outLine(`    ! also exported by ${x.otherExport.join(", ")}: not in the plan (--include-duplicates)`);
    if(x.privateCopy.length) outLine(`    ! a private function of the same name is in ${x.privateCopy.join(", ")}: same helper? dedupe`);
    if(x.layer) outLine(`    ! layer: ${x.layer}`);
    if(x.needFirst.length) outLine(`    migrate first:  ${x.needFirst.map(o => `${o.name} -> ${o.destLabel}`).join(", ")}  (then import it in ${dest})`);
    const sharedNames = new Set(x.shared.flatMap(sh => sh.names));
    const alone = x.pulled.filter(st => ![...topLevelDeclNodes].some(([n, y]) => y === st && sharedNames.has(n)));
    if(alone.length) outLine(`    moves along:    ${alone.map(stmtLabel).join(", ")}  (only used here)`);
    for(const sh of x.shared) {
      const who = `${sh.users.slice(0, 6).join(", ")}${sh.users.length > 6 ? ` +${sh.users.length - 6}` : ""}`;
      const n0 = sh.names[0];
      const fix = sh.writes.complex
        ? `! written with ++/+= elsewhere: move-function refuses; move the writers too or make it an object`
        : sh.writes.simple
          ? `export let + set${n0[0].toUpperCase()}${n0.slice(1)}(); ${sh.writes.simple} write(s) become set${n0[0].toUpperCase()}${n0.slice(1)}(...)`
          : `export from ${dest}, import back`;
      outLine(`    ! shared:       ${sh.names.join(",")} also used by ${who}: ${fix}`);
    }
    for(const [n, info] of it.deps.closures) {
      const how = info.strategy === "arg" ? `new parameter; ${Math.max(1, (callSitesByName.get(x.own) ?? []).length)} call site(s) pass it` : info.strategy === "state" ? "module state exported from the destination, imported back" : "function-scoped helper copied into the destination; the source keeps its own";
      outLine(`    closure:        ${n}: ${info.strategy} (${how}) ${dim(info.reason ?? "")}`);
    }
    if(x.inDest.length) outLine(`    already there:  ${x.inDest.join(", ")} (defined in ${dest})`);
    for(const [spec, names] of x.bySpec) outLine(`    dest imports:   { ${names.join(", ")} } from "${spec}"`);
    if(it.deps.globals.size) outLine(`    globals:        ${[...it.deps.globals].join(", ")}`);
    const lines = x.sites.slice(0, 5).map(cs => lineOf(cs.callNode.start));
    outLine(`    ${file} gets:  import { ${x.own} } from "${x.importLine}"  — ${x.sites.length} call site(s), ${x.refs} reference(s)${lines.length ? ` (lines ${lines.join(", ")}${x.sites.length > 5 ? ", ..." : ""})` : ""}`);
  }
}
function writeOutFile() {
  const body = shown.map(it => source.slice(it.start, it.end)).join("\n\n");
  fs.writeFileSync(outFile, body + "\n");
  console.error(`wrote ${shown.length} entries (${shown.reduce((s, i) => s + i.span, 0)}L) to ${outFile}`);
}
if(!tui) {
  if(!asJson) {
    renderTable();
    /*if(usedOneliners.length) {
outLine("");
outLine(bold(`One-line arrow helpers used by listed functions (${usedOneliners.length})`));
for(const { arrow, users } of usedOneliners) {
outLine(`  ${cyan(arrow.name)} ${dim(`${path.basename(file)}:${arrow.startLine}`)}  ${dim("used by:")} ${users.join(", ")}`);
}
}*/
    if(showClosures) renderClosureDetails();
    if(showCode) renderCodeDump();
    if(explain) renderExplain();
    if(applyJsdoc) applyJsdocBlocks(shown);
    if(applyComment) applyCommentBlocks(shown);
    if(outFile) writeOutFile();
  }
  if(planSpecFile || modelOutFile) runPlanSpec();
  if(planPct !== null && !planSpecFile) {
    const plan = buildMigrationPlan(planPct);
    renderPlanSummary(plan);
    if(planOutFile) {
      fs.writeFileSync(planOutFile, plan.script + "\n");
      console.error(`wrote migration script: ${planOutFile} (${plan.items.length} steps, ${plan.coveredLines}L)`);
    } else {
      console.log(plan.script);
    }
  }
}

/* ---------------------------------------------------------------------------
   TUI: interactive source browser
   --------------------------------------------------------------------------- */
async function runTui() {
  /* ---- Terminal setup ----------------------------------------------------- */
  const stdin = process.stdin;
  const stdout = process.stdout;

  if(!stdin.isTTY || !stdout.isTTY) {
    console.error("--tui requires an interactive terminal (TTY)");
    process.exit(1);
  }

  const ENTER_ALT = "\x1b[?1049h";
  const LEAVE_ALT = "\x1b[?1049l";
  const HIDE_CUR = "\x1b[?25l";
  const SHOW_CUR = "\x1b[?25h";
  const ENABLE_MOUSE = "\x1b[?1000h\x1b[?1006h";
  const DISABLE_MOUSE = "\x1b[?1006l\x1b[?1000l";
  const CLEAR = "\x1b[2J\x1b[H";

  stdout.write(ENTER_ALT + HIDE_CUR + ENABLE_MOUSE + CLEAR);

  /* Restore terminal on any exit path */
  let restored = false;
  const restore = () => {
    if(restored) return;
    restored = true;
    try {
      stdout.write(DISABLE_MOUSE + SHOW_CUR + LEAVE_ALT);
    } catch {}
    try {
      stdin.setRawMode(false);
    } catch {}
    scheduleRenderTui = null;
    stdin.pause();
  };
  process.on("exit", restore);
  process.on("SIGINT", () => {
    restore();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    restore();
    process.exit(0);
  });

  stdin.setRawMode(true);
  stdin.resume();

  /* ---- State -------------------------------------------------------------- */
  const state = {
    cursor: 0,
    scrollTop: 0,
    selected: new Set(),
    popover: null,
    popoverItem: null,
    focus: "source",
    paneScroll: {},
    openPanes: null,
    message: "",
    messageUntil: 0,
    jumpStack: [],
    search: "",
    searchActive: false,
    searchPopoverScroll: 0,
    searchPopoverDismissed: false,
    destPopover: null,
  };

  /* ---- Dimensions --------------------------------------------------------- */
  const dims = () => ({
    cols: stdout.columns || 80,
    rows: stdout.rows || 24,
  });

  const HEADER_ROWS = 2;
  const FOOTER_ROWS = 2;
  const STATUS_ROWS = 1;
  const viewportRows = () => Math.max(4, dims().rows - HEADER_ROWS - FOOTER_ROWS - STATUS_ROWS);

  /* ---- Navigable items ---------------------------------------------------- */
  const enrichedByStart = new Map();
  for(const e of enriched) enrichedByStart.set(`${e.start}:${e.end}`, e);

  const navigableItems = [...allItems]
    .filter(it => it.kind === "fn" || it.kind === "class")
    .sort((a, b) => a.start - b.start)
    .map(it => {
      const match = enrichedByStart.get(`${it.start}:${it.end}`);
      if(match) return match;

      return {
        ...it,
        deps: {
          imports: new Set(),
          globals: new Set(),
          closures: new Map(),
          topDeps: new Set(),
          referencedOneliners: new Set(),
        },
        classification: {
          isNewFile: false,
          destFile: "",
          destDir: "",
          label: "(unclassified)",
          reasons: [],
        },
        liftSummary: "none",
        closureCount: 0,
        topDepCount: 0,
        importCount: 0,
        globalCount: 0,
      };
    });

  function itemAtOffset(offset) {
    let best = null;
    for(const it of navigableItems) {
      if(offset >= it.start && offset < it.end) {
        if(!best || it.end - it.start < best.end - best.start) best = it;
      }
    }
    return best;
  }

  function itemAtLine(line) {
    const cur = navigableItems[state.cursor];
    if(cur && line >= cur.startLine && line <= cur.endLine) return cur;
    return itemAtOffset(lineToOffset(line));
  }

  function topLevelItemAtLine(line) {
    let best = null;
    for(const it of navigableItems) {
      if(line >= it.startLine && line <= it.endLine) {
        best = it;
      } else if(it.startLine > line) {
        break;
      }
    }
    return best;
  }

  function currentContextLine() {
    const cur = navigableItems[state.cursor];
    if(cur && cur.startLine >= state.scrollTop + 1 && cur.startLine <= state.scrollTop + viewportRows()) {
      return cur.startLine;
    }
    return state.scrollTop + 1;
  }

  const lineStarts = [0];
  for(let i = 0; i < source.length; i++) {
    if(source[i] === "\n") lineStarts.push(i + 1);
  }
  const totalLines = lineStarts.length;

  function offsetToLine(offset) {
    let lo = 0,
      hi = lineStarts.length - 1;
    while(lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if(lineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  }

  function lineToOffset(line) {
    const idx = Math.max(0, Math.min(lineStarts.length - 1, line - 1));
    return lineStarts[idx];
  }

  function sourceLine(line) {
    const start = lineStarts[line - 1] ?? source.length;
    const end = line < lineStarts.length ? lineStarts[line] - 1 : source.length;
    return source.slice(start, Math.max(start, end));
  }

  /* ---- Visual helpers ----------------------------------------------------- */
  const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\]8;;.*?\x1b\\/g;
  const visLen = s => [...s.replace(ANSI_RE, "")].length;

  function truncTo(s, w) {
    if(w <= 0) return "";
    if(visLen(s) <= w) return s;
    let out = "",
      vis = 0,
      i = 0;
    while(i < s.length && vis < w - 1) {
      if(s[i] === "\x1b") {
        const mSgr = s.slice(i).match(/^\x1b\[[0-9;?]*[ -/]*[@-~]/);
        if(mSgr) {
          out += mSgr[0];
          i += mSgr[0].length;
          continue;
        }
        const mOsc = s.slice(i).match(/^\x1b\]8;;.*?\x1b\\/);
        if(mOsc) {
          out += mOsc[0];
          i += mOsc[0].length;
          continue;
        }
      }
      const ch = [...s.slice(i)][0];
      out += ch;
      i += ch.length;
      vis++;
    }
    return out + "\x1b[0m…\x1b[0m";
  }

  function padTo(s, w) {
    if(w <= 0) return "";
    const len = visLen(s);
    if(len >= w) return truncTo(s, w);
    return s + " ".repeat(w - len);
  }

  function sliceVisible(s, from, to) {
    if(to <= from) return "";
    let out = "",
      vis = 0,
      i = 0;
    while(i < s.length) {
      if(s[i] === "\x1b") {
        const mSgr = s.slice(i).match(/^\x1b\[[0-9;?]*[ -/]*[@-~]/);
        if(mSgr) {
          if(vis >= from && vis < to) out += mSgr[0];
          i += mSgr[0].length;
          continue;
        }
        const mOsc = s.slice(i).match(/^\x1b\]8;;.*?\x1b\\/);
        if(mOsc) {
          if(vis >= from && vis < to) out += mOsc[0];
          i += mOsc[0].length;
          continue;
        }
      }
      const ch = [...s.slice(i)][0];
      if(vis >= from && vis < to) out += ch;
      vis += 1;
      i += ch.length;
      if(vis >= to) break;
    }
    return out;
  }

  function wrapAnsi(s, w) {
    if(w <= 0) return [""];
    if(visLen(s) <= w) return [s];
    const rows = [];
    let cur = "",
      curVis = 0,
      i = 0;
    const tokens = [];
    while(i < s.length) {
      if(s[i] === "\x1b") {
        const mSgr = s.slice(i).match(/^\x1b\[[0-9;?]*[ -/]*[@-~]/);
        if(mSgr) {
          tokens.push({ ansi: mSgr[0] });
          i += mSgr[0].length;
          continue;
        }
        const mOsc = s.slice(i).match(/^\x1b\]8;;.*?\x1b\\/);
        if(mOsc) {
          tokens.push({ ansi: mOsc[0] });
          i += mOsc[0].length;
          continue;
        }
      }
      const ch = [...s.slice(i)][0];
      tokens.push({ ch });
      i += ch.length;
    }
    const flush = () => {
      rows.push(cur);
      cur = "";
      curVis = 0;
    };
    for(const tok of tokens) {
      if(tok.ansi) {
        cur += tok.ansi;
        continue;
      }
      if(curVis + 1 > w) {
        const lastSpace = cur.lastIndexOf(" ");
        if(lastSpace > 0 && curVis - (cur.length - lastSpace - 1) > Math.floor(w * 0.4)) {
          rows.push(cur.slice(0, lastSpace));
          const tail = cur.slice(lastSpace + 1);
          cur = tail + tok.ch;
          curVis = visLen(tail) + 1;
        } else {
          flush();
          cur = tok.ch;
          curVis = 1;
        }
      } else {
        cur += tok.ch;
        curVis++;
      }
    }
    if(cur.length) rows.push(cur);
    return rows;
  }

  const C = {
    reset: "\x1b[0m",
    bold: "\x1b[1m",
    dim: "\x1b[2m",
    rev: "\x1b[7m",
    cyan: "\x1b[36m",
    magenta: "\x1b[35m",
    blue: "\x1b[94m",
    yellow: "\x1b[93m",
    red: "\x1b[31m",
    green: "\x1b[32m",
    orange: "\x1b[38;5;208m",
    yellowOrange: "\x1b[38;5;214m",
    bgSel: "\x1b[48;5;236m",
    bgCursor: "\x1b[48;5;24m",
    bgPop: "\x1b[48;5;235m",
  };

  /* ---- Clickable file:line link registry ---------------------------------- */
  let linkCells = [];
  const OSC8_RE = /\x1b\]8;;([^\x1b]*)\x1b\\([\s\S]*?)\x1b\]8;;\x1b\\/g;

  function recordLinksInRow(rowStr, termRow) {
    if(!rowStr.includes("\x1b]8;;")) return;
    let col = 0,
      i = 0,
      inLink = false,
      linkStartCol = 0,
      curLink = null;
    while(i < rowStr.length) {
      if(rowStr.startsWith("\x1b]8;;", i)) {
        const end = rowStr.indexOf("\x1b\\", i);
        if(end < 0) break;
        const url = rowStr.slice(i + 5, end);
        i = end + 2;
        if(url) {
          const mFile = url.match(/file:\/\/([^#]+)(?:#L(\d+))?/);
          if(mFile) {
            curLink = { file: mFile[1], line: mFile[2] ? parseInt(mFile[2], 10) : 0 };
            inLink = true;
            linkStartCol = col;
          }
        } else if(inLink) {
          inLink = false;
          if(curLink) {
            linkCells.push({ row: termRow, colStart: linkStartCol, colEnd: col, file: curLink.file, line: curLink.line });
            curLink = null;
          }
        }
        continue;
      }
      if(rowStr[i] === "\x1b") {
        const m = rowStr.slice(i).match(/^\x1b\[[0-9;?]*[ -/]*[@-~]/);
        if(m) {
          i += m[0].length;
          continue;
        }
      }
      const ch = [...rowStr.slice(i)][0];
      col++;
      i += ch.length;
    }
    if(inLink && curLink) {
      linkCells.push({ row: termRow, colStart: linkStartCol, colEnd: col, file: curLink.file, line: curLink.line });
    }
  }

  function linkAtCell(col, row) {
    for(const l of linkCells) {
      if(l.row === row && col >= l.colStart && col < l.colEnd) return l;
    }
    return null;
  }

  function openFileAtLine(filePath, line) {
    try {
      const abs = path.isAbsolute(filePath) ? filePath : path.resolve(filePath);
      const target = line > 0 ? `${abs}:${line}` : abs;
      const candidates = [
        { cmd: "code", args: ["--goto", target] },
        { cmd: "code", args: ["-g", target] },
        { cmd: "nvim", args: [`+${line || 1}`, abs] },
        { cmd: "vim", args: [`+${line || 1}`, abs] },
        { cmd: "xdg-open", args: [`file://${abs}`] },
        { cmd: "open", args: [`file://${abs}`] },
      ];
      for(const { cmd, args } of candidates) {
        try {
          execSync(`command -v ${cmd}`, { stdio: "ignore" });
          const child = spawn(cmd, args, { stdio: "ignore", detached: true });
          child.unref();
          flash(`open ${path.basename(abs)}:${line}`);
          return;
        } catch {}
      }
      flash(`no editor found for ${path.basename(abs)}:${line}`);
    } catch(err) {
      flash(`open failed: ${err.message}`);
    }
  }

  /* ---- Pane layout -------------------------------------------------------- */
  const ALL_PANES = ["needs", "plan", "closures", "imports", "semantic", "deps"];

  function panesToShow() {
    if(Array.isArray(state.openPanes)) return state.openPanes;
    if(state.openPanes instanceof Set) return [...state.openPanes];
    return ALL_PANES;
  }

  function panesLayout() {
    const { cols } = dims();
    const vRows = viewportRows();
    const panes = panesToShow();
    const popW = panes.length ? Math.min(48, Math.floor(cols * 0.44)) : 0;
    const srcW = cols - popW;
    const maxVisiblePanes = Math.max(1, Math.floor(vRows / 2));
    const visiblePanes = panes.slice(0, maxVisiblePanes);
    const baseH = visiblePanes.length ? Math.floor(vRows / visiblePanes.length) : 0;
    const remainder = visiblePanes.length ? vRows - baseH * visiblePanes.length : 0;
    return { panes, popW, srcW, visiblePanes, baseH, remainder };
  }

  function paneScrollOf(name) {
    return state.paneScroll[name] ?? 0;
  }

  function setPaneScroll(name, v) {
    state.paneScroll[name] = Math.max(0, v);
  }

  function paneAtCell(col, row) {
    const { srcW, visiblePanes, baseH, remainder } = panesLayout();
    if(col < srcW || visiblePanes.length === 0) return null;
    if(row < HEADER_ROWS || row >= HEADER_ROWS + viewportRows()) return null;
    const vRow = row - HEADER_ROWS;
    let acc = 0;
    for(let i = 0; i < visiblePanes.length; i++) {
      const h = baseH + (i < remainder ? 1 : 0);
      if(vRow < acc + h) return visiblePanes[i];
      acc += h;
    }
    return null;
  }

  function scrollPaneBy(name, delta) {
    const cur = paneScrollOf(name);
    const next = Math.max(0, cur + delta);
    if(next !== cur) {
      setPaneScroll(name, next);
      scheduleRender();
    }
  }

  /* ---- Search popover layout (lower-left, 8 cols from left, 3 rows from bottom) ---- */
  function searchPopoverLayout() {
    const { cols } = dims();
    const vRows = viewportRows();
    const MARGIN_LEFT = 8;
    const MARGIN_BOTTOM = 3;
    const w = Math.min(56, Math.max(20, cols - MARGIN_LEFT - 8));
    const maxH = Math.max(4, vRows - MARGIN_BOTTOM);
    const h = Math.min(16, maxH);
    const x = MARGIN_LEFT;
    const y = HEADER_ROWS + vRows - MARGIN_BOTTOM - h;
    return { x, y, w, h };
  }

  function cellInSearchPopover(col, row) {
    const { x, y, w, h } = searchPopoverLayout();
    return col >= x && col < x + w && row >= y && row < y + h;
  }

  function searchPopoverLines() {
    const matches = activeList();
    const R = C.reset,
      D = C.dim,
      Y = C.yellowOrange ?? C.yellow;
    if(matches.length === 0) return [D + "  no matches" + R];

    const lines = [];
    const cur = matches[state.cursor];
    for(const it of matches) {
      const isCur = it === cur;
      const marker = isCur ? "▶ " : "  ";
      const qualName = it.className && it.rawName ? `${it.className}.${it.rawName}` : it.parent && it.rawName ? `${it.parent}.${it.rawName}` : it.name;
      const lineNo = String(it.startLine).padStart(4, " ");
      const nameStyled = isCur ? C.bgCursor + Y + qualName + R : Y + qualName + R;
      lines.push(`${marker}${D}${lineNo}: ${R}${nameStyled}`);
    }
    return lines;
  }

  /* ---- Destination popover ------------------------------------------------ */
  function destinationCandidates(it) {
    const cur = it.classification ?? {};
    const out = [];
    const seen = new Set();

    const push = (c, originTag = null) => {
      const key = `${c.isNewFile ? "+" : ""}${c.destFile || c.label}`;
      if(seen.has(key)) return;
      seen.add(key);
      if(originTag) c.origin = originTag;
      out.push(c);
    };

    /* 1. Current classification first */
    push({
      label: cur.label ?? "(unknown)",
      destFile: cur.destFile ?? "",
      destDir: cur.destDir ?? "",
      isNewFile: !!cur.isNewFile,
      score: cur.score ?? 0,
      reasons: cur.reasons ?? [],
      semantic: cur.semantic ?? null,
      origin: "current",
    });

    const libByAbs = new Map();
    const libByRel = new Map();
    for(const e of libIndex) {
      libByAbs.set(path.resolve(e.file), e);
      libByRel.set(e.rel, e);
    }

    /* 2. Import origins (where this function's imports actually live) */
    try {
      const deps = it.deps ?? { imports: new Set() };
      for(const local of deps.imports) {
        const spec = importOriginByLocal.get(local);
        if(!spec) continue;
        const cleaned = spec.replace(/^\.\.?\//, "").replace(/\.js$/, "");
        const wantRel = cleaned.startsWith("lib/") ? cleaned.slice(4) : cleaned;

        /* exact file match first */
        let hit = libByRel.get(wantRel);
        if(hit) {
          push(
            {
              label: `${hit.rel} (ex)  ← import ${spec}`,
              destFile: hit.file,
              destDir: hit.dir || ".",
              isNewFile: false,
              score: 80,
              reasons: [`import-origin:${spec}`],
              semantic: null,
            },
            "import",
          );
          continue;
        }

        /* directory prefix matches */
        for(const e of libIndex) {
          if(e.dir && (e.dir === wantRel || e.dir.startsWith(wantRel + "/") || wantRel.startsWith(e.dir + "/"))) {
            push(
              {
                label: `${e.rel} (ex)  ← import ${spec}`,
                destFile: e.file,
                destDir: e.dir || ".",
                isNewFile: false,
                score: 55,
                reasons: [`imp-dir:${spec}`],
                semantic: null,
              },
              "import",
            );
          }
        }
      }
    } catch {}

    /* 3. Semantic candidates (from classification.semantic.top and cache) */
    const semanticRows = [];
    if(cur.semantic?.top?.length) {
      for(const t of cur.semantic.top) semanticRows.push(t);
    }
    try {
      const cacheKey = `${it.name}:${it.start}:${it.end}`;
      const cached = semanticCache.get(cacheKey);
      if(Array.isArray(cached)) {
        for(const r of cached) if(r.kind === "file") semanticRows.push(r);
      }
    } catch {}

    const semSeen = new Set();
    for(const r of semanticRows) {
      if(r.kind !== "file") continue;
      const rel = r.path.replace(/\.js$/, "");
      if(semSeen.has(rel)) continue;
      semSeen.add(rel);

      const hit = libByRel.get(rel) ?? libByRel.get(r.path);
      if(!hit) continue;
      push(
        {
          label: `${hit.rel} (ex)  sem=${r.sim.toFixed(4)}`,
          destFile: hit.file,
          destDir: hit.dir || ".",
          isNewFile: false,
          score: Math.round(r.sim * 100),
          reasons: [`semantic:${r.sim.toFixed(4)}`],
          semantic: { sim: r.sim, top: semanticRows.slice(0, 3) },
        },
        "semantic",
      );
    }

    /* 4. Scored lib entries (exact export + token match) */
    try {
      const fnTokens = new Set(tokenize(it.name));
      const scored = libIndex
        .map(entry => {
          let score = 0;
          const reasons = [];
          if(entry.names.includes(it.rawName || it.name)) {
            score += 100;
            reasons.push("exact export");
          }
          const fileHits = [...fnTokens].filter(t => entry.fileTokens.has(t));
          if(fileHits.length) {
            score += fileHits.length * 5;
            reasons.push(`file:${fileHits.join(",")}`);
          }
          const dirHits = [...fnTokens].filter(t => entry.dirTokens.has(t));
          if(dirHits.length) {
            score += dirHits.length * 4;
            reasons.push(`dir:${dirHits.join(",")}`);
          }
          return { entry, score, reasons };
        })
        .filter(x => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 12);

      for(const { entry, score, reasons } of scored) {
        push(
          {
            label: `${entry.rel} (ex)`,
            destFile: entry.file,
            destDir: entry.dir || ".",
            isNewFile: false,
            score,
            reasons,
            semantic: null,
          },
          "scored",
        );
      }
    } catch {}

    /* 5. +new-file fallback */
    if(!cur.isNewFile) {
      const kebab = `${toKebab(it.rawName || it.name)}.js`;
      const dir = cur.destDir && cur.destDir !== "." ? cur.destDir : "";
      const newRel = dir ? `${dir}/${kebab}` : kebab;
      push(
        {
          label: `+${newRel}`,
          destFile: path.join(effectiveLibRoot, newRel),
          destDir: dir || ".",
          isNewFile: true,
          score: 0,
          reasons: ["new file"],
          semantic: null,
        },
        "new",
      );
    }

    return out;
  }

  function destPopoverLayout() {
    const { cols } = dims();
    const vRows = viewportRows();
    const w = Math.min(64, Math.max(30, cols - 16));
    const h = Math.max(6, Math.min(vRows - 4, 18));
    const x = Math.max(2, Math.floor((cols - w) / 2));
    const y = HEADER_ROWS + Math.max(1, Math.floor((vRows - h) / 2));
    return { x, y, w, h };
  }

  function openDestPopover() {
    const it = activeList()[state.cursor];
    if(!it) return;
    const candidates = destinationCandidates(it);
    if(candidates.length === 0) {
      flash("no destination candidates");
      return;
    }
    state.destPopover = { item: it, candidates, cursor: 0, scroll: 0 };
    scheduleRender();
  }

  function closeDestPopover() {
    state.destPopover = null;
    scheduleRender();
  }

  function runMoveForItem(it) {
    const targetName = it.rawName || it.name;
    const destPath = it.classification?.destFile;
    const spec = destPath ? `${targetName}:${destPath}` : targetName;
    const args = [moverScript, file, spec, "--move", "--verbose"];

    if(it.argClosures?.length) {
      args.push(`--lift-arg=${targetName}:${it.argClosures.join(",")}`);
    }
    if(it.stateClosures?.length) {
      args.push(`--lift-state=${targetName}:${it.stateClosures.join(",")}`);
    }

    /* Foreground handoff: tear down TUI, clear, run mover, exit with its status. */
    restore();
    stdout.write(CLEAR);
    const res = spawnSync("bun", args, { stdio: "inherit" });
    if(res.error) console.error(`extract-js: failed to launch ${semanticQjsm} ${moverScript}: ${res.error.message}`);
    process.exit(res.error ? 1 : (res.status ?? 1));
  }

  function confirmDestPopover() {
    const dp = state.destPopover;
    if(!dp) return;
    const choice = dp.candidates[dp.cursor];
    if(!choice) return;
    state.destPopover = null;

    if(dp.target?.type === "decl") {
      state.plan.decls[dp.target.name] = { mode: "move", dest: relPath(choice.destFile) };
      flash(`${dp.target.name} -> ${relPath(choice.destFile)}`);
      return replan();
    }

    dp.item.classification = {
      ...dp.item.classification,
      destFile: choice.destFile,
      destDir: choice.destDir,
      isNewFile: choice.isNewFile,
      label: choice.label,
      score: choice.score,
      reasons: [...(choice.reasons || []), "manual-override"],
    };
    dp.item.destLabel = choice.label;
    /* the step of this function (if it is in the plan) follows */
    const own = dp.item.rawName || dp.item.name;
    const i = dp.target?.type === "step" ? dp.target.index : state.plan.steps.findIndex(st => st.names.includes(own));
    if(i >= 0) setStepDest(i, choice.destFile);
    else {
      flash(`${own} -> ${relPath(choice.destFile)}`);
      scheduleRender();
    }
  }

  /* ---- Actions ------------------------------------------------------------ */
  function flash(msg) {
    state.message = msg;
    state.messageUntil = Date.now() + 2500;
    scheduleRender();
  }

  function moveCursor(delta) {
    const list = activeList();
    if(list.length === 0) return;
    state.cursor = Math.max(0, Math.min(list.length - 1, state.cursor + delta));
    const it = list[state.cursor];
    ensureVisible(it);
    if(state.popover) state.popoverItem = it;
    scheduleRender();
  }

  function scrollFine(delta) {
    state.scrollTop = Math.max(0, Math.min(totalLines - 1, state.scrollTop + delta));
    scheduleRender();
  }

  function ensureVisible(it) {
    if(!it) return;
    const vRows = viewportRows();

    let preambleStart = it.startLine;
    while(preambleStart > 1) {
      const prev = sourceLine(preambleStart - 1).trim();
      if(prev === "" || prev.startsWith("//") || prev.startsWith("*") || prev.startsWith("/*") || prev.startsWith("*/")) {
        preambleStart--;
      } else {
        break;
      }
    }
    while(preambleStart < it.startLine && sourceLine(preambleStart).trim() === "") {
      preambleStart++;
    }

    const blockStart = preambleStart;
    const blockEnd = it.endLine;
    const blockHeight = blockEnd - blockStart + 1;

    if(blockHeight >= vRows) {
      state.scrollTop = Math.max(0, blockStart - 1);
      return;
    }

    if(blockStart < state.scrollTop + 1) {
      state.scrollTop = Math.max(0, blockStart - 1);
    }

    const visibleBottomLine = state.scrollTop + vRows;
    if(blockEnd > visibleBottomLine) {
      state.scrollTop = Math.max(0, blockEnd - vRows);
    }

    state.scrollTop = Math.max(0, Math.min(state.scrollTop, Math.max(0, totalLines - vRows)));
  }

  function toggleSelect() {
    const it = activeList()[state.cursor];
    const m = planItemOf(it);
    if(!m) return flash(`${it?.name ?? "?"} is not migratable here`);
    if(planPos().has(m.name)) removeName(m.name);
    else addCurrent(false);
  }

  function jumpToItem(item, push = true) {
    const list = activeList();
    if(!item) return;
    const idx = list.indexOf(item);
    if(idx >= 0) {
      if(push) state.jumpStack.push({ cursor: state.cursor, scrollTop: state.scrollTop });
      state.cursor = idx;
      state.popoverItem = item;
      ensureVisible(item);
      scheduleRender();
    }
  }

  function jumpToCaller() {
    const list = activeList();
    const it = list[state.cursor];
    if(!it) return;
    const calls = callSitesByName.get(it.rawName || it.name) ?? [];
    if(calls.length === 0) {
      flash(`no call sites for ${it.name}`);
      return;
    }
    state._callIdx = ((state._callIdx ?? -1) + 1) % calls.length;
    const cs = calls[state._callIdx];
    const line = offsetToLine(cs.callNode.start);
    state.jumpStack.push({ cursor: state.cursor, scrollTop: state.scrollTop });
    state.scrollTop = Math.max(0, line - 3);
    const enclosing = cs.enclosingFn ? itemAtOffset(cs.enclosingFn.start) : null;
    if(enclosing) {
      const idx = activeList().indexOf(enclosing);
      state.cursor = idx >= 0 ? idx : list.indexOf(enclosing);
      ensureVisible(enclosing);
    } else {
      state.scrollTop = Math.max(0, line - 3);
    }
    flash(`call site ${state._callIdx + 1}/${calls.length} at line ${line}`);
    scheduleRender();
  }

  function jumpBack() {
    const prev = state.jumpStack.pop();
    if(!prev) return;
    state.cursor = prev.cursor;
    state.scrollTop = prev.scrollTop;
    scheduleRender();
  }

  function openPopover(kind) {
    const it = navigableItems[state.cursor];
    if(!it) return;
    if(state.popover === kind && state.popoverItem === it) {
      state.popover = null;
      state.popoverItem = null;
      state.focus = "source";
    } else {
      state.popover = kind;
      state.popoverItem = it;
      state.popoverScroll = 0;
      state.focus = "popover";
    }
    scheduleRender();
  }

  function closePopover() {
    state.popover = null;
    state.popoverItem = null;
    state.focus = "source";
    scheduleRender();
  }

  function queueSemanticForSelected() {
    if(!useSemantic) return;
    const targets =
      state.selected.size > 0
        ? [...state.selected]
        : (() => {
            const it = activeList()[state.cursor];
            return it ? [it] : [];
          })();
    for(const it of targets) {
      semanticApplied.delete(it);
      semanticStatus.delete(it);
      ensureSemanticForItem(it);
    }
  }

  /* ---- Input handling ----------------------------------------------------- */
  /* ---- Migration planner: plan state, "needs" rows, actions --------------- */
  const planModel = buildPlanModel();
  const PLAN_FILE = path.resolve(".migration-plan.json");
  const PLAN_SCRIPT = path.resolve(".migration-plan.sh");
  const relPath = f => path.relative(process.cwd(), f);
  const itemByRaw = new Map(navigableItems.map(i => [i.rawName || i.name, i]));
  const planItemOf = it => planModel.items[it?.rawName || it?.name] ?? null;
  let planResolved = null;
  state.plan = (() => {
    try {
      const s = normalizeSpec(JSON.parse(fs.readFileSync(PLAN_FILE, "utf8")));
      if(s.source && path.resolve(s.source) !== path.resolve(file)) return normalizeSpec({ source: file });
      return s;
    } catch {
      return normalizeSpec({ source: file });
    }
  })();
  state.plan.source = file;
  state.openPanes = ["needs", "plan"];
  state.needsCursor = 0;
  state.planCursor = 0;
  state.confirmRun = 0;

  function resolveNow() {
    planResolved = resolvePlan(planModel, state.plan);
    state.selected = new Set(state.plan.steps.flatMap(s => s.names).map(n => itemByRaw.get(n)).filter(Boolean));
  }
  function replan() {
    resolveNow();
    try {
      fs.writeFileSync(PLAN_FILE, JSON.stringify(state.plan, null, 2) + "\n");
    } catch {}
    scheduleRender();
  }
  resolveNow();

  const planPos = () => {
    const pos = new Map();
    state.plan.steps.forEach((s, i) => s.names.forEach(n => pos.set(n, i)));
    return pos;
  };

  /* what the migration of one function needs, as rows; rows with `act` take decisions */
  function needsRows(it) {
    const m = planItemOf(it);
    const rows = [];
    const B = C.bold;
    const R = C.reset;
    const D = C.dim;
    const head = t => rows.push({ text: B + t + R, blank: rows.length > 0 });
    if(!m) {
      rows.push({ text: D + "not migratable here (it has migratable children, or its name is not unique)" + R });
      return rows;
    }
    const pos = planPos();
    const at = pos.get(m.name);
    rows.push({ text: at !== undefined ? `${C.green}in the plan${R}: step ${at + 1} -> ${state.plan.steps[at].dest}` : `${D}not in the plan: Space adds it, Alt-a adds it with its dependencies${R}` });
    rows.push({ text: `${D}destination: ${R}${at !== undefined ? state.plan.steps[at].dest : m.dest}${D}  (Enter in the source list changes it)${R}` });
    if(m.fnDeps.length) {
      head("Migrate first");
      for(const d of m.fnDeps) {
        const dp = pos.get(d);
        rows.push({ text: dp !== undefined && (at === undefined || dp < at) ? `  ${C.green}✓${R} ${d}  ${D}step ${dp + 1}${R}` : `  ${C.red}✗${R} ${d}  ${D}${dp === undefined ? "not in the plan" : `step ${dp + 1}, after this one`}${R}` });
      }
    }
    /* top-level declarations the function needs, with what they need */
    const names = [];
    const queue = [...m.topDeps];
    while(queue.length) {
      const t = queue.shift();
      if(names.includes(t) || !planModel.decls[t]) continue;
      names.push(t);
      for(const n of planModel.decls[t].needs) if(planModel.decls[n]) queue.push(n);
    }
    if(names.length) {
      head("Top-level declarations  (a argument · m move to… · r default)");
      for(const t of names) {
        const dc = planModel.decls[t];
        const chosen = state.plan.decls[t];
        const eff = planResolved?.decls[t];
        const fate = chosen ? (chosen.mode === "arg" ? "argument" : `move -> ${chosen.dest}`) : eff ? `${eff.mode === "arg" ? "argument" : `move -> ${eff.dest}${eff.along ? " (along)" : ""}`} (default)` : "default: moves along";
        const wr = dc.writes.simple || dc.writes.complex ? ` · writes ${dc.writes.simple} "=" ${dc.writes.complex} "++/+="` : "";
        rows.push({ text: `  ${C.cyan}${t}${R}  ${D}${dc.isVar ? "variable" : "function"} · ${dc.users.length} user(s)${wr}${R}`, act: { kind: "decl", name: t } });
        rows.push({ text: `      ${chosen ? C.yellow : D}${fate}${R}`, cont: true });
      }
    }
    const cl = Object.entries(m.closures);
    if(cl.length) {
      head("Closure variables  (a arg · s state · h helper · r default)");
      for(const [v, strat] of cl) {
        const key = `${m.name}.${v}`;
        const chosen = state.plan.closures[key];
        rows.push({ text: `  ${C.cyan}${v}${R}  ${chosen ? C.yellow + chosen + R : D + strat + " (default)" + R}`, act: { kind: "closure", name: v, key, strat } });
      }
    }
    const errs = (planResolved?.errors ?? []).filter(e => e.includes(m.name) || names.some(t => e.startsWith(t)));
    if(errs.length) {
      head("Problems");
      for(const e of errs) rows.push({ text: `  ${C.red}${e}${R}` });
    }
    return rows;
  }
  const needsActionable = it => needsRows(it).filter(r => r.act);

  function planLines() {
    const R = C.reset;
    const D = C.dim;
    const lines = [];
    const steps = planResolved?.steps ?? [];
    lines.push(`${C.bold}Plan${R}  ${D}${state.plan.steps.length} chosen · ${steps.length} steps${(planResolved?.errors.length ?? 0) ? ` · ${C.red}${planResolved.errors.length} problem(s)${R}${D}` : ""}${R}`);
    if(!steps.length) lines.push(D + "  empty: Space on a function adds it" + R);
    steps.forEach((st, i) => {
      const own = st.kind === "fn" ? state.plan.steps.findIndex(s => s.names[0] === st.names[0]) : -1;
      const cur = own >= 0 && own === state.planCursor && state.focus === "plan";
      const how = [...Object.entries(st.liftArg).map(([f, v]) => `arg ${v.join(",")}`), ...Object.entries(st.liftHelper).map(([f, v]) => `helper ${v.join(",")}`), ...Object.entries(st.liftState).map(([f, v]) => `state ${v.join(",")}`)].join("; ");
      const line = `${String(i + 1).padStart(2)}. ${st.kind === "state" ? C.magenta + "state " + R : ""}${C.cyan}${st.names.join("+")}${R} ${D}-> ${st.dest}${how ? `  [${how}]` : ""}${R}`;
      lines.push((cur ? C.bgCursor : "") + (own >= 0 ? "▶ " : "  ") + line + (cur ? R : ""));
    });
    for(const w of planResolved?.warnings ?? []) lines.push(`${C.yellow}warning: ${w}${R}`);
    for(const e of planResolved?.errors ?? []) lines.push(`${C.red}${e}${R}`);
    lines.push("");
    lines.push(D + "Plan keys: ↑↓ step · [ ] move · x remove · Enter dest · j jump · w write · g run" + R);
    return lines;
  }

  /* ---- plan actions ---- */
  function destOfItem(name) {
    const it = itemByRaw.get(name);
    return it ? relPath(it.classification.destFile) : planModel.items[name]?.dest;
  }
  function addCurrent(withDeps) {
    const it = activeList()[state.cursor];
    const m = planItemOf(it);
    if(!m) return flash(`${it?.name ?? "?"} is not migratable here`);
    if(planPos().has(m.name)) return flash(`${m.name} is in the plan already`);
    if(withDeps) {
      const r = addWithDeps(planModel, state.plan, m.name, destOfItem);
      state.plan = r.spec;
      flash(`added ${r.added.join(" → ")}`);
    } else {
      const c = canSelect(planModel, state.plan, m.name);
      if(!c.ok) return flash(`${m.name} ${c.why}; Alt-a adds them first`);
      state.plan.steps.push({ names: [m.name], dest: destOfItem(m.name) });
      flash(`added ${m.name}`);
    }
    replan();
  }
  function removeName(name) {
    const r = removeWithDependents(planModel, state.plan, name);
    state.plan = r.spec;
    flash(r.dropped.length > 1 ? `removed ${r.dropped.join(", ")} (they depend on ${name})` : `removed ${name}`);
    state.planCursor = Math.max(0, Math.min(state.planCursor, state.plan.steps.length - 1));
    replan();
  }
  function setStepDest(i, destAbs) {
    state.plan.steps[i].dest = relPath(destAbs);
    replan();
  }
  function writePlan() {
    replan();
    if(planResolved.errors.length) return flash(`${planResolved.errors.length} problem(s): ${planResolved.errors[0]}`);
    fs.writeFileSync(PLAN_SCRIPT, buildScriptFromSteps(planResolved) + "\n");
    flash(`wrote ${relPath(PLAN_FILE)} and ${relPath(PLAN_SCRIPT)} (${planResolved.steps.length} steps)`);
    return true;
  }
  function runPlan() {
    if(!planResolved.steps.length) return flash("the plan is empty");
    if(state.confirmRun < Date.now()) {
      state.confirmRun = Date.now() + 5000;
      return flash(`press g again within 5 s to run ${planResolved.steps.length} steps on ${path.basename(file)} (backups; rollback: sh ${relPath(PLAN_SCRIPT)} rollback)`);
    }
    if(!writePlan()) return;
    restore();
    stdout.write(CLEAR);
    const res = spawnSync("sh", [PLAN_SCRIPT], { stdio: "inherit" });
    process.exit(res.error ? 1 : (res.status ?? 1));
  }
  function openDeclDestPopover(name) {
    const dc = planModel.decls[name];
    const stmt = topLevelDeclNodes.get(name);
    if(!dc || !stmt) return;
    const firstUser = state.plan.steps.find(s => s.names.some(n => planModel.items[n]?.topDeps.includes(name)));
    const pseudo = {
      name,
      rawName: name,
      start: stmt.start,
      end: stmt.end,
      node: stmt,
      deps: { imports: new Set(), closures: new Map(), globals: new Set(), topDeps: new Set(), referencedOneliners: new Set() },
      classification: { label: firstUser ? `${firstUser.dest} (ex)` : "(choose)", destFile: firstUser ? path.resolve(firstUser.dest) : "", destDir: "", isNewFile: false, score: 0, reasons: ["first user"] },
    };
    const candidates = destinationCandidates(pseudo);
    state.destPopover = { item: pseudo, candidates, cursor: 0, scroll: 0, target: { type: "decl", name } };
    scheduleRender();
  }

  /* keys of the "needs" and "plan" panes; true when consumed */
  function plannerKey(s) {
    if(state.focus === "needs") {
      const it = activeList()[state.cursor];
      const rows = needsActionable(it);
      const row = rows[state.needsCursor];
      if(s === "\x1b[A" || s === "\x1bOA") return (state.needsCursor = Math.max(0, state.needsCursor - 1), scheduleRender(), true);
      if(s === "\x1b[B" || s === "\x1bOB") return (state.needsCursor = Math.min(rows.length - 1, state.needsCursor + 1), scheduleRender(), true);
      if(!row) return false;
      const { act } = row;
      if(act.kind === "decl") {
        if(s === "a") return ((state.plan.decls[act.name] = { mode: "arg" }), replan(), true);
        if(s === "m" || s === "\r") return (openDeclDestPopover(act.name), true);
        if(s === "r") return (delete state.plan.decls[act.name], replan(), true);
      } else {
        const set = v => ((state.plan.closures[act.key] = v), replan(), true);
        if(s === "a") return set("arg");
        if(s === "s") return set("state");
        if(s === "h") return set("helper");
        if(s === "r") return (delete state.plan.closures[act.key], replan(), true);
      }
      return false;
    }
    if(state.focus === "plan") {
      const n = state.plan.steps.length;
      if(s === "\x1b[A" || s === "\x1bOA") return (state.planCursor = Math.max(0, state.planCursor - 1), scheduleRender(), true);
      if(s === "\x1b[B" || s === "\x1bOB") return (state.planCursor = Math.min(n - 1, state.planCursor + 1), scheduleRender(), true);
      const step = state.plan.steps[state.planCursor];
      if(s === "w") return (writePlan(), true);
      if(s === "g") return (runPlan(), true);
      if(!step) return false;
      if(s === "[" || s === "]") {
        const r = moveStep(planModel, state.plan, state.planCursor, s === "[" ? -1 : 1);
        if(!r.ok) return (flash(r.why), true);
        state.plan = r.spec;
        state.planCursor += s === "[" ? -1 : 1;
        return (replan(), true);
      }
      if(s === "x" || s === "\x1b[3~") return (removeName(step.names[0]), true);
      if(s === "j") {
        const it = itemByRaw.get(step.names[0]);
        if(it) jumpToItem(it);
        return true;
      }
      if(s === "\r") {
        const it = itemByRaw.get(step.names[0]);
        if(!it) return true;
        const candidates = destinationCandidates(it);
        state.destPopover = { item: it, candidates, cursor: 0, scroll: 0, target: { type: "step", index: state.planCursor } };
        scheduleRender();
        return true;
      }
    }
    return false;
  }

  function handleKey(buf) {
    const s = buf.toString("utf8");

    /* Destination popover is modal and takes priority */
    if(state.destPopover) {
      const dp = state.destPopover;
      const { h } = destPopoverLayout();
      const bodyH = Math.max(1, h - 3);

      if(s === "\x1b[A" || s === "\x1bOA") {
        dp.cursor = Math.max(0, dp.cursor - 1);
        if(dp.cursor < dp.scroll) dp.scroll = dp.cursor;
        scheduleRender();
        return;
      }
      if(s === "\x1b[B" || s === "\x1bOB") {
        dp.cursor = Math.min(dp.candidates.length - 1, dp.cursor + 1);
        if(dp.cursor >= dp.scroll + bodyH) dp.scroll = dp.cursor - bodyH + 1;
        scheduleRender();
        return;
      }
      if(s === "\x1b[5~") {
        dp.cursor = Math.max(0, dp.cursor - bodyH);
        if(dp.cursor < dp.scroll) dp.scroll = dp.cursor;
        scheduleRender();
        return;
      }
      if(s === "\x1b[6~") {
        dp.cursor = Math.min(dp.candidates.length - 1, dp.cursor + bodyH);
        if(dp.cursor >= dp.scroll + bodyH) dp.scroll = dp.cursor - bodyH + 1;
        scheduleRender();
        return;
      }
      if(s === "\r" || s === "\n") {
        if(state.searchActive) {
          state.searchActive = false;
          state.searchPopoverDismissed = false;
          scheduleRender();
          return;
        }
        confirmDestPopover();
        return;
      }
      if(s === "\x1b") {
        closeDestPopover();
        return;
      }
      return;
    }

    /* the planner panes take their own keys (before the list and search handling) */
    if((state.focus === "needs" || state.focus === "plan") && plannerKey(s)) return;

    /* While the search popover is active, ↑/↓ navigate the matches and keep
       the highlighted row visible inside the popover. */
    if((state.searchActive || state.search.length > 0) && (s === "\x1b[A" || s === "\x1bOA" || s === "\x1b[B" || s === "\x1bOB")) {
      const list = activeList();
      if(list.length === 0) return;
      const dir = s === "\x1b[A" || s === "\x1bOA" ? -1 : 1;
      state.cursor = Math.max(0, Math.min(list.length - 1, state.cursor + dir));

      const { h } = searchPopoverLayout();
      const bodyH = Math.max(1, h - 3);
      const cur = state.cursor;
      const scroll = state.searchPopoverScroll;
      if(cur < scroll) state.searchPopoverScroll = cur;
      else if(cur >= scroll + bodyH) state.searchPopoverScroll = cur - bodyH + 1;
      state.searchPopoverScroll = Math.max(0, state.searchPopoverScroll);

      const it = list[state.cursor];
      if(it) {
        ensureVisible(it);
        if(state.popover) state.popoverItem = it;
      }
      scheduleRender();
      return;
    }

    /* PgUp / PgDn in the search popover */
    if((state.searchActive || state.search.length > 0) && (s === "\x1b[5~" || s === "\x1b[6~")) {
      const { h } = searchPopoverLayout();
      const bodyH = Math.max(1, h - 3);
      const step = Math.max(1, bodyH - 1);
      const dir = s === "\x1b[5~" ? -1 : 1;
      const list = activeList();
      const maxScroll = Math.max(0, list.length - bodyH);
      state.searchPopoverScroll = Math.max(0, Math.min(maxScroll, state.searchPopoverScroll + dir * step));
      scheduleRender();
      return;
    }

    /* Mouse SGR: \x1b[<b;x;yM or m */
    if(s.startsWith("\x1b[<")) {
      const m = s.match(/^\x1b\[<(\d+);(\d+);(\d+)([Mm])/);
      if(m) {
        const btn = parseInt(m[1], 10);
        const col = parseInt(m[2], 10) - 1;
        const row = parseInt(m[3], 10) - 1;
        handleMouse(btn, col, row, m[4] === "M");
        return;
      }
    }
    /* Shift+Arrow */
    if(s === "\x1b[1;2A" || s === "\x1b[a") {
      moveCursor(-1);
      return;
    }
    if(s === "\x1b[1;2B" || s === "\x1b[b") {
      moveCursor(1);
      return;
    }

    /* Alt+Arrow */
    if(s === "\x1b[1;3A" || s === "\x1b\x1b[A") {
      if(state.focus === "popover") {
        state.popoverScroll = Math.max(0, state.popoverScroll - 1);
        scheduleRender();
      } else scrollFine(-1);
      return;
    }
    if(s === "\x1b[1;3B" || s === "\x1b\x1b[B") {
      if(state.focus === "popover") {
        state.popoverScroll++;
        scheduleRender();
      } else scrollFine(1);
      return;
    }

    /* Escape sequences */
    if(s === "\x1b[A" || s === "\x1bOA") {
      if(state.focus === "popover") {
        state.popoverScroll = Math.max(0, state.popoverScroll - 1);
        scheduleRender();
      } else moveCursor(-1);
      return;
    }
    if(s === "\x1b[B" || s === "\x1bOB") {
      if(state.focus === "popover") {
        state.popoverScroll++;
        scheduleRender();
      } else moveCursor(1);
      return;
    }
    if(s === "\x1b[5~") {
      state.scrollTop = Math.max(0, state.scrollTop - viewportRows());
      scheduleRender();
      return;
    }
    if(s === "\x1b[6~") {
      state.scrollTop = Math.min(totalLines - 1, state.scrollTop + viewportRows());
      scheduleRender();
      return;
    }
    if(s === "\x1b[H" || s === "\x1b[1~") {
      state.scrollTop = 0;
      scheduleRender();
      return;
    }
    if(s === "\x1b[F" || s === "\x1b[4~") {
      state.scrollTop = Math.max(0, totalLines - viewportRows());
      scheduleRender();
      return;
    }

    if(s === "\x03") {
      restore();
      process.exit(0);
    }

    /* Tab / Shift-Tab cycles focus */
    if(s === "\t" || s === "\x1b[Z") {
      const shift = s === "\x1b[Z";
      const order = ["source", ...panesToShow()];
      const i = order.indexOf(state.focus);
      state.focus = order[(i + (shift ? -1 : 1) + order.length) % order.length];
      scheduleRender();
      return;
    }
    /* the planner panes take their own keys */
    if((state.focus === "needs" || state.focus === "plan") && plannerKey(s)) return;
    /* Scroll focused pane */
    if((s === "\x1b[5~" || s === "\x1b[6~" || s === "\x1b[A" || s === "\x1b[B") && state.focus !== "source") {
      const step = s === "\x1b[5~" || s === "\x1b[6~" ? Math.max(1, viewportRows() - 2) : 1;
      const dir = s === "\x1b[A" || s === "\x1b[5~" ? -1 : 1;
      setPaneScroll(state.focus, paneScrollOf(state.focus) + dir * step);
      scheduleRender();
      return;
    }
    if(s === " ") {
      if(state.focus === "source") toggleSelect();
      return;
    }
    if(s === "\x7f" || s === "\b") {
      if(state.search.length > 0) {
        updateSearch(state.search.slice(0, -1), "del");
      }
      return;
    }

    if(s === "\x1b") {
      if(state.focus === "needs" || state.focus === "plan") {
        state.focus = "source";
        scheduleRender();
        return;
      }
      if(state.popover) {
        closePopover();
        return;
      }
      const searchPopoverVisible = (state.searchActive || state.search.length > 0) && !state.searchPopoverDismissed;
      if(searchPopoverVisible) {
        state.searchPopoverDismissed = true;
        scheduleRender();
        return;
      }
      if(state.search.length > 0) {
        updateSearch("", "del");
        return;
      }
      return;
    }
    if(s === "\r") {
      if(state.searchActive) {
        state.searchActive = false;
        scheduleRender();
      } else if(state.focus === "source") {
        openDestPopover();
      }
      return;
    }

    /* Modifier chords for actions */
    if(s === "\x13" || s === "\x1bs") {
      addCurrent(false);
      return;
    }
    if(s === "\x1bm") {
      const list = activeList();
      if(list[state.cursor]) {
        const it = list[state.cursor];
        semanticApplied.delete(it);
        semanticStatus.delete(it);
        if(!state.selected.has(it)) state.selected.add(it);
        queueSemanticForSelected();
      }
      return;
    }
    if(s === "\x1ba") {
      addCurrent(true);
      return;
    }
    if(s === "\x1br") {
      const it = activeList()[state.cursor];
      if(it) runMoveForItem(it); /* never returns */
      return;
    }
    if(s === "\x1bw") {
      writePlan();
      return;
    }
    if(s === "\x1bg") {
      runPlan();
      return;
    }
    if(s === "\x1b1") {
      openPopover("closures");
      return;
    }
    if(s === "\x1b2") {
      openPopover("globals");
      return;
    }
    if(s === "\x1b3") {
      openPopover("imports");
      return;
    }
    if(s === "\x1b4") {
      openPopover("deps");
      return;
    }
    if(s === "\x1b5") {
      openPopover("semantic");
      return;
    }
    if(s === "\x1bb") {
      jumpBack();
      return;
    }

    /* Printable characters feed the live search pattern */
    if(state.focus === "source" && s.length === 1) {
      const code = s.charCodeAt(0);
      if(code >= 0x20 && code < 0x7f && s !== " ") {
        updateSearch(state.search + s, "add");
        return;
      }
    }

    switch (s) {
      case "\x03":
      case "q":
        restore();
        process.exit(0);
        break;
      case " ":
        if(state.focus === "source") toggleSelect();
        break;
      case "\r":
        if(state.focus === "source") openDestPopover();
        break;
      case "\t":
        if(state.popover) state.focus = state.focus === "source" ? "popover" : "source";
        scheduleRender();
        break;
      case "\x1b":
        if(state.popover) closePopover();
        break;
    }
    scheduleRender();
  }

  function handleMouse(btn, col, row, press) {
    if(!press) return;

    /* Destination popover is modal */
    const dp = state.destPopover;
    if(dp) {
      const { x, y, w, h } = destPopoverLayout();
      const over = col >= x && col < x + w && row >= y && row < y + h;
      if(!over) return;
      const bodyH = Math.max(1, h - 3);
      if(btn === 64) {
        dp.cursor = Math.max(0, dp.cursor - 1);
        if(dp.cursor < dp.scroll) dp.scroll = dp.cursor;
        scheduleRender();
        return;
      }
      if(btn === 65) {
        dp.cursor = Math.min(dp.candidates.length - 1, dp.cursor + 1);
        if(dp.cursor >= dp.scroll + bodyH) dp.scroll = dp.cursor - bodyH + 1;
        scheduleRender();
        return;
      }
      if(btn === 0) {
        const local = row - y - 2;
        if(local >= 0) {
          const idx = dp.scroll + local;
          if(idx >= 0 && idx < dp.candidates.length) {
            dp.cursor = idx;
            scheduleRender();
          }
        }
        return;
      }
      return;
    }

    const searchPopoverVisible = (state.searchActive || state.search.length > 0) && !state.searchPopoverDismissed;
    const overSearchPopover = searchPopoverVisible && cellInSearchPopover(col, row);

    /* Wheel: search popover > side pane > source */
    if(btn === 64 || btn === 65) {
      const delta = btn === 64 ? -3 : 3;

      if(overSearchPopover) {
        const list = activeList();
        const { h } = searchPopoverLayout();
        const bodyH = Math.max(1, h - 3);
        const maxScroll = Math.max(0, list.length - bodyH);
        state.searchPopoverScroll = Math.max(0, Math.min(maxScroll, state.searchPopoverScroll + delta));
        scheduleRender();
        return;
      }

      const paneName = paneAtCell(col, row);
      if(paneName) {
        scrollPaneBy(paneName, delta);
        return;
      }
      state.scrollTop = Math.max(0, Math.min(totalLines - 1, state.scrollTop + delta));
      scheduleRender();
      return;
    }

    if(btn !== 0) return;

    /* Left click inside the search popover: select the clicked match */
    if(overSearchPopover) {
      const list = activeList();
      const { y } = searchPopoverLayout();
      const localRow = row - y - 2;
      if(localRow >= 0) {
        const idx = state.searchPopoverScroll + localRow;
        if(idx >= 0 && idx < list.length) {
          state.cursor = idx;
          const it = list[idx];
          ensureVisible(it);
          state.popoverItem = it;
          scheduleRender();
        }
      }
      return;
    }

    /* Click on a file:line link? */
    const link = linkAtCell(col, row);
    if(link) {
      openFileAtLine(link.file, link.line);
      return;
    }

    /* Left click over a side pane focuses it */
    const clickedPane = paneAtCell(col, row);
    if(clickedPane) {
      state.focus = clickedPane;
      scheduleRender();
      return;
    }

    /* Row in source viewport? */
    const mainRow = row - HEADER_ROWS;
    if(mainRow < 0 || mainRow >= viewportRows()) return;
    const lineNo = state.scrollTop + mainRow + 1;
    const item = itemAtLine(lineNo);
    if(item) {
      const list = activeList();
      const idx = list.indexOf(item);
      if(idx >= 0) {
        state.cursor = idx;
        state.popoverItem = item;
        scheduleRender();
      }
    }
  }

  /* ---- Search filtering --------------------------------------------------- */
  function activeList() {
    const q = state.search;
    if(!q) return navigableItems;

    if(q.startsWith("/") && q.lastIndexOf("/") > 0) {
      const last = q.lastIndexOf("/");
      try {
        const re = new RegExp(q.slice(1, last), q.slice(last + 1));
        return navigableItems.filter(it => re.test(it.name) || re.test(it.rawName || ""));
      } catch {
        return navigableItems;
      }
    }

    if(q.includes("*") || q.includes("?")) {
      const escaped = q
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*")
        .replace(/\?/g, ".");
      const re = new RegExp(escaped, "i");
      return navigableItems.filter(it => {
        const cands = [it.name, it.rawName || "", it.className ? `${it.className}.${it.rawName || ""}` : "", it.parent ? `${it.parent}.${it.rawName || ""}` : ""];
        return cands.some(c => c && re.test(c));
      });
    }

    const needle = q.toLowerCase();
    return navigableItems.filter(it => {
      const cands = [it.name, it.rawName || "", it.parent ? `${it.parent}.${it.rawName || ""}` : ""];
      return cands.some(c => c && c.toLowerCase().includes(needle));
    });
  }

  function updateSearch(newQuery, mode) {
    const prevItem = activeList()[state.cursor];
    state.search = newQuery;
    state.searchActive = newQuery.length > 0;
    state.searchPopoverDismissed = false;
    state.searchPopoverScroll = 0;

    const list = activeList();
    if(list.length === 0) {
      state.cursor = 0;
      scheduleRender();
      return;
    }

    if(mode === "add") {
      state.cursor = 0;
    } else {
      const keptIdx = prevItem ? list.indexOf(prevItem) : -1;
      state.cursor = keptIdx >= 0 ? keptIdx : 0;
    }

    const cur = list[state.cursor];
    if(cur) {
      ensureVisible(cur);
      if(state.popover) state.popoverItem = cur;
    }
    scheduleRender();
  }

  const externalSymLocCache = new Map();

  function findSymbolLineInFile(absFile, symName) {
    const key = `${absFile}::${symName}`;
    if(externalSymLocCache.has(key)) return externalSymLocCache.get(key);
    try {
      if(!fs.existsSync(absFile)) {
        externalSymLocCache.set(key, null);
        return null;
      }
      const text = fs.readFileSync(absFile, "utf8");
      const mAst = parse(text, { sourceType: "module", module: true, next: true, loc: true });
      let found = null;
      walkAst(mAst.body, n => {
        if(found || !n || typeof n !== "object") return;
        if((n.type === "FunctionDeclaration" || n.type === "ClassDeclaration") && n.id?.name === symName) {
          found = n.loc?.start?.line ?? null;
        } else if(n.type === "VariableDeclarator" && n.id?.name === symName) {
          found = n.loc?.start?.line ?? null;
        } else if(n.type === "ExportNamedDeclaration" && n.declaration) {
          const dec = n.declaration;
          if(dec.id?.name === symName) found = dec.loc?.start?.line ?? null;
          for(const vd of dec.declarations || []) {
            if(vd.id?.name === symName) found = vd.loc?.start?.line ?? null;
          }
        }
      });
      externalSymLocCache.set(key, found);
      return found;
    } catch {
      externalSymLocCache.set(key, null);
      return null;
    }
  }

  function depSourceLabel(depName, enrichedDepItem) {
    try {
      if(enrichedDepItem?.startLine) {
        const abs = path.resolve(file);
        const base = path.basename(file);
        const line = enrichedDepItem.startLine;
        const label = `${base}:${line}`;
        return useColor ? `\x1b]8;;file://${abs}#L${line}\x1b\\\x1b[4m${label}\x1b[24m\x1b]8;;\x1b\\` : label;
      }

      const spec = importOriginByLocal.get(depName);
      if(!spec) return null;
      if(!spec.startsWith(".")) return spec;

      const absTarget = path.resolve(path.dirname(file), spec);
      const line = findSymbolLineInFile(absTarget, depName);
      const relLabel = spec.replace(/^\.\//, "");
      if(line) {
        const label = `${relLabel}:${line}`;
        return useColor ? `\x1b]8;;file://${absTarget}#L${line}\x1b\\\x1b[4m${label}\x1b[24m\x1b]8;;\x1b\\` : label;
      }
      return relLabel;
    } catch {
      return null;
    }
  }
  /* ---- Pane rendering ----------------------------------------------------- */
  function paneLines(name, it) {
    const deps = it.deps ?? { closures: new Map(), globals: new Set(), imports: new Set(), topDeps: new Set() };
    const classification = it.classification ?? {};
    const lines = [];
    const B = C.bold,
      R = C.reset,
      D = C.dim,
      CY = C.cyan,
      Y = C.yellow;

    const pushSection = title => {
      if(lines.length) lines.push("");
      lines.push(B + title + R);
    };

    if(name === "needs") {
      const rows = needsRows(it);
      const act = needsActionable(it);
      const cur = state.focus === "needs" ? act[state.needsCursor] : null;
      for(const r of rows) {
        if(r.blank) lines.push("");
        const hit = cur && r.act === cur.act;
        lines.push(hit ? C.bgCursor + "▶" + r.text + C.reset : (r.act ? " " : "") + r.text);
      }
      return lines;
    } else if(name === "plan") {
      return planLines();
    } else if(name === "closures") {
      pushSection(`Closures (${deps.closures.size})`);
      for(const [n, info] of deps.closures) {
        lines.push(`  ${CY}${n}${R} ${D}-> ${info.strategy}${R}`);
        if(info.declScope) lines.push(`    ${D}at: ${R}${info.declScope}`);
        lines.push(`    ${D}${info.reason}${R}`);
      }
    } else if(name === "globals") {
      pushSection(`Globals (${deps.globals.size})`);
      for(const g of deps.globals) lines.push(`  ${g}`);
    } else if(name === "imports") {
      pushSection(`Imports (${deps.imports.size})`);
      const byOrigin = new Map();
      for(const i of deps.imports) {
        const from = importOriginByLocal.get(i) ?? "(unknown)";
        if(!byOrigin.has(from)) byOrigin.set(from, []);
        byOrigin.get(from).push(i);
      }
      const groups = [...byOrigin.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
      for(const [from, names] of groups) {
        lines.push(`  ${D}${from}${R} ${CY}${names.join(", ")}${R}`);
      }
      pushSection(`Top deps (${deps.topDeps.size})`);
      for(const t of deps.topDeps) {
        const total = refCountByName.get(t) ?? 0;
        const inside = countRefsInNode(it.node, t);
        const others = Math.max(0, total - inside);
        lines.push(`  ${t}  ${D}(${others} other reference${others === 1 ? "" : "s"})${R}`);
      }
    } else if(name === "semantic") {
      const sem = classification.semantic;
      pushSection(`Semantic match`);
      if(!useSemantic) {
        lines.push(D + "  semantic mode is off" + R);
      } else if(!sem) {
        lines.push(D + `  status: ${semanticStatusOf(it)}` + R);
        lines.push(D + "  press alt+m to run now" + R);
      } else {
        const st = semanticStatusOf(it);
        lines.push(`  status: ${st}`);
        if(st === "running" && typeof sem.sim !== "number") {
          lines.push(D + "  querying…" + R);
        } else {
          const simStr = typeof sem.sim === "number" ? sem.sim.toFixed(4) : "—";
          const curStr = typeof sem.currentSim === "number" ? sem.currentSim.toFixed(4) : "—";
          const thrStr = typeof sem.threshold === "number" ? sem.threshold : semanticThresh;
          lines.push(`  sim: ${simStr} (thresh=${thrStr})`);
          lines.push(`  current: ${curStr}`);
        }
        if(sem.flagged) lines.push(Y + "  LOW — review destination" + R);
        if(sem.overriddenFrom) lines.push(Y + `  overridden from ${sem.overriddenFrom}` + R);
        if(sem.kind) lines.push(`  kind: ${sem.kind}`);
        if(sem.top?.length) {
          lines.push(B + "  top candidates" + R);
          for(const t of sem.top) lines.push(`    ${t.kind === "file" ? "file" : "dir "} ${t.path}  ${t.sim.toFixed(4)}`);
        }
      }
    } else if(name === "deps") {
      pushSection(`Depends on`);
      for(const d of depsGraph.get(it) ?? []) {
        const loc = depSourceLabel(d.rawName || d.name, d);
        lines.push(`  ${CY}${d.name}${R}${loc ? ` ${D}${loc}${R}` : ""}`);
      }
      pushSection(`Dependents`);
      for(const d of dependentsOf(it)) {
        const loc = depSourceLabel(d.rawName || d.name, d);
        lines.push(`  ${CY}${d.name}${R}${loc ? ` ${D}${loc}${R}` : ""}`);
      }
      const sem = it.classification.semantic;
      pushSection(`Semantic`);
      if(!useSemantic) lines.push(D + "  (disabled)" + R);
      else if(!sem) lines.push(D + `  ${semanticStatusOf(it)}…` + R);
      else {
        const st = semanticStatusOf(it);
        const simStr = typeof sem.sim === "number" ? sem.sim.toFixed(3) : "—";
        const top = sem.top?.map(t => `${t.path} ${t.sim.toFixed(2)}`).join(", ") ?? "";
        lines.push(`  status: ${st}`);
        lines.push(`  sim=${simStr}` + (sem.flagged ? Y + " LOW" + R : ""));
        if(sem.overriddenFrom) lines.push(Y + `  overridden from ${sem.overriddenFrom} (${sem.kind ?? "standard"})` + R);
        if(top) lines.push(D + `  top: ${top}` + R);
      }
    }
    return lines;
  }

  function renderPane(name, it, height, width, focused) {
    const out = [];
    if(height <= 0 || width <= 0) return out;

    const rawLines = it ? paneLines(name, it) : [C.dim + "(no item)" + C.reset];

    /* Wrap every logical line so nothing gets lost in the sidepane */
    const all = [];
    for(const line of rawLines) {
      for(const wrapped of wrapAnsi(line, width)) all.push(wrapped);
    }

    const total = all.length;
    const headerH = 1;
    const spacerH = 1;
    const bodyH = Math.max(0, height - headerH - spacerH);

    const maxScroll = Math.max(0, total - bodyH);
    const scroll = Math.min(paneScrollOf(name), maxScroll);
    setPaneScroll(name, scroll);

    const scrollInfo = total > bodyH ? ` ${scroll + 1}-${Math.min(total, scroll + bodyH)}/${total}` : ` ${total}`;
    const headRaw = ` ${name}${scrollInfo} `;
    const headText = padTo(truncTo(headRaw, width), width);
    const headStyle = focused ? C.bgCursor + C.bold : C.bold + C.cyan;
    out.push(headStyle + headText + C.reset);

    out.push(" ".repeat(width));

    for(let r = 0; r < bodyH; r++) {
      const idx = scroll + r;
      const line = idx < total ? all[idx] : "";
      out.push(padTo(line, width));
    }

    while(out.length < height) out.push(" ".repeat(width));
    return out.slice(0, height);
  }

  /* ---- Renderer ----------------------------------------------------------- */
  let renderScheduled = false;
  function scheduleRender() {
    if(renderScheduled) return;
    renderScheduled = true;
    setImmediate(() => {
      renderScheduled = false;
      render();
    });
  }
  scheduleRenderTui = scheduleRender;

  function render() {
    const { cols } = dims();
    const vRows = viewportRows();
    const out = [];
    out.push("\x1b[H");

    /* ---- Header (2 rows) ---- */
    const list = activeList();
    if(state.cursor >= list.length) state.cursor = Math.max(0, list.length - 1);
    const curItem = list[state.cursor] ?? navigableItems[state.cursor];
    const selCount = state.selected.size;
    const title = ` extract-js TUI  ${path.basename(file)}  `;

    const semDone = [...state.selected].filter(i => semanticStatus.get(i) === "done").length;
    const semTotal = state.selected.size;
    const semRunning = [...state.selected].filter(i => semanticStatus.get(i) === "running").length;
    const semQueued = [...state.selected].filter(i => semanticStatus.get(i) === "queued").length;
    const semPending = [...state.selected].filter(i => semanticStatusOf(i) === "pending").length;
    const semInfo = useSemantic
      ? semTotal
        ? `  sem: ${semDone}/${semTotal}` + (semRunning ? ` ▶${semRunning}` : "") + (semQueued ? ` ⏳${semQueued}` : "") + (semPending ? ` ·${semPending}` : "")
        : "  sem: lazy"
      : "  sem: off";

    const ctxLine = curItem && curItem.startLine >= state.scrollTop + 1 && curItem.startLine <= state.scrollTop + viewportRows() ? curItem.startLine : state.scrollTop + 1;
    const inner = itemAtOffset(lineToOffset(ctxLine));
    const outer = (() => {
      let best = null;
      for(const it of navigableItems) {
        if(ctxLine >= it.startLine && ctxLine <= it.endLine) best = it;
        else if(it.startLine > ctxLine) break;
      }
      return best;
    })();

    const NAME = C.yellowOrange ?? C.yellow;
    let breadcrumb;
    if(inner && outer && inner !== outer) {
      breadcrumb = NAME + outer.name + C.reset + C.cyan + " ╰─▶ " + inner.kind + " " + C.reset + NAME + inner.name + C.reset + C.cyan + "()" + C.reset;
    } else if(outer) {
      breadcrumb = C.cyan + outer.kind + " " + C.reset + NAME + outer.name + C.reset + C.cyan + "()" + C.reset;
    } else {
      breadcrumb = C.cyan + "(top-level)" + C.reset;
    }

    const declCount = state.search ? `${list.length}/${navigableItems.length}` : `${list.length}`;
    const rightStats = `${declCount} decls · ${selCount} selected${semInfo}`;
    const leftW = Math.max(10, cols - visLen(rightStats) - 2);
    const bcText = " " + breadcrumb;
    const bcShown = truncTo(bcText, leftW);
    const padCount = Math.max(0, leftW - visLen(bcShown));
    const line2 = bcShown + " ".repeat(padCount) + C.dim + rightStats + " " + C.reset;

    out.push(C.bold + C.cyan + padTo(title, cols) + C.reset);
    out.push(line2);

    linkCells = [];

    /* ---- Main area: source (left) + stacked panes (right) ---- */
    const { popW, srcW, visiblePanes, baseH, remainder } = panesLayout();

    const paneBuffers = visiblePanes.map((name, i) => {
      const h = baseH + (i < remainder ? 1 : 0);
      return renderPane(name, curItem, h, popW - 1, state.focus === name);
    });

    const paneRowMap = [];
    for(let p = 0; p < paneBuffers.length; p++) {
      for(let k = 0; k < paneBuffers[p].length; k++) paneRowMap.push({ p, k });
    }
    while(paneRowMap.length < vRows) paneRowMap.push(null);

    state.scrollTop = Math.max(0, Math.min(state.scrollTop, Math.max(0, totalLines - 1)));

    for(let r = 0; r < vRows; r++) {
      const lineNo = state.scrollTop + r + 1;
      let text = "";
      if(lineNo <= totalLines) {
        const raw = sourceLine(lineNo);
        let item = null;
        const cur = curItem;
        if(cur && lineNo >= cur.startLine && lineNo <= cur.endLine) {
          item = cur;
        } else if(state.selected.size > 0) {
          let bestSel = null;
          for(const s of state.selected) {
            if(lineNo >= s.startLine && lineNo <= s.endLine) {
              if(!bestSel || s.endLine - s.startLine > bestSel.endLine - bestSel.startLine) bestSel = s;
            }
          }
          item = bestSel ?? itemAtOffset(lineToOffset(lineNo));
        } else {
          item = itemAtOffset(lineToOffset(lineNo));
        }

        const isSel = !!(item && state.selected.has(item));
        const isCur = !!(item && item === curItem);
        const st = item ? semanticStatusOf(item) : "off";
        const semMark = !item ? " " : !state.selected.has(item) && st === "pending" ? " " : st === "done" ? "◆" : st === "error" ? "⚠" : st === "running" ? "…" : st === "off" ? " " : "·";
        const gutter = `${String(lineNo).padStart(5)} ${isSel ? "●" : isCur ? "▶" : " "}${semMark} `;

        let body;
        if(isCur) body = C.bgCursor + raw + C.reset;
        else if(isSel) body = C.bgSel + raw + C.reset;
        else body = raw;
        body = body.replace(/\t/g, "  ");
        text = C.dim + gutter + C.reset + body;
      } else {
        text = C.dim + "~" + C.reset;
      }

      let rowStr = padTo(truncTo(text, srcW), srcW);

      if(popW) {
        const map = paneRowMap[r];
        if(map) {
          rowStr += C.reset + " " + paneBuffers[map.p][map.k];
        } else {
          rowStr += " ".repeat(popW);
        }
      }
      out.push(rowStr);
      recordLinksInRow(rowStr, r + HEADER_ROWS);
    }

    /* ---- Destination popover (modal) ---- */
    if(state.destPopover) {
      const dp = state.destPopover;
      const { x, y, w, h } = destPopoverLayout();
      const bodyH = Math.max(1, h - 3);
      dp.scroll = Math.max(0, Math.min(dp.scroll, Math.max(0, dp.candidates.length - bodyH)));

      const inner = w - 2;
      const borderTop = C.dim + "╭" + "─".repeat(inner) + "╮" + C.reset;
      const titleRaw = ` move ${dp.item.name} to… `;
      const titleText = C.dim + "│" + C.reset + C.bgPop + C.bold + C.cyan + padTo(truncTo(titleRaw, inner), inner) + C.reset + C.dim + "│" + C.reset;
      const borderBot = C.dim + "╰" + "─".repeat(inner) + "╯" + C.reset;

      const rows = [borderTop, titleText];
      for(let r = 0; r < bodyH; r++) {
        const idx = dp.scroll + r;
        const cand = dp.candidates[idx];
        let line;
        if(!cand) line = "";
        else {
          const isCur = idx === dp.cursor;
          const marker = isCur ? "▶ " : "  ";
          const label = cand.label;
          const badge = cand.isNewFile ? C.magenta + "NEW" + C.reset : C.dim + `${cand.score}` + C.reset;
          const sem = cand.semantic?.sim != null ? ` ${C.dim}sim=${cand.semantic.sim.toFixed(2)}${C.reset}` : "";
          const originTag = cand.origin === "import" ? C.cyan + "IMP " + C.reset : cand.origin === "semantic" ? C.magenta + "SEM " + C.reset : cand.origin === "new" ? C.yellow + "NEW " + C.reset : "";
          const raw = `${marker}${label}  ${originTag}${badge}${sem}`;
          line = isCur ? C.bgCursor + raw + C.reset : raw;
        }
        const padded = C.bgPop + padTo(truncTo(line, inner), inner) + C.reset;
        rows.push(C.dim + "│" + C.reset + padded + C.dim + "│" + C.reset);
      }
      rows.push(borderBot);

      const viewportEnd = HEADER_ROWS + vRows;
      for(let i = 0; i < rows.length; i++) {
        const outIdx = y + i;
        if(outIdx < HEADER_ROWS || outIdx >= viewportEnd) continue;
        const under = out[outIdx] ?? "";
        const left = padTo(sliceVisible(under, 0, x), x);
        const right = padTo(sliceVisible(under, x + w, cols), cols - x - w);
        out[outIdx] = left + rows[i] + right;
      }
    }

    /* ---- Search matches popover (overlays source area, lower-left) ---- */
    const searchPopoverVisible = (state.searchActive || state.search.length > 0) && !state.searchPopoverDismissed;
    if(searchPopoverVisible) {
      const matches = activeList();
      const { x, y, w, h } = searchPopoverLayout();
      const content = searchPopoverLines();

      const bodyH = Math.max(1, h - 3);
      const maxScroll = Math.max(0, content.length - bodyH);
      state.searchPopoverScroll = Math.max(0, Math.min(state.searchPopoverScroll, maxScroll));
      const scroll = state.searchPopoverScroll;

      const inner = w - 2;
      const borderTop = C.dim + "╭" + "─".repeat(inner) + "╮" + C.reset;
      const headRaw = ` matches (${matches.length}) `;
      const headText = C.dim + "│" + C.reset + C.bgPop + C.cyan + padTo(truncTo(headRaw, inner), inner) + C.reset + C.dim + "│" + C.reset;
      const borderBot = C.dim + "╰" + "─".repeat(inner) + "╯" + C.reset;

      const popRows = [borderTop, headText];
      for(let r = 0; r < bodyH; r++) {
        const idx = scroll + r;
        const rawLine = idx < content.length ? content[idx] : "";
        const padded = C.bgPop + padTo(truncTo(rawLine, inner), inner) + C.reset;
        popRows.push(C.dim + "│" + C.reset + padded + C.dim + "│" + C.reset);
      }
      popRows.push(borderBot);

      const viewportEnd = HEADER_ROWS + vRows;
      for(let i = 0; i < popRows.length; i++) {
        const outIdx = y + i;
        if(outIdx < HEADER_ROWS || outIdx >= viewportEnd) continue;
        const under = out[outIdx] ?? "";
        const left = padTo(sliceVisible(under, 0, x), x);
        const right = padTo(sliceVisible(under, x + w, cols), cols - x - w);
        out[outIdx] = left + popRows[i] + right;
      }

      linkCells = linkCells.filter(l => !(l.row >= y && l.row < y + popRows.length && l.colEnd > x && l.colStart < x + w));
      for(let i = 0; i < popRows.length; i++) recordLinksInRow(popRows[i], y + i);
    }

    /* ---- Footer (2 rows): selection + key hints ---- */
    const selNames = [...state.selected]
      .map(i => i.name)
      .slice(0, 6)
      .join(", ");
    const nErr = planResolved?.errors.length ?? 0;
    const selLine = selCount
      ? ` plan: ${selNames}${selCount > 6 ? ` …+${selCount - 6}` : ""}  (${planResolved?.steps.length ?? 0} steps${nErr ? `, ${nErr} problem(s)` : ""})`
      : " plan: (empty — Space adds a function, Alt-a adds it with what it needs)";
    out.push(C.yellow + padTo(selLine, cols) + C.reset);

    if(state.searchActive || state.search.length > 0) {
      out.push(C.cyan + padTo(` / ${state.search}▏  (Esc clear · Enter keep)`, cols) + C.reset);
    } else {
      const hint =
        state.focus !== "source"
          ? state.focus === "needs"
            ? " needs: ↑↓ row · a argument · m move to… · s state · h helper · r default · Tab next pane · Esc source "
            : state.focus === "plan"
              ? " plan: ↑↓ step · [ ] move · x remove · Enter dest · j jump · w write · g run · Tab next pane · Esc source "
              : ` ↑↓/PgUp/PgDn scroll "${state.focus}" pane · Tab cycle panes · Esc back to source `
          : " type to search · ↑↓ move · Space add/remove · Alt-a add+deps · Enter dest · Tab needs/plan · Alt-w write · Alt-g run · Ctrl-C quit ";
      out.push(C.dim + padTo(hint, cols) + C.reset);
    }

    const now = Date.now();
    const msg = now < state.messageUntil ? state.message : "";
    out.push(C.green + padTo(" " + msg, cols) + C.reset);

    stdout.write(out.join(""));
  }

  /* ---- Input loop with SGR mouse consumption ------------------------------ */
  let pendingEsc = "";
  const SGR_MOUSE_RE = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;

  (async () => {
    for await(const chunk of stdin) {
      let s = pendingEsc + chunk.toString("utf8");
      pendingEsc = "";

      const lastEsc = s.lastIndexOf("\x1b");
      if(lastEsc !== -1) {
        const tail = s.slice(lastEsc);
        if(/^\x1b$/.test(tail) || /^\x1b\[$/.test(tail) || /^\x1b\[\d*$/.test(tail) || /^\x1b\[<\d*(;\d*)*$/.test(tail)) {
          pendingEsc = tail;
          s = s.slice(0, lastEsc);
        }
      }

      s = s.replace(SGR_MOUSE_RE, (_, b, x, y, kind) => {
        const button = parseInt(b, 10),
          col = parseInt(x, 10),
          row = parseInt(y, 10);
        if(kind === "M" && (button & 3) === 0 && !(button & 32)) handleMouseClickFallback(col, row);
        else if(kind === "M" && button & 64) handleMouseWheelFallback(col, row, (button & 3) === 0 ? -1 : 1);
        return "";
      });

      s = s.replace(/\x1b\[M[\s\S]{3}/g, "");
      if(!s) continue;

      let i = 0;
      while(i < s.length) {
        if(s[i] === "\x1b" && s[i + 1] === "[") {
          let j = i + 2;
          while(j < s.length && !(s.charCodeAt(j) >= 0x40 && s.charCodeAt(j) <= 0x7e)) j++;
          if(j < s.length) j++;
          handleKey(s.slice(i, j));
          i = j;
        } else if(s[i] === "\x1b" && s[i + 1] && s[i + 1] !== "[") {
          handleKey(s.slice(i, i + 2));
          i += 2;
        } else {
          handleKey(s[i]);
          i++;
        }
      }
    }
  })().catch(err => {
    restore();
    console.error(err);
    process.exit(1);
  });

  /* Fallbacks in case mouse events are routed here instead of handleKey */
  function handleMouseClickFallback(col, row) {
    handleMouse(0, col - 1, row - 1, true);
  }
  function handleMouseWheelFallback(col, row, dir) {
    handleMouse(dir < 0 ? 64 : 65, col - 1, row - 1, true);
  }

  stdout.on("resize", () => scheduleRender());

  /* ---- Initial render ----------------------------------------------------- */
  if(navigableItems.length > 0) {
    state.cursor = 0;
    state.scrollTop = Math.max(0, navigableItems[0].startLine - 1);
  }
  render();

  await new Promise(() => {});
}

if(tui) {
  runTui().catch(err => {
    console.error("TUI error:", err);
    process.exit(1);
  });
}
