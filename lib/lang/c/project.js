/* lang/c/project.js: a C project explored lazily, for a shell or a tool.
 * exports: Project (open a file or directory, resolve names, find callers),
 *   compileFlags, preprocess, compilerDefines, compilerIncludes, compilerStart (run a
 *   compiler), ownDefines.
 * depends on: lang/c.js, lang/graph.js, fs, path, std popen.
 * rule: nothing is parsed before a question needs it, then only the files
 *   that can answer it. The index grows, it is never rebuilt. */
import * as fs from 'fs';
import * as path from 'path';
import { popen } from 'std';
import { C_FILE, C_UNIT, findIdentifiers, parseDefines } from 'lang/c.js';
import { callers, resetGraph } from 'lang/graph.js';
import { progress } from '../progress.js';
import { dump, dumpStart, index, prune } from './clang.js';
import { startJob } from '../job.js';

const MAX_DUMPS = 5;
const IGNORE = /(^|\/)(\.git|\.hg|\.svn|node_modules|build|third_party)(\/|$)/;
const ROOT_MARKS = ['.git', 'CMakeLists.txt', 'Makefile', 'meson.build', 'configure.ac'];
const MAX_SIZE = 2 * 1024 * 1024;

const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// a shell command line as words, quotes and backslashes resolved
function words(cmd) {
  const out = [];
  let cur = null,
    q = null;

  for(let i = 0; i < cmd.length; i++) {
    const c = cmd[i];

    if(q) {
      if(c == q) q = null;
      else if(c == '\\' && q == '"' && i + 1 < cmd.length) cur += cmd[++i];
      else cur += c;
    } else if(c == '"' || c == "'") {
      q = c;
      cur ??= '';
    } else if(c == '\\' && i + 1 < cmd.length) cur = (cur ?? '') + cmd[++i];
    else if(/\s/.test(c)) {
      if(cur !== null) out.push(cur);
      cur = null;
    } else cur = (cur ?? '') + c;
  }

  if(cur !== null) out.push(cur);

  return out;
}

/**
 * compileFlags: the preprocessor flags of one compile_commands.json entry.
 *
 *   -I D, -iquote D        include   [D]
 *   -isystem D, -idirafter D system   [D]
 *   -D N[=V], -U N         defines   [['D', N, V], ['U', N]], V is 1 for -D N
 *
 * A relative directory is taken from the entry's directory. The flag is
 * written -IDIR or -I DIR, command or arguments form alike.
 */
export function compileFlags(entry) {
  const argv = entry.arguments ?? words(entry.command ?? '');
  const base = entry.directory ?? '.';
  const out = { include: [], system: [], defines: [] };

  for(let i = 1; i < argv.length; i++) {
    const m = /^-(I|iquote|isystem|idirafter|D|U)(.*)$/.exec(argv[i]);

    if(!m) continue;

    const v = m[2] || argv[++i];

    if(v === undefined) break;
    if(m[1] == 'D') {
      const [n, ...rest] = v.split('=');
      out.defines.push(['D', n, rest.length ? rest.join('=') : '1']);
    } else if(m[1] == 'U') out.defines.push(['U', v]);
    else (m[1] == 'I' || m[1] == 'iquote' ? out.include : out.system).push(path.resolve(base, v));
  }

  return out;
}

// a Map that resolves a name it has no declaration for when asked, by
// scanning the files that can define it. Parsing itself bypasses this.
class LazyIds extends Map {
  constructor(project) {
    super();
    this.project = project;
  }

  get(name) {
    const e = super.get(name);

    if(e?.declaration || this.project.scanning || this.project.tried.has(name)) return e;

    this.project.resolve(name);

    return super.get(name);
  }

  // the entry as it is, without resolving anything
  peek(name) {
    return super.get(name);
  }

  // true if a file looks like it defines name, nothing is parsed to tell
  likely(name) {
    return this.project.likely(name);
  }
}

/**
 * Project: a directory of C sources, read as questions come in.
 *
 *   const p = Project.from('src/main.c');  // root found from the file
 *   p.open(p.start);                       // parse main.c, its includes
 *   p.ids.get('helper')                    // parse the file defining it
 *   p.callers('helper')                    // parse files mentioning it
 *
 * ids is a Map like the one scan() of lang/c.js returns, so lang/graph.js
 * works on it. Asking it for a name it does not declare yet parses the
 * likely definition files, once per name.
 *
 * A definition is looked for first among the files the start file includes,
 * and their siblings. Only a miss reads every source file as text, to know
 * which files mention which words. Parsing stays lazy.
 *
 *   string    root          project directory
 *   string[]  opts.include  extra directories for #include lookup
 *   function  opts.read     file name to text, default fs
 */
