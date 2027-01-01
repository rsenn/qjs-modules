/* parse-cache.js: the parses of C and C++ files, kept on disk, and the child
 * process that fills the cache beside a TUI.
 * depends on: lang/c.js, lang/job.js, function-list.js.
 * rule: an entry is valid only for the size and mtime it was parsed from. */
import { existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs';
import * as path from 'path';
import { getenv } from 'std';
import { findIdentifiers, packIdentifiers } from 'lang/c.js';
import { startJob } from 'lang/job.js';
import { setProgress } from 'lang/progress.js';
import { parseFunctions } from './function-list.js';

/* entries of another parser are stale */
const STAMP = (() => {
  const { size, mtimeMs } = statSync(import.meta.resolve('lang/c.js').replace(/^file:\/\//, ''));

  return `1-${size}-${mtimeMs}`;
})();

export const cacheDir = () => path.join(getenv('XDG_CACHE_HOME') || path.join(getenv('HOME'), '.cache'), 'extract-c');

const hash = s => {
  let h = 0x811c9dc5;

  for(let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;

  return h.toString(16).padStart(8, '0');
};

/* what an entry of file is called and what it must say to be valid */
function entryOf(file) {
  const real = realpathSync(file),
    { size, mtimeMs } = statSync(file);

  return { base: path.join(cacheDir(), `${path.basename(real)}-${hash(real)}`), head: { stamp: STAMP, path: real, size, mtimeMs } };
}

function load(file, kind) {
  const { base, head } = entryOf(file),
    name = `${base}.${kind}.json`;

  if(!existsSync(name)) return null;

  try {
    const entry = JSON.parse(readFileSync(name, 'utf8'));

    return Object.keys(head).every(k => entry[k] === head[k]) ? entry : null;
  } catch(e) {
    return null;
  }
}

/* other processes read the entries, so each appears as a whole */
function save(name, value) {
  const tmp = `${name}.${Math.random().toString(36).slice(2)}`;

  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, name);
}

/* the functions of file as parseFunctions() returns them, or { error }, null
 * without a valid entry */
export const loadList = file => load(file, 'list');

/* the packed identifiers of file, null without a valid entry */
export const loadIdentifiers = file => load(file, 'ids')?.ids ?? null;

/* parses file and writes its two entries, the list one last */
export function store(file) {
  const { base, head } = entryOf(file);

  mkdirSync(cacheDir(), { recursive: true });

  try {
    const code = readFileSync(file, 'utf8');

    save(`${base}.ids.json`, { ...head, ids: packIdentifiers(findIdentifiers(code, file)) });
    save(`${base}.list.json`, { ...head, ...parseFunctions(code, file) });
  } catch(e) {
    save(`${base}.list.json`, { ...head, error: e.message, preamble: 0, functions: [] });
  }
}

/* the child: parses the files of the spec file that have no valid entry, and
 * says in the status file how far it is */
export function indexWorker(specFile) {
  const { files, status } = JSON.parse(readFileSync(specFile, 'utf8'));
  let done = 0,
    last = 0;

  const report = (force, fraction) => {
    const now = Date.now();

    if(!force && now - last < 200) return;

    save(status, { done, file: files[done], fraction });
    last = now;
  };

  setProgress(report);

  for(const file of files) {
    report(true);
    store(file);
    done++;
  }

  report(true);
}

/* the list entries of files, cached ones at once, the rest as a child parses
 * them.
 *
 *   const index = startIndex(files, 'utilities/extract-c.js');
 *   index.take();    // [{ file, entry }] ready since the last call
 *   index.status();  // 'parsing 12/345 src/a.c 40%', '' once all are
 *   index.cancel();  // stops the child
 *
 *   string[]  files   C and C++ files
 *   string    script  run as: qjsm script --index-worker SPEC
 *   string[]  first   those of files to parse before the others, in order
 */
export function startIndex(files, script, first = []) {
  const ready = [],
    pending = [];

  for(const file of files) {
    const entry = loadList(file);

    if(entry) ready.push({ file, entry });
    else pending.push(file);
  }

  /* the wanted ones, then small files first so that the list fills early */
  const wanted = first.map(f => realpathSync(f)),
    rank = f => {
      const i = wanted.indexOf(realpathSync(f));

      return i < 0 ? wanted.length : i;
    };
  const order = new Map(pending.map(f => [f, [rank(f), statSync(f).size]]));

  pending.sort((a, b) => order.get(a)[0] - order.get(b)[0] || order.get(a)[1] - order.get(b)[1]);

  const cached = ready.length;
  let job = null,
    taken = 0,
    seen = { done: 0 },
    failed = '';
  const spec = path.join(cacheDir(), `worker-${Math.random().toString(36).slice(2)}`),
    status = spec + '.status';

  if(pending.length) {
    const quote = s => `'${s.replaceAll("'", `'\\''`)}'`;

    mkdirSync(cacheDir(), { recursive: true });
    writeFileSync(spec, JSON.stringify({ files: pending, status }));
    job = startJob(`exec ${quote(readlinkSync('/proc/self/exe'))} ${quote(script)} --index-worker ${quote(spec)} >${quote(spec + '.log')} 2>&1`);
  }

  const cleanup = () => {
    for(const f of [spec, status, spec + '.log']) if(existsSync(f)) unlinkSync(f);
    job = null;
  };

  const poll = () => {
    if(!job) return;

    /* asked first, so that the status read after it is the last one */
    const running = job.running();

    if(existsSync(status)) seen = JSON.parse(readFileSync(status, 'utf8'));

    while(taken < seen.done) {
      const file = pending[taken++];

      ready.push({ file, entry: loadList(file) ?? { preamble: 0, functions: [] } });
    }

    if(!running) {
      if(taken < pending.length) failed = `parser ended, ${pending.length - taken} files not parsed`;
      cleanup();
    }
  };

  let given = 0;

  return {
    cached,
    running: () => !!job,
    take() {
      poll();

      const news = ready.slice(given);

      given = ready.length;
      return news;
    },
    status() {
      if(!job) return failed;

      const percent = seen.fraction >= 0 ? ` ${Math.floor(seen.fraction * 100)}%` : '';

      return `parsing ${Math.min(cached + seen.done + 1, files.length)}/${files.length} ${seen.file ? path.relative(path.resolve('.'), seen.file) : ''}${percent}`;
    },
    cancel() {
      job?.cancel();
      cleanup();
    },
  };
}
