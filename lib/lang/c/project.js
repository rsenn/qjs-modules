/* lang/c/project.js: a C project explored lazily, for a shell or a tool.
 * exports: Project (open a file or directory, resolve names, find callers).
 * depends on: lang/c.js (findIdentifiers), lang/graph.js, fs and path.
 * rule: nothing is parsed before a question needs it, then only the files
 *   that can answer it. The index grows, it is never rebuilt. */
import * as fs from 'fs';
import * as path from 'path';
import { findIdentifiers } from 'lang/c.js';
import { callers, resetGraph } from 'lang/graph.js';

const SOURCE = /\.(c|h|cc|cpp|cxx|hpp)$/;
const IGNORE = /(^|\/)(\.git|\.hg|\.svn|node_modules|build|third_party)(\/|$)/;
const ROOT_MARKS = ['.git', 'CMakeLists.txt', 'Makefile', 'meson.build', 'configure.ac'];
const MAX_SIZE = 2 * 1024 * 1024;

const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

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
 * The first such question reads every source file as text, to know which
 * files mention which words. Parsing stays lazy.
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
      for(const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const p = path.join(dir, e.name);

        if(IGNORE.test(path.relative(this.root, p))) continue;
        if(e.isDirectory()) walk(p);
        else if(SOURCE.test(e.name)) out.push(p);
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
   * Quoted names look beside the includer, in the root, the include dirs
   * and sysDirs. System names (<x.h>) try the include dirs and sysDirs
   * first. Both fall back to any project file of that path. With next
   * (#include_next) only the sysDirs after the includer's are searched.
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

  /** includes: the project files a file includes in quotes, in order. */
  includes(file) {
    const out = [];

    for(const m of this.text(file).matchAll(/^[ \t]*#[ \t]*include[ \t]*"([^"]+)"/gm)) {
      const target = this.find(m[1], file);

      if(target && !out.includes(target)) out.push(target);
    }

    return out;
  }

  /** open: parses a file and the files it includes, one level. */
  open(file) {
    this.scan(file);

    const inc = this.includes(path.resolve(file));

    for(const f of inc) this.scan(f);

    return inc;
  }

  // word to files that contain it, built on first use
  mentions() {
    if(this.words) return this.words;

    const words = new Map();

    for(const f of this.files())
      for(const w of new Set(this.text(f).match(/[A-Za-z_]\w*/g) ?? [])) (words.get(w) ?? words.set(w, []).get(w)).push(f);

    return (this.words = words);
  }

  /**
   * candidates: yields the files that probably define name, best first.
   *
   * Order: a file called name.c, files where name has the shape of a
   * definition, then unless strict the files of a rare name. Lazy, so
   * stopping early is cheap.
   */
  *candidates(name, strict = false) {
    const mentioned = this.mentions().get(name) ?? [];
    const seen = new Set();
    const q = escape(name);
    const shape = new RegExp(
      [`\\b${q}\\s*\\([^;{}]*\\)\\s*\\{`, `^[ \\t]*#[ \\t]*define[ \\t]+${q}\\b`, `\\b(?:struct|union|enum)\\s+${q}\\s*(?::[^;{]*)?\\{`, `\\}\\s*${q}\\s*;|\\btypedef\\b[^;{}]*\\b${q}\\s*;`, `\\benum\\b[^;{}]*\\{[^}]*\\b${q}\\b`, `^[A-Za-z_][^\\n;(){}]*\\b${q}\\s*(?:=|\\[|;)`].join('|'),
      'm',
    );

    for(const f of mentioned)
      if(path.basename(f).replace(/\.[^.]*$/, '') == name) {
        seen.add(f);
        yield f;
      }

    for(const f of mentioned)
      if(!seen.has(f) && shape.test(this.text(f))) {
        seen.add(f);
        yield f;
      }

    if(!strict && mentioned.length <= 2) for(const f of mentioned) if(!seen.has(f)) yield f;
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
   * callers: the functions that use name, as [{ caller, file, line, column }].
   * Parses the files that mention name first, at most max of them, so a
   * name that is everywhere is only partly covered.
   */
  callers(name, max = 400) {
    for(const f of (this.mentions().get(name) ?? []).slice(0, max)) this.scan(f);

    return callers(this.ids, name);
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