export class Project {
  constructor(root, { include = [], read = f => fs.readFileSync(f, 'utf8') } = {}) {
    this.root = path.resolve(root);
    this.start = null;
    this.include = include.map(d => path.resolve(d));
    this.sysDirs = [];
    this.readText = read;
    this.scanned = new Set();
    this.tried = new Set();
    this.scanning = false;
    this.ids = new LazyIds(this);
    this.list = null;
    this.texts = null;
    this.words = null;
    this.likelies = new Map();
    this.config = null;
    this.defined = null;
    this.stems = null;
    this.closures = new Map();
    this.flags = new Map();
    this.asts = new Map();
    this.declared = new Set();
    this.compiled = new Map();
  }

  /**
   * from: a project for a directory or a source file. For a file the root
   * is the nearest directory above it with a .git, CMakeLists.txt, Makefile,
   * meson.build or configure.ac, else the file's own directory.
   */
  static from(arg, opts) {
    const abs = path.resolve(arg);

    if(fs.statSync(abs).isDirectory()) return new Project(abs, opts);

    let root = path.dirname(abs);

    for(let d = root, i = 0; i < 6; i++, d = path.dirname(d)) {
      if(ROOT_MARKS.some(m => fs.existsSync(path.join(d, m)))) {
        root = d;
        break;
      }
      if(d == path.dirname(d)) break;
    }

    const p = new Project(root, opts);
    p.start = abs;

    return p;
  }

  /** files: every source file below root, listed once, none read. */
  files() {
    if(this.list) return this.list;

    const out = [];
    const walk = dir => {
      progress(false, undefined, `listing sources in ${path.relative(this.root, dir) || '.'}`);

      for(const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const p = path.join(dir, e.name);

        if(IGNORE.test(path.relative(this.root, p))) continue;
        if(e.isDirectory()) walk(p);
        else if(C_FILE.test(e.name)) out.push(p);
      }
    };

    walk(this.root);

    return (this.list = out);
  }

  // the text of a file, read once
  text(file) {
    this.texts ??= new Map();

    if(!this.texts.has(file)) {
      let t = '';

      try {
        if(fs.statSync(file).size <= MAX_SIZE) t = this.readText(file);
      } catch(e) {}

      this.texts.set(file, t);
    }

    return this.texts.get(file);
  }

  /** scan: parses one file into ids, once. Returns true if it was parsed now. */
  scan(file) {
    file = path.resolve(file);

    if(this.scanned.has(file)) return false;

    this.scanned.add(file);
    this.scanning = true;

    try {
      findIdentifiers(this.text(file), path.relative(this.root, file), this.ids);
    } finally {
      this.scanning = false;
    }

    resetGraph(this.ids);

    return true;
  }

  /**
   * find: the file an #include name means, or null.
   *
   * Quoted names: beside the includer, root, include dirs, sysDirs.
   * System names (<x.h>): include dirs, sysDirs, then the same project
   * fallback. With next (#include_next): only sysDirs after the includer's.
   */
  find(name, from, { system = false, next = false } = {}) {
    const first = dirs => dirs.map(d => path.join(d, name)).find(p => fs.existsSync(p));

    if(next) {
      const at = this.sysDirs.reduce((best, d, i) => (from.startsWith(d + '/') && (best < 0 || d.length > this.sysDirs[best].length) ? i : best), -1);
      return at < 0 ? null : first(this.sysDirs.slice(at + 1)) ?? null;
    }

    const found = system ? first([...this.include, ...this.sysDirs]) : first([path.dirname(from), this.root, ...this.include, ...this.sysDirs]);

    return found ?? this.files().find(f => f.endsWith('/' + name)) ?? null;
  }

  /**
   * commands: reads a compile_commands.json and adds its include dirs
   * (-I -iquote to include, -isystem -idirafter to sysDirs). Returns
   * { file, entries, defines } or null. defines: the start file's entry,
   * for a directory what every entry agrees on.
   */
  commands(file = null) {
    const found = file ?? [this.root, ...fs.readdirSync(this.root).filter(d => /^build/.test(d)).map(d => path.join(this.root, d))].map(d => path.join(d, 'compile_commands.json')).find(f => fs.existsSync(f));

    if(!found) return null;

    const entries = JSON.parse(fs.readFileSync(found, 'utf8'));
    const sets = [];
    let own = null;

    for(const e of entries) {
      const f = compileFlags(e);

      for(const d of f.include) if(!this.include.includes(d)) this.include.push(d);
      for(const d of f.system) if(!this.sysDirs.includes(d)) this.sysDirs.push(d);
      this.flags.set(path.resolve(e.directory ?? '.', e.file ?? ''), f);

      const m = new Map();

      for(const [op, n, v] of f.defines)
        if(op == 'D') m.set(n, v);
        else m.delete(n);

      sets.push(m);
      if(this.start && path.resolve(e.directory ?? '.', e.file ?? '') == this.start) own = m;
    }

    const defines = own ?? new Map([...(sets[0] ?? [])].filter(([n, v]) => sets.every(m => m.get(n) === v)));

    return { file: found, entries: entries.length, defines };
  }

  /** includes: the project files a file includes in quotes, in order. */
  includes(file) {
    const out = [];

    for(const m of this.text(file).matchAll(/^[ \t]*#[ \t]*include[ \t]*"([^"]+)"/gm)) {
      const target = this.find(m[1], file);

      if(target && !out.includes(target)) out.push(target);
    }

    return out;
  }

  /** withIncludes: the text of a file behind that of the files it includes, depth levels deep. */
  withIncludes(file, depth = 4) {
    const seen = new Set();
    const walk = (f, d) => {
      if(seen.has(f) || d > depth) return '';
      seen.add(f);

      return this.includes(f)
        .map(i => walk(i, d + 1))
        .join('\n') + '\n' + this.text(f);
    };

    return walk(file, 0);
  }

  /** open: parses a file and the files it includes, one level. */
  open(file) {
    this.scan(file);

    const inc = this.includes(path.resolve(file));

    for(const f of inc) this.scan(f);

    return inc;
  }

  /**
   * siblings: the files that go with file, those of the same base name and
   * those in a directory named like it, lib/str.h has lib/str.c and
   * lib/str/str_len.c. Only directories are listed, no file is read.
   */
  siblings(file) {
    const stem = f => f.replace(/\.[^./]*$/, '');

    if(!this.stems) {
      this.stems = new Map();

      for(const f of this.files())
        for(const key of [path.basename(stem(f)), path.dirname(f)]) (this.stems.get(key) ?? this.stems.set(key, []).get(key)).push(f);
    }

    const own = stem(path.resolve(file));

    return [...(this.stems.get(path.basename(own)) ?? []), ...(this.stems.get(own) ?? [])].filter(f => f != path.resolve(file));
  }

  /** closure: file, what it includes in quotes and the siblings, transitively. */
  closure(file) {
    file = path.resolve(file);

    if(!this.closures.has(file)) {
      const queue = [file],
        seen = new Set(queue);

      for(const f of queue) {
        progress(false, undefined, `following the includes of ${path.relative(this.root, f)}`);

        for(const g of [...this.includes(f), ...this.siblings(f)])
          if(!seen.has(g)) {
            seen.add(g);
            queue.push(g);
          }
      }

      this.closures.set(file, queue);
    }

    return this.closures.get(file);
  }

  // word to files that contain it, built on first use
  mentions() {
    if(this.words) return this.words;

    const words = new Map();

    const files = this.files();

    for(const [i, f] of files.entries()) {
      progress(false, i / files.length, 'reading the sources for names');
      for(const w of new Set(this.text(f).match(/[A-Za-z_]\w*/g) ?? [])) (words.get(w) ?? words.set(w, []).get(w)).push(f);
    }

    return (this.words = words);
  }

  /**
   * candidates: yields the files that probably define name, best first.
   *
   * The closure of the start file comes first, the rest of the project only
   * after it. Within each: a file called name.c, then files where name has
   * the shape of a definition, and unless strict the files of a rare name.
   * Lazy, so stopping early is cheap.
   */
  *candidates(name, strict = false) {
    const seen = new Set();

    if(this.start) yield* this.ranked(name, this.closure(this.start).filter(f => this.text(f).includes(name)), seen);

    const mentioned = this.mentions().get(name) ?? [];

    yield* this.ranked(name, mentioned, seen);

    if(!strict && mentioned.length <= 2) for(const f of mentioned) if(!seen.has(f)) yield f;
  }

  // the files of a list that define name by their name or by a shape, not in seen
  *ranked(name, files, seen) {
    const q = escape(name);
    const shape = new RegExp(
      [`\\b${q}\\s*\\([^;{}]*\\)\\s*\\{`, `^[ \\t]*#[ \\t]*define[ \\t]+${q}\\b`, `\\b(?:struct|union|enum)\\s+${q}\\s*(?::[^;{]*)?\\{`, `\\}\\s*${q}\\s*;|\\btypedef\\b[^;{}]*\\b${q}\\s*;`, `\\benum\\b[^;{}]*\\{[^}]*\\b${q}\\b`, `^[A-Za-z_][^\\n;(){}]*\\b${q}\\s*(?:=|\\[|;)`].join('|'),
      'm',
    );

    for(const f of files)
      if(!seen.has(f) && path.basename(f).replace(/\.[^.]*$/, '') == name) {
        seen.add(f);
        yield f;
      }

    for(const f of files) {
      progress(false, undefined, `looking for ${name} in ${path.relative(this.root, f)}`);

      if(!seen.has(f) && shape.test(this.text(f))) {
        seen.add(f);
        yield f;
      }
    }
  }

  /** likely: true if a file looks like it defines name, none parsed. */
  likely(name) {
    if(!this.likelies.has(name)) this.likelies.set(name, !this.candidates(name).next().done);

    return this.likelies.get(name);
  }

  /** locate: the candidates of name as a list. */
  locate(name) {
    return [...this.candidates(name)];
  }

  /**
   * resolve: parses the candidate files of name, best first and at most
   * eight, until name has a declaration. Asked once per name. Returns the
   * entry, or undefined if no file declares it.
   */
  resolve(name) {
    if(this.tried.has(name)) return Map.prototype.get.call(this.ids, name);

    this.tried.add(name);

    let n = 0;

    for(const f of this.candidates(name)) {
      this.scan(f);
      if(Map.prototype.get.call(this.ids, name)?.declaration || ++n >= 8) break;
    }

    return Map.prototype.get.call(this.ids, name);
  }

  /**
   * ast: the clang AST of one .c file, made on first use, null if clang gives
   * none. It holds project declarations only, and none an earlier unit had.
   *
   *   string  unit     source file
   *   Map     defines  macros for a unit compile_commands.json does not list
   */
  ast(unit, defines = new Map()) {
    unit = path.resolve(unit);

    if(!this.asts.has(unit)) {
      progress(true, undefined, `clang AST of ${path.relative(this.root, unit)}`);
      this.keepAst(unit, () => dump(unit, this.astOptions(unit, defines)));
    }

    return this.asts.get(unit);
  }

  /* the clang arguments of unit: its compile command, else defines */
  astOptions(unit, defines = new Map()) {
    const flags = this.flags.get(unit);
    const macros = flags ? flags.defines.filter(([op]) => op == 'D').map(([, n, v]) => [n, v]) : [...defines];

    return { args: [this.root, ...this.include].map(d => '-I' + d).concat(macros.map(([n, v]) => `-D${n}=${v}`)) };
  }

  /* prunes and indexes the AST produce() returns, null when it throws */
  keepAst(unit, produce) {
    let tree = null;

    try {
      tree = prune(produce(), { seen: this.declared, include: f => path.resolve(f).startsWith(this.root + '/') });
      index(tree, { ids: this.compiled });
    } catch(e) {}

    this.asts.set(unit, tree);
  }

  /* the units to ask for name, in order, ends when one had it */
  *unitsFor(name) {
    const has = f => this.text(f).includes(name);
    const units = (this.start ? this.closure(this.start) : this.files()).filter(f => C_UNIT.test(f));
    const order = [...units.filter(has), ...(this.start ? units.filter(f => !has(f)) : [])];
    let dumps = 0;

    for(const file of order) {
      const unit = path.resolve(file);

      if(this.compiled.get(name)?.declaration || (!this.asts.has(unit) && ++dumps > MAX_DUMPS)) return;

      yield unit;
    }
  }

  /* the entry of a name clang found, added to ids, or null */
  adopt(name) {
    const found = this.compiled.get(name)?.declaration;

    if(!found) return null;

    const entry = Map.prototype.get.call(this.ids, name) ?? { name, declaration: null, prototype: [], references: [] };

    entry.declaration ??= { ...found, file: path.relative(this.root, path.resolve(found.file)) };
    this.ids.set(name, entry);
    resetGraph(this.ids);

    return entry;
  }

/**
   * compile: asks clang for a declaration the lexer did not find, such as a
   * function a macro makes. Dumps units until one has it, those that mention
   * name first, at most five new ones a call. Returns the entry or null.
   */
  compile(name, defines) {
    for(const unit of this.unitsFor(name)) this.ast(unit, defines);

    return this.adopt(name);
  }

  /**
   * compileStart: compile() with clang running in the background. Returns
   * { poll(), cancel() }, poll() gives null while a dump runs and then
   * { value: entry or null }.
   */
  compileStart(name, defines) {
    const units = this.unitsFor(name);
    let unit,
      dumping = null;

    return {
      poll: () => {
        if(dumping) {
          if(dumping.running()) return null;

          this.keepAst(unit, dumping.result);
          dumping = null;
        }

        for(let next = units.next(); !next.done; next = units.next()) {
          unit = next.value;

          if(!this.asts.has(unit)) {
            dumping = dumpStart(unit, this.astOptions(unit, defines));
            return null;
          }
        }

        return { value: this.adopt(name) };
      },
      cancel: () => dumping?.cancel(),
    };
  }

  /**
   * callers: the functions that use name, as [{ caller, file, line, column }].
   * Parses the files that mention name first, at most max of them, so a
   * name that is everywhere is only partly covered.
   */
  callers(name, max = 400) {
    for(const f of (this.mentions().get(name) ?? []).slice(0, max)) this.scan(f);

    return callers(this.ids, name);
  }

  /**
   * search: names containing query, ignoring case, as [{ name, file }]
   * with file the best candidate file (root-relative). Only names that
   * look defined somewhere, prefix matches first, at most max. Needs two
   * characters. A text pass, nothing is parsed.
   */
  search(query, max = 40) {
    if(query.length < 2) return [];

    const q = query.toLowerCase();
    const hits = [];

    for(const w of this.mentions().keys()) {
      const at = w.toLowerCase().indexOf(q);
      if(at >= 0) hits.push({ w, at });
    }

    hits.sort((a, b) => (a.at ? 1 : 0) - (b.at ? 1 : 0) || a.w.length - b.w.length || (a.w < b.w ? -1 : 1));
    this.defined ??= new Map();

    const out = [];
    let tested = 0;

    for(const { w } of hits) {
      if(out.length >= max || tested > 600) break;

      if(!this.defined.has(w)) {
        tested++;
        this.defined.set(w, this.candidates(w, true).next().value ?? null);
      }

      const f = this.defined.get(w);
      if(f) out.push({ name: w, file: path.relative(this.root, f) });
    }

    return out;
  }

  /**
   * complete: names starting with prefix, sorted, at most max. Parsed
   * declarations come first, then words of unparsed files that look like
   * a definition. Needs two characters, shorter prefixes give [].
   */
  complete(prefix, max = 12) {
    if(prefix.length < 2) return [];

    const out = new Set();

    for(const [n, e] of this.ids.entries()) if(e.declaration && n.startsWith(prefix)) out.add(n);

    if(out.size < max) {
      const more = [...this.mentions().keys()].filter(w => w.startsWith(prefix) && !out.has(w)).sort();

      for(const w of more) {
        if(out.size >= max) break;
        if(!this.candidates(w, true).next().done) out.add(w);
      }
    }

    return [...out].sort().slice(0, max);
  }

  /**
   * configs: macros the conditions test, [{ name, uses, files, defined }],
   * most used first. defined 0 is a switch the build has to set.
   * A text pass, nothing is parsed.
   */
  configs() {
    if(this.config) return this.config;

    const out = new Map();
    const defined = new Map();
    const COND = /^[ \t]*#[ \t]*(?:if|ifdef|ifndef|elif|elifdef|elifndef)\b(.*)$/gm;
    const DEF = /^[ \t]*#[ \t]*define[ \t]+([A-Za-z_]\w*)/gm;

    for(const f of this.files()) {
      progress(false, undefined, `collecting the #if macros of ${path.relative(this.root, f)}`);

      const text = this.text(f);
      const seen = new Set();

      for(const m of text.matchAll(COND)) {
        const line = m[1].replace(/\/\*.*?\*\/|\/\/.*|"(?:\\.|[^"\\])*"/g, ' ');

        for(const [name] of line.matchAll(/(?<![\w.])[A-Za-z_]\w*/g)) {
          if(name == 'defined' || name.startsWith('__has_')) continue;

          const e = out.get(name) ?? out.set(name, { name, uses: 0, files: 0, defined: 0 }).get(name);
          e.uses++;
          if(!seen.has(name)) e.files++;
          seen.add(name);
        }
      }

      for(const m of text.matchAll(DEF)) defined.set(m[1], (defined.get(m[1]) ?? 0) + 1);
    }

    for(const e of out.values()) e.defined = defined.get(e.name) ?? 0;

    return (this.config = [...out.values()].sort((a, b) => b.uses - a.uses || (a.name < b.name ? -1 : 1)));
  }

  /** stats: { files, scanned }, project files and files parsed so far. */
  stats() {
    return { files: this.list ? this.list.length : null, scanned: this.scanned.size };
  }
}

/**
 * Runs `prog` (e.g. `cpp`, `gcc -E`) on `file` and returns the text of `file` alone: lines of
 * included headers are dropped, the rest stay on the line they came from (via the `# N "file"`
 * markers), so positions match the original file. Macros are expanded, `#define`s are gone.
 * Throws if the preprocessor fails.
 */
export function preprocess(prog, file, includes) {
  const quote = v => `'${v.replace(/'/g, `'\\''`)}'`;
  const f = popen(`${prog} ${includes.map(d => '-I' + quote(d)).join(' ')} ${quote(file)}`, 'r');
  const text = f.readAsString();

  if(f.close() != 0) throw new Error(`${prog} failed on ${file}`);

  const out = [];
  let main = null,
    mine = false,
    no = 1;

  for(const l of text.split('\n')) {
    const m = /^# (\d+) "((?:[^"\\]|\\.)*)"/.exec(l);

    if(m) {
      no = +m[1];
      if(main === null && !m[2].startsWith('<')) main = m[2];
      mine = m[2] === main;
      continue;
    }

    if(mine) out[no - 1] = l;
    no++;
  }

  return Array.from(out, l => l ?? '').join('\n');
}

/* the two commands that ask a compiler about itself */
const definesCommand = cc => `echo | ${cc} -dM -E - 2>/dev/null`;
const includesCommand = cc => `echo | ${cc} -E -v -x c - 2>&1 >/dev/null`;

const asDefines = (text, code) => {
  const defines = code == 0 ? parseDefines(text) : null;

  return defines?.size ? defines : null;
};

function asIncludes(text) {
  const list = /#include <\.\.\.> search starts here:\n([\s\S]*?)End of search list\./.exec(text)?.[1] ?? '';

  return list
    .split('\n')
    .map(l => l.replace(/\s*\(framework directory\)$/, '').trim())
    .filter(l => l.startsWith('/'));
}

/* compilerDefines: the macros cc predefines, as parseDefines() gives them,
 * null if cc is not a compiler. */
export function compilerDefines(cc) {
  const f = popen(definesCommand(cc), 'r');
  const text = f.readAsString();

  return asDefines(text, f.close());
}

/**
 * compilerIncludes: the directories a compiler searches for #include <...>, from the search list
 * its -v prints (echo | CC -E -v -x c -). [] for a compiler that prints none.
 */
export function compilerIncludes(cc) {
  const f = popen(includesCommand(cc), 'r');
  const text = f.readAsString();
  f.close();

  return asIncludes(text);
}

/* compilerStart: both of the above with cc running in the background.
 * Returns { poll(), cancel() }, poll() gives null while cc runs and then
 * { value: { defines, includes } }. */
export function compilerStart(cc) {
  const dir = fs.mkdtempSync((process.env.TMPDIR ?? '/tmp') + '/lang-cc-');
  const remove = () => fs.rmSync(dir, { recursive: true, force: true });
  const read = name => fs.readFileSync(`${dir}/${name}`, 'utf8');
  const job = startJob(`{ ${includesCommand(cc)}; } >'${dir}/includes'; { ${definesCommand(cc)}; } >'${dir}/defines'`);

  return {
    poll() {
      if(job.running()) return null;

      try {
        return { value: { defines: asDefines(read('defines'), job.code()), includes: asIncludes(read('includes')) } };
      } finally {
        remove();
      }
    },
    cancel() {
      job.cancel();
      remove();
    },
  };
}

/* ownDefines: the macros of defines the compiler layer base does not already give. */
export const ownDefines = (defines, base) => new Map([...defines].filter(([n, v]) => base.get(n) !== v));
