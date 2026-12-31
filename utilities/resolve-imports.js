#!/usr/bin/env qjsm
/* resolve-imports.js: follow the imports of ES modules.
 *
 *   default   bundle FILE and the files it imports into one module
 *   -m        merge the import statements of FILE
 *   -N        rewrite import * as ns to named imports
 *   -S        the reverse, named imports to import * as ns
 *
 * run as list-imports.js or check-imports.js it lists or checks them. */
import { closeSync, openSync, readFileSync, sizeSync, writeSync } from 'fs';
import { isatty } from 'os';
import { resolve, dirname, normalize, relative, getcwd, isAbsolute, exists, isDirectory, join, isFile, extname } from 'path';
import { define, difference, error, getOpt, getTypeName, intersection, isObject, mapWrapper, memoize, nonenumerable, quote, randInt, toArrayBuffer, toString, types, unique, startInteractive } from 'util';
import { Console } from 'console';
import extendArray from 'extendArray';
import extendArrayBuffer from 'extendArrayBuffer';
import inspect from 'inspect';
import { Lexer, Token } from 'lexer';
import ECMAScriptLexer from 'lexer/ecmascript.js';
import { merge, parse, print } from 'module-lexer';
import { findUses } from 'lang/js.js';
import { legacyMainResolve, packageExportsResolve, readPackageJson } from 'loaders/packages';
import { err as std_err, puts as std_puts, exit, in as std_in, gc } from 'std';
import { writeAtomic } from './lib/write-atomic.js';

/* äöü */
const inspectSymbol = Symbol.for('quickjs.inspect.custom');

class ResolveError extends Error {
  constructor(imp, importer) {
    const { loc, file, code } = imp;
    const where = loc ? `${loc.file}:${loc.line}:${loc.column}` : importer;

    super(`${where}: cannot resolve module '${file}'` + (code ? `\n    ${String(code).trim()}` : '') + (importer && loc && loc.file != importer ? `\n    imported from '${importer}'` : ''));
    this.stack = null;
  }
}

class ArgumentError extends Error {
  constructor(...args) {
    super(...args);
    this.stack = null;
  }
}

let globalSheBang,
  buffers = {},
  modules = {},
  showTiming,
  removeExports = false,
  onlyImports = false,
  globalExports = 0,
  showDeps = 0,
  removeImports = false,
  removeComments = false,
  readPackage = false,
  userScript = false,
  relativeTo,
  outputFile,
  recursive,
  debug = 0,
  processed = new Set(),
  bufferRef = new WeakMap(),
  fileBuffers = new Map(),
  fileMaps = new Map(),
  dependencyMap = new Map(),
  printFiles,
  printImports,
  quiet = false,
  importsFor = {},
  logFile = () => {},
  log = () => {};

Object.assign(globalThis, {
  buffers,
  fileBuffers,
  fileMaps,
  modules,
  ImportedBy,
  importsFor,
  allImports() {
    const r = [];

    for(let source in importsFor) {
      let imports = importsFor[source];
      r.push(...imports);
    }

    return [...new Set(r)];
  },
});

const header = (globalThis.header = []),
  footer = (globalThis.footer = []);

const dependencyTree = memoize(arg => [], dependencyMap);

let identifiersUsed;

const STDIN_NAME = '<stdin>.js';

function ReadJSON(filename) {
  let data;

  try {
    data = readFileSync(filename, 'utf-8');
  } catch(e) {
    return null;
  }

  return data ? JSON.parse(data) : null;
}

const ReadPackageJSON = memoize(() => {
  let ret = ReadJSON('package.json');

  if(typeof ret != 'object' || ret == null) ret = { _moduleAliases: {} };
  ret._moduleAliases ??= {};
  return ret;
});

/* the files that import `importFile`, by specifier or by the path it resolves to */
function ImportedBy(importFile) {
  const r = [],
    target = resolve(importFile);

  for(let source in importsFor) {
    const dir = dirname(source);

    if(importsFor[source].some(imp => typeof imp.file == 'string' && (imp.file == importFile || resolve(dir, imp.file) == target))) r.push(source);
  }

  return r;
}

function ResolveAlias(filename) {
  if(typeof filename == 'string') {
    let key = resolve(filename);
    let { _moduleAliases } = ReadPackageJSON();

    if(key in _moduleAliases) return _moduleAliases[key];
  }

  return filename;
}

function IsWhitespace(str) {
  if(types.isArrayBuffer(str)) str = toString(str);
  return str.trim() == '';
}

function NormalizePath(p) {
  p = resolve(p);
  p = normalize(p);
  p = relative(getcwd(), p);
  p = resolve(p);

  if(!isAbsolute(p)) if (!p.startsWith('./') && !p.startsWith('../') && p != '..') p = './' + p;

  return p;
}

/* a function from a UTF-16 index of text to the byte offset in its UTF-8
 * encoding of byteLength bytes, the identity for ASCII text */
function ByteOffsets(text, byteLength) {
  if(text.length == byteLength) return i => i;

  const map = new Uint32Array(text.length + 1);
  let b = 0;

  for(let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);

    map[i] = b;
    b += c < 0x80 ? 1 : c < 0x800 ? 2 : (c & 0xfc00) == 0xd800 ? 4 : (c & 0xfc00) == 0xdc00 ? 0 : 3;
  }

  map[text.length] = b;
  return i => map[i];
}

/* a record of module-lexer's parse() as the tool uses it: range in bytes
 * and over a following ;, file the specifier after -M, code and loc for
 * ResolveError, names [local, exported] for -G */
function Statement(record, text, toByte, source, depth) {
  const [start, e] = record.range,
    end = e + (/^[ \t]*;/.exec(text.slice(e, e + 80))?.[0].length ?? 0);
  const column = start - Math.max(text.lastIndexOf('\n', start - 1), text.lastIndexOf('\r', start - 1));

  return {
    ...record,
    file: RemapModule(record.path),
    range: [toByte(start), toByte(end)],
    code: text.slice(start, end),
    loc: { file: source, line: record.line, column },
    source,
    depth,
    names: [],
  };
}

const FileBannerComment = (filename, i) => {
  let s = '';
  s += ` ${i ? 'end' : 'start'} of '${/*path.basename*/ filename}' `;
  let n = Math.max(0, Math.floor((80 - 6 - s.length) / 2));
  s = '/* ' + '-'.repeat(n) + s;
  s += '-'.repeat(Math.max(0, 80 - 3 - s.length)) + ' */';
  if(i == 0) s = '\n' + s + '\n';
  else s = s + '\n';
  return s;
};

extendArray(Array.prototype);
extendArrayBuffer();

const IsBuiltin = moduleName => /^[^\/.]+$/.test(moduleName);

const compact = (n, more = {}) =>
  console.config({
    compact: n,
    maxArrayLength: 100,
    ...more,
  });


const PutsFunction = outFn => str => {
  const b = types.isArrayBuffer(str) ? str : toArrayBuffer(str);
  return outFn(b, b.byteLength);
};

const debugLog = (str, ...args) => {
  const pred = arg => isObject(arg) && 'compact' in arg;
  let opts = args.filter(pred);

  opts = opts.reduce((acc, opt) => define(acc, opt), opts.shift() ?? {});

  if(opts.compact === undefined) define(opts, compact(1));
  if(opts.maxArrayLength === undefined) define(opts, { maxArrayLength: 10 });
  if(opts.depth === undefined) define(opts, { depth: Infinity });

  args = args.filter(arg => !pred(arg));

  opts.compact = false;

  console.log(str, opts, ...args);
};

function FileWriter(file, mode = 0o755) {
  const fd = openSync(file, 'w', mode);

  if(debug > 2) console.debug('FileWriter', `opened '${file}'`);

  return define(FdWriter(fd, file), {
    close: () => {
      closeSync(fd);
      console.debug('FileWriter', `closed '${file}' [${sizeSync(file)} bytes]`);
    },
  });
}

/* collects what is written to `file` and replaces it at close (atomic; the original keeps
 * its mode); `file` has to exist already. ArrayBuffers are kept and written as they came. */
function FileReplacer(file) {
  const chunks = [];

  return {
    file,
    puts: str => chunks.push(str),
    write(buf, len) {
      if(typeof buf == 'string') chunks.push(buf);
      else chunks.push(types.isArrayBuffer(buf) ? buf : toArrayBuffer(buf));

      return len ?? (buf.byteLength ?? buf.length);
    },
    close() {
      writeAtomic(file, chunks.length == 1 ? chunks[0] : mergeChunks(chunks));

      console.log(`${file} written (${sizeSync(file)} bytes)`);
    },
  };
}

/* joins the strings and ArrayBuffers of a FileReplacer into one string or one ArrayBuffer */
function mergeChunks(chunks) {
  if(chunks.every(chunk => typeof chunk == 'string')) return chunks.join('');

  const parts = chunks.map(chunk => (typeof chunk == 'string' ? toArrayBuffer(chunk) : chunk));
  const buf = new ArrayBuffer(parts.reduce((n, part) => n + part.byteLength, 0));
  const bytes = new Uint8Array(buf);

  let offset = 0;

  for(const part of parts) {
    bytes.set(new Uint8Array(part), offset);
    offset += part.byteLength;
  }

  return buf;
}

function FdWriter(fd, file) {
  const fn = (buf, len) => {
    if(!types.isArrayBuffer(buf)) buf = toArrayBuffer(buf);
    len ??= buf.byteLength;
    return writeSync(fd, buf, 0, len);
  };

  define(fn, {
    fd,
    file,
    puts: PutsFunction(fn),
    write: fn,
    close: () => {},
    [Symbol.toStringTag]: `FileWriter< ${fd} >`,
    inspect() {
      return inspect({ fd }) ?? this[Symbol.toStringTag];
    },
  });

  return fn;
}

function StringWriter() {
  let s = '';

  const fn = (buf, len) => {
    len ??= buf.byteLength;
    if(types.isArrayBuffer(buf)) buf = toString(buf.slice(0, len));
    s += buf;
    return len;
  };

  define(fn, {
    get str() {
      return s;
    },
    puts: PutsFunction(fn),
    write: fn,
    close: () => {},
    [Symbol.toStringTag]: `StringWriter`,
  });

  return fn;
}

function ArrayWriter(
  arr,
  t = (buf, len) => {
    if(!types.isArrayBuffer(buf)) buf = toArrayBuffer(buf);
    return buf.slice(0, len ?? buf.byteLength);
  },
) {
  const fn = (buf, len) => (arr.push(t(buf, len)), len);

  define(fn, {
    puts: PutsFunction(fn),
    write: fn,
    close: () => {},
    [Symbol.toStringTag]: `ArrayWriter`,
    inspect() {
      return inspect({ arr }) ?? this[Symbol.toStringTag];
    },
  });

  return fn;
}

function DummyWriter(name) {
  const fn = (buf, len) => len;

  define(fn, {
    name,
    puts: PutsFunction(fn),
    write: fn,
    close: () => {},
    [Symbol.toStringTag]: `DummyWriter< ${name} >`,
    inspect() {
      return inspect({ fd }) ?? this[Symbol.toStringTag];
    },
  });

  return fn;
}

/* module name -> absolute file or directory, from -M NAME=PATH */
const moduleMap = new Map(),
  moduleMapSpecs = [];

function AddModuleMap(spec) {
  const eq = spec.indexOf('=');

  if(eq <= 0 || eq == spec.length - 1) throw new ArgumentError(`--module-map expects NAME=PATH, got '${spec}'`);

  const name = spec.slice(0, eq),
    file = resolve(spec.slice(eq + 1));

  if(!exists(file)) throw new ArgumentError(`--module-map ${name}: '${spec.slice(eq + 1)}' does not exist`);

  moduleMap.set(name, file);
}

/* an import specifier equal to a mapped NAME (or NAME/sub/path for a mapped directory)
   becomes the mapped path, so it is resolved and bundled like any other file import */
function RemapModule(name) {
  if(typeof name != 'string' || moduleMap.size == 0) return name;

  if(moduleMap.has(name)) return moduleMap.get(name);

  for(const [from, to] of moduleMap) if(name.startsWith(from + '/') && isDirectory(to)) return join(to, name.slice(from.length + 1));

  return name;
}

/* the file a directory names through its package.json: "exports" '.'
   with the import condition, else "main", else index.js; undefined when none */
function PackageDirectory(dir) {
  const abs = resolve(dir),
    pjson = readPackageJson(abs);

  try {
    return pjson?.exports != null ? packageExportsResolve(abs, '.', pjson.exports) : legacyMainResolve(abs, pjson);
  } catch(e) {}
}

function AddDep(source, file) {
  source = NormalizePath(source);

  if(debug > 2) console.log(`Add dependency '${file}' to '${source}'`);
  dependencyTree(source).push(file);
}

function LeadingWS(str) {
  let m = str.match(/[^\s]/);
  return m?.index ?? 0;
}

function Range(file, start, end) {
  let buf;
  if((buf = BufferFile(file))) {
    this.file = file;
    this.start = start ?? 0;
    this.end = end ?? buf.byteLength;
    return this;
  }

  return null;
}

Range.prototype.toString = function() {
  let buf = BufferFile(this.file);
  return buf.slice(this.start, this.end);
};

function InRange([start, end], i) {
  if(i >= start && i < end) return true;
  return false;
}

Object.assign(Range, {
  merge(...args) {
    return new Range(args[0].file, Math.min(...args.map(r => (Array.isArray(r) ? r[0] : r.start))), Math.max(...args.map(r => (Array.isArray(r) ? r[1] : r.end))));
  },
});

class NumericRange extends Array {
  constructor(start, end) {
    super(2);
    if(isNaN(+start)) start = 0;
    this[0] = +start;
    if(isNaN(+end)) end = this[0];
    this[1] = end;
  }

  get start() {
    return this[0];
  }

  set start(value) {
    this[0] = +value;
  }

  get end() {
    return this[1];
  }

  set end(value) {
    this[1] = +value;
  }

  get size() {
    return this[1] - this[0];
  }

  clone() {
    return new NumericRange(...this);
  }

  inside(n) {
    let [s, e] = this;
    return n >= s && n < e;
  }

  static between([s1, e1], [s2, e2]) {
    if(s2 > e1) return [e1, s2];
    if(s1 > e2) return [e2, s1];
  }
}

define(
  NumericRange.prototype,
  nonenumerable({
    [Symbol.toStringTag]: 'NumericRange',
    [inspectSymbol](depth, opts) {
      const [start, end] = this;
      let s = '';
      const pad = s => (s + '').padEnd(5);
      s += `\x1b[1;36m${pad(start)}\x1b[0m`;
      s += ` - `;
      s += `\x1b[1;36m${pad('+' + (end - start))}\x1b[0m`;
      s = `[ ${s} ]`;
      return s;
    },
  }),
);

class FileMap extends Array {
  static buffers = mapWrapper(fileBuffers);
  static serials = mapWrapper(new WeakMap());

  constructor(file, buf) {
    super();
    if(typeof file != 'number') {
      this.file = file;
      buf ??= BufferFile(file);
      if(!buf) throw new Error(`FileMap buf == ${buf}`);
      this.push([[0, buf.byteLength], buf]);
      fileMaps.set(file, this);
    }
  }

  reset() {
    const { length, buffer } = this;
    this.splice(0, length, [[0, buffer.byteLength], buffer]);
  }

  get buffer() {
    return FileMap.buffers(resolve(this.file));
  }

  static for(file, buf) {
    let m;
    if(file && (m = fileMaps.get(file))) return m;
    if(isObject(file) && file instanceof FileMap) return file;
    else if(file === null && !buf) {
      let obj = {
        isEmpty() {
          return true;
        },
        toString() {
          return '';
        },
        [Symbol.toStringTag]: 'FileMap(empty)',
      };
      return Object.setPrototypeOf(obj, FileMap.prototype);
    }

    if(fileMaps.has(file)) return fileMaps.get(file);
    buf ??= FileMap.buffers(resolve(file));
    return new FileMap(file, buf);
  }

  splitAt(pos) {
    let i;
    if((i = this.findPos(pos)) != -1) {
      const [range, buf] = this[i];
      const [start, end] = range;

      if(start === pos) return i;

      this.splice(i + 1, 0, [new NumericRange((range[1] = pos), end), buf]);
      return i + 1;
    }

    return -1;
  }

  findPos(pos) {
    const n = this.length;

    for(let i = 0; i < n; i++) {
      const [range, buf] = this[i];
      const next = this[i + 1];

      if(range) {
        let [start, end] = range;
        if(pos < end) return i;
      }
    }

    return -1;
  }

  insertAt(pos, ...args) {
    let i;
    const entries = args.map(file => (types.isArrayBuffer(file) ? [null, file] : [null, null, file]));

    if((i = this.splitAt(pos)) != -1) {
      this.splice(i, 0, ...entries);
      return i;
    }
  }

  replaceRange(range, file) {
    const { buffer } = this;

    if(Array.isArray(range) && !(range instanceof NumericRange)) range = new NumericRange(...range);
    const sliceIndex = n => {
      let i, r, item;

      if(this[0] && this[0][0] != null) {
        const range = new NumericRange(...this[0][0]);
        if(n < range.start) return 0;
      }

      const { length } = this;

      for(i = 0; i < length; i++) {
        if(!types.isArrayBuffer(this[i][1])) continue;

        if(this[i] && (item = this[i][0])) {
          const [start, end] = item;
          if(n < end) break;
        }
      }

      return i;
    };

    let i = sliceIndex(range[0]);
    let j = sliceIndex(range[1]);

    /* nothing of the range is left to replace: it lies inside text that was replaced before */
    if(i >= this.length && this.length && this[this.length - 1][0] && range[0] >= this[this.length - 1][0][1]) return;
    if(this[i] && this[i][0] && range[0] < this[i][0][0] && range[1] <= this[i][0][0]) return;

    if(!this[i] || !this[i][0])
      throw new Error(`range=${range}\nlength=${this.length}\nstart=${i}\nend=${j}\nthis[${i}]=${inspect(this[i])}\nthis[${i - 1}]=${inspect(this[i - 1])}\nthis[${i + 1}]=${inspect(this[i + 1])}`);

    /* a range starting in already replaced text begins at the next buffer chunk */
    if(range[0] < this[i][0][0]) range[0] = this[i][0][0];

    const [, buf] = this[i];
    const empty = typeof file != 'string';
    const entry = [range, null].concat(empty ? [] : [file]);
    let at;

    if(range[0] > this[i][0][0]) {
      /* starts inside chunk i: keep its head, and its tail too when the range ends in it */
      if(i == j) {
        const [r] = this[i];

        this.splice(++j, 0, [new NumericRange(...r), buf]);
      }

      this[i][0][1] = range[0];
      at = i + 1;
    } else {
      /* starts at the chunk's start: chunk i goes entirely */
      at = i;
    }

    /* everything between the kept head and the chunk the range ends in is replaced */
    this.splice(at, j - at);

    const tail = this[at];

    if(tail && tail[0] && types.isArrayBuffer(tail[1])) {
      tail[0][0] = Math.max(tail[0][0], range[1]);

      if(tail[0][0] >= tail[0][1]) this.splice(at, 1);
    }

    if(!empty) this.splice(at, 0, entry);
  }

  stringAt(n) {
    const arr = [];
    const wr = ArrayWriter(arr, (buf, len) => toString(buf, len));
    const item = this.at(n) ?? '';

    if(this[n][1] === null && this[n][2] === '') wr.puts('');
    else if(isObject(item) && 'write' in item) item.write(wr);
    else if(typeof item == 'string') wr.puts(item);
    else wr.write(item);

    return arr.join('');
  }

  at(i) {
    if(!this[i]) return null;
    let [range, buf, file] = this[i];
    //console.log(`at(${i})`, { range, buf, file });

    if(types.isArrayBuffer(buf)) return buf.slice(...(range ?? []));

    if(file === '') file = this.file;

    if(buf == null && typeof file == 'string') {
      if(!isFile(file)) throw Error(`FileMap\x1b[1;35m<${this.file}>\x1b[0m Inexistent file '${file}'`);
      return FileMap.for(file);
    }
  }

  firstChunk() {
    return this.findIndex(([range, buf], i) => range && buf && !IsWhitespace(toString(buf.slice(...range))));
  }

  lastChunk() {
    return this.findLastIndex(([range, buf], i) => range && buf && !IsWhitespace(toString(buf.slice(...range))));
  }

  write(out, depth = 0, serial) {
    if(debug > 3)
      debugLog(`FileMap\x1b[1;35m<${this.file}>\x1b[0m.write`, compact(1), {
        out,
        depth,
        serial,
      });
    let r,
      written = 0;

    const { length } = this;
    serial ??= randInt(0, 1000);

    if(FileMap.serials(this) === serial) return 0;
    FileMap.serials(this, serial);

    if(typeof out == 'string') out = FileWriter(out);
    const first = this.firstChunk();
    const last = this.lastChunk();

    if(debug > 3)
      debugLog(`FileMap\x1b[1;35m<${this.file}>\x1b[0m.write`, compact(2), {
        chunks: [this.at(first), this.at(last)],
      });

    for(let i = 0; i < length; i++) {
      let str = this.at(i);

      if(str === null || str === undefined) continue;

      let len = str.byteLength ?? str.length;

      if(isObject(str)) {
        if(str instanceof FileMap) {
          if(str.serial === serial) {
            r = 0;
            continue;
          }

          r = str.write(out, depth + 1, serial);
        } else {
          if(depth > 0 && i == first) out.puts(FileBannerComment(this.file, 0));

          r = out.write(str, len);

          if(depth > 0 && i == last) out.puts(FileBannerComment(this.file, 1));
        }
      } else {
        let type = getTypeName(str);
        console.log('invalid type:', type);
        throw new Error(type);
      }

      if(debug > 3) debugLog(`FileMap\x1b[1;35m<${this.file}>\x1b[0m.write`, `[${i + 1}/${length}]`, `result=${r}`);

      if(r < 0) {
        let err = error();
        throw new Error(`error writing (fd=${out.fd}) ${len} bytes: ` + inspect(err));
        break;
      }

      written += r;
    }

    return written;
  }

  trim() {
    const { length } = this;

    for(let i = 0; i < length; i++) {
      let s = this.stringAt(i);

      if(IsWhitespace(s)) {
        this[i][1] = null;
        this[i][2] = '';
      }
    }
  }

  toString() {
    const { length } = this;
    let s = '';

    for(let i = 0; i < length; i++) s += this.stringAt(i);

    return s;
  }

  [Symbol.inspect](depth, opts) {
    const nl = '\n' + '  '.repeat(depth);
    return `\x1b[1;31mFileMap\x1b[1;35m<${this.file}>\x1b[0m [` + nl + this.map(el => inspect(el, { ...opts, compact: true, maxArrayLength: 16 })).join(',' + nl) + nl.slice(0, -2) + '}';
  }
}

FileMap.prototype[Symbol.toStringTag] = 'FileMap';

function BufferFile(file, buf) {
  file = resolve(file);

  if(!buf) buf = fileBuffers.get(file) ?? buffers[file];

  if(!buf) buf = buffers[file] ?? readFileSync(file, { flag: 'r' });

  /* the chunk bookkeeping works on ArrayBuffers, readFileSync() returns a Buffer */
  if(ArrayBuffer.isView(buf)) buf = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);

  if(typeof buf == 'object' && buf !== null) {
    bufferRef.set(buf, file);
    fileBuffers.set(file, buf);
    buf.file = file;
  }

  return buf;
}

function* DependencyTree(root, indent = ' ', spacing = false, depth = 0, pre = '', fn = (name, depth) => `${name} (${depth})`) {
  if(depth == 0) yield pre + stripLeadingDotSlash(fn(root, depth)) + `\n`;

  /* AddDep() keys by NormalizePath(source); a file nothing was recorded for has no dependencies */
  const a = dependencyMap.get(NormalizePath(root)) ?? [];
  const { length } = a;

  for(let i = 0; i < length; i++) {
    if(spacing) yield (pre + indent + `│  ` + '\n').repeat(Number(spacing));

    yield pre + indent + (i < length - 1 ? `├─ ` : `└─ `) + stripLeadingDotSlash(fn(a[i], depth + 1)) + '\n';

    yield* DependencyTree(a[i], indent, spacing, depth + 1, pre + indent + (i < length - 1 ? `│  ` : `   `));
  }

  function stripLeadingDotSlash(n) {
    if(n.startsWith('./')) n = n.slice(2);
    return n;
  }
}

function SpreadAndJoin(iterator, separator = '') {
  return [...iterator].join(separator);
}

function* PrintUserscriptBanner(fields) {
  const defaults = {
    name: 'https://github.com/rsenn',
    namespace: 'https://github.com/rsenn',
    version: '1.0',
    description: '',
    author: 'Roman L. Senn',
    match: 'http*://*/*',
    icon: 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==',
    grant: 'none',
  };

  const keys = Object.keys(defaults).concat(Object.keys(fields)).unique();
  yield `// ==UserScript==`;

  for(let name of keys) {
    const value = fields[name] ?? defaults[name];

    yield `// @${name.padEnd(12)} ${value}`;
  }

  yield `// ==/UserScript==`;
}

/* words a named import cannot bind as they are, X.default, X.delete */
const RESERVED = new Set(
  ('arguments await break case catch class const continue debugger default delete do else enum eval export extends false finally for function ' +
    'if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof var void while with yield').split(' '),
);

/* the names that `spec`, imported by `file`, exports. A file is parsed, a
 * builtin or search path module is loaded.
 *
 *   returns Promise<Set|null>   null when they cannot be told
 */
async function ExportNames(spec, file, seen = new Set()) {
  try {
    const url = import.meta.resolve(spec, resolve(file));

    if(!url.startsWith('file://')) return new Set(Object.keys(await import(url)));

    const source = decodeURIComponent(url.slice(7)),
      names = new Set();

    if(seen.has(source)) return names;
    seen.add(source);

    const { exports, format, error: failed } = parse(toString(BufferFile(source)));

    if(failed || format != 'module') return null;

    for(const { name, path: from } of exports) {
      if(name != '*') {
        names.add(name);
        continue;
      }

      const more = await ExportNames(from, source, seen);

      if(!more) return null;

      for(const n of more) if(n != 'default') names.add(n);
    }

    return names;
  } catch(e) {
    return null;
  }
}

/* -N: the source of `file` with import * as ns rewritten to import { a, b },
 * and ns.a, ns?.a replaced by a. A member whose name the file already uses
 * is imported as ns_a. A namespace used any other way (ns[x], f(ns), a
 * variable also called ns) stays as it is, with a warning on stderr. So does
 * one with a member its module does not export.
 * modules limits it to imports of those specifiers, [] is all of them.
 *
 *   returns Promise<string|null>   null when there is nothing to rewrite
 */
async function NamedImports(file, modules = []) {
  const bytebuf = BufferFile(file),
    text = toString(bytebuf),
    toByte = ByteOffsets(text, bytebuf.byteLength);
  const { imports, error: lexError } = parse(text);

  if(lexError) throw new Error(`${file}:${lexError.line}:${lexError.column}: ${lexError.code}`);

  const namespaces = new Map();

  for(const r of imports) {
    if(r.kind != 'import-statement') continue;

    for(const { imported, local } of r.bindings) if(imported == '*' && (!modules.length || modules.includes(r.path))) namespaces.set(local, { spec: r.path, start: toByte(r.range[0]), end: toByte(r.range[1]), members: new Map(), edits: [] });
  }

  if(!namespaces.size) return null;

  const lexer = new ECMAScriptLexer(bytebuf, file),
    tokens = [];

  for(let token; (token = lexer.nextToken());) if(!/comment|whitespace/i.test(token.type)) tokens.push(token);

  const isDot = t => t?.lexeme == '.' || t?.lexeme == '?.';
  const isWord = t => t?.type == 'identifier' || t?.type == 'keyword' || /Literal$/.test(t?.type) && /^[A-Za-z_$]/.test(t.lexeme);
  /* every name the file uses for itself: not a property, not an object key */
  const taken = new Set(RESERVED);

  for(let i = 0; i < tokens.length; i++) {
    const token = tokens[i],
      prev = tokens[i - 1]?.lexeme,
      name = token.lexeme;

    if(!isWord(token) || isDot(tokens[i - 1])) continue;
    if(tokens[i + 1]?.lexeme == ':' && (prev == '{' || prev == ',')) continue;

    const ns = namespaces.get(name);

    if(!ns) {
      taken.add(name);
      continue;
    }

    /* the import statement itself */
    if(token.byteRange[0] >= ns.start && token.byteRange[0] < ns.end) continue;

    if(isDot(tokens[i + 1]) && isWord(tokens[i + 2])) {
      ns.edits.push({ range: [token.byteRange[0], tokens[i + 2].byteRange[1]], member: tokens[i + 2].lexeme });
      i += 2;
    } else {
      ns.other ??= token;
    }
  }

  const edits = [];

  for(const [name, ns] of namespaces) {
    let reason;

    if(ns.other) reason = `'${name}' is used without .member on line ${toString(bytebuf.slice(0, ns.other.byteRange[0])).split('\n').length}`;
    else if(!ns.edits.length) reason = 'no member is used';
    else {
      const exported = await ExportNames(ns.spec, file),
        missing = exported && unique(ns.edits.map(e => e.member).filter(m => !exported.has(m)));

      if(!exported) reason = `the exports of '${ns.spec}' cannot be told`;
      else if(missing.length) reason = `'${ns.spec}' has no export ${missing.join(', ')}`;
    }

    if(reason) {
      console.error(`${file}: keeping '* as ${name}': ${reason}`);
      continue;
    }

    for(const { range, member } of ns.edits) {
      if(!ns.members.has(member)) {
        let local = member;

        if(taken.has(local)) local = `${name}_${member}`;
        while(taken.has(local)) local += '_';

        taken.add(local);
        ns.members.set(member, local);
      }

      edits.push([range, ns.members.get(member)]);
    }

    const list = [...ns.members].map(([member, local]) => (member == local ? member : `${member} as ${local}`));
    const statement = toString(bytebuf.slice(ns.start, ns.end)).replace(/\*\s*as\s+[^\s'"]+/, () => `{ ${list.join(', ')} }`);

    edits.push([[ns.start, ns.end], statement]);
  }

  return edits.length ? ApplyEdits(bytebuf, edits) : null;
}

/* a name for the namespace of spec: node:fs is fs, lib/walk-files.js is
 * walkFiles, one the file has gets Ns appended */
function NamespaceName(spec, taken) {
  const base = spec.replace(/\/+$/, '').replace(/^.*[/:]/, '').replace(/\.[cm]?[jt]sx?$|\.so$/, '');
  let name = base.replace(/[^A-Za-z0-9_$]+(.)?/g, (m, c = '') => c.toUpperCase()).replace(/^(?=\d)/, '_') || 'ns';

  if(taken.has(name)) name += 'Ns';
  while(taken.has(name)) name += '_';

  taken.add(name);
  return name;
}

/* -S, the reverse of -N: the source of `file` with import { a, b as c }
 * rewritten to import * as ns, and a, c replaced by ns.a, ns.b. An import
 * with a name the file also exports or declares locally stays, with a
 * warning on stderr. modules limits it to those specifiers, [] is all.
 *
 *   returns string|null   null when there is nothing to rewrite
 */
function StarImports(file, modules = []) {
  const bytebuf = BufferFile(file),
    text = toString(bytebuf),
    toByte = ByteOffsets(text, bytebuf.byteLength);
  const { imports, error: lexError } = parse(text);

  if(lexError) throw new Error(`${file}:${lexError.line}:${lexError.column}: ${lexError.code}`);

  const statements = imports.filter(r => r.kind == 'import-statement' && !r.reexport);
  const { refs, exported, shadowed, toks } = findUses(text, file);
  const taken = new Set(RESERVED),
    /* specifier to namespace name, the ones the file already imports first */
    namespaces = new Map(),
    locals = new Map(),
    edits = [];

  for(const r of statements) for(const { imported, local } of r.bindings) if(imported == '*') namespaces.set(r.path, local);

  for(let i = 0; i < toks.length; i++) if(toks[i].lexeme != '.' && toks[i - 1]?.lexeme != '.' && toks[i - 1]?.lexeme != '?.') taken.add(toks[i].lexeme);

  for(const r of statements) {
    /* bindings[0] is the default of import d, ... */
    const hasDefault = /^import\s*[^\s{*'"]/.test(toString(bytebuf.slice(toByte(r.range[0]), toByte(r.range[1]))));
    const named = r.bindings.slice(hasDefault ? 1 : 0).filter(b => b.imported != '*');

    if(!named.length || (modules.length && !modules.includes(r.path))) continue;

    const blocked = named.find(({ local }) => exported.has(local) || shadowed.has(local));

    if(blocked) {
      console.error(`${file}: keeping the import of '${r.path}': '${blocked.local}' is ${exported.has(blocked.local) ? 'exported' : 'also a local name'}`);
      continue;
    }

    const start = toByte(r.range[0]);
    let end = toByte(r.range[1]);
    const statement = toString(bytebuf.slice(start, end)),
      isNew = !namespaces.has(r.path);

    if(isNew) namespaces.set(r.path, NamespaceName(r.path, taken));

    const ns = namespaces.get(r.path),
      withDefault = named.length < r.bindings.length;

    for(const { imported, local } of named) locals.set(local, /^[A-Za-z_$][\w$]*$/.test(imported) ? `${ns}.${imported}` : `${ns}[${quote(imported, "'")}]`);

    if(isNew) edits.push([[start, end], statement.replace(/\{[^}]*\}/, () => `* as ${ns}`)]);
    else if(withDefault) edits.push([[start, end], statement.replace(/\s*,\s*\{[^}]*\}/, '')]);
    else {
      /* the whole statement goes, with its ; and newline */
      const rest = toString(bytebuf.slice(end)).match(/^[ \t]*;?[ \t]*\r?\n?/)[0];

      edits.push([[start, end + rest.length], '']);
    }
  }

  if(!edits.length) return null;

  for(const { tok, shorthand } of refs) {
    const member = locals.get(tok.lexeme);

    if(member) edits.push([tok.byteRange, shorthand ? `${tok.lexeme}: ${member}` : member]);
  }

  return ApplyEdits(bytebuf, edits);
}

/* bytebuf as a string, each [[start, end], str] byte range replaced */
function ApplyEdits(bytebuf, edits) {
  let result = '',
    pos = 0;

  for(const [[start, end], str] of edits.sort((a, b) => a[0][0] - b[0][0])) {
    result += toString(bytebuf.slice(pos, start)) + str;
    pos = end;
  }

  return result + toString(bytebuf.slice(pos));
}

/* every option of getOpt() in main() has its entry here */
const HELP = `Usage: resolve-imports.js [OPTIONS] FILE...
       list-imports.js [OPTIONS] FILE...     same as --list-imports
       check-imports.js [OPTIONS] FILE...    same as --check-imports

Follows the imports of ES modules. A FILE of -, or no FILE when standard input
is not a terminal, reads a script from standard input.

Modes (default: bundle):
  (none)                 print FILE as one module: each imported file is put in
                         place of its import statement, between banner comments.
                         Imports of builtins and search path modules are
                         collected into one header at the top.
      --list-imports     print "FILE:MODULE NAME..." per import of FILE, dynamic
                         imports and require() included
      --check-imports    print nothing; fail if a static import does not resolve
  -m, --merge            rewrite each FILE in place: one import statement per
                         module, at the place of the first
  -N[MODULES], --named-imports[=MODULES]
                         rewrite each FILE in place: import * as ns becomes
                         import { a, b }, and ns.a, ns?.a become a
  -S[MODULES], --star-imports[=MODULES]
                         the reverse: import { a, b } becomes
                         import * as ns, and a becomes ns.a

Bundle:
  -o, --output FILE      write to FILE instead of stdout (also with -m and -N)
  -r, --recursive        follow the imports of imported files (default)
  -R, --no-recursive     leave the imports of imported files as they are
  -M, --module-map NAME=PATH
                         treat the specifier NAME as the file PATH and bundle
                         it, a directory PATH also maps NAME/sub/path;
                         repeatable
  -I, --remove-imports   no header: builtin imports stay where they are
  -C, --remove-comments  drop the comments
  -E, --remove-exports   drop export { a, b } lists, export before a
                         declaration stays
  -G, --global-exports   append Object.assign(globalThis, {...}) with the names
                         of the export lists and export ... from statements of
                         FILE, repeat to include files one level deeper (-GG)
  -U, --userscript       wrap in a ==UserScript== header and a function

Merge (-m):
  -u, --remove-unused    also drop the imported names FILE does not use

Named imports (-N):
  MODULES, comma separated and repeatable (-Nos,std -Nfs), limits the rewrite
  to the imports of these specifiers, as written: fs does not match node:fs.
  MODULES follows -N without a space, -N FILE rewrites all of FILE.
  A member whose name FILE already uses is imported as ns_name. A namespace
  is kept, with a warning, when it is used in any other way (ns[x], f(ns), a
  variable also called ns), when its module lacks a member (a missing ns.a is
  undefined, import { a } of it fails to load) or when its exports cannot be
  told. To tell them, a builtin or search path module is loaded, a file is
  only read. -M and -p do not apply.

Star imports (-S):
  MODULES as for -N. ns is named after the specifier, node:fs gives fs, with
  Ns appended when FILE has that name already. A * as ns import of the same
  module is used instead. A default import stays. An import is kept, with a
  warning, when FILE exports one of its names or also declares it locally.

Reports, next to any mode that follows imports:
  -d, --show-dependencies
                         tree of the files each file imports (stderr)
  -l, --print-files      name each file as it is processed
  -L, --no-print-files   do not
      --print-imports    print "FILE:MODULE NAME..." per import of each file

Resolving:
  Specifiers resolve as qjsm resolves them, relative to the importing file, and
  packages in node_modules through their package.json. A path may leave out .js.
  -p, --read-package     apply "_moduleAliases" of ./package.json first
  -P, --no-read-package  do not (default)

Other:
  -q, --quiet            no diagnostics, only results and errors
  -x, --debug            more diagnostics, repeatable (or DEBUG=N)
  -O, --log FILE         write the command line and the processed files to FILE
  -t, --time             report each file as it is lexed
  -y, --interactive      start a REPL afterwards
  -h, --help             show this help

Accepted without effect: -c, -e, -f, -i, -s, -v.

Exit status is 1 for an unresolved import or a usage error.

Examples:
  resolve-imports.js -o bundle.js main.js
  resolve-imports.js -M lexer=./lib/lexer -o bundle.js main.js
  resolve-imports.js -m -u script.js
  resolve-imports.js -N script.js
  resolve-imports.js -N -o new.js script.js
  list-imports.js -q src/*.js
`;

async function main(...args) {
  /* -NMODULES, -SMODULES: empty is every module */
  const namedModules = [],
    starModules = [];

  Object.assign(globalThis, {
    ProcessFile,
    IsBuiltin,
    toString,
    LeadingWS,
    FileMap,
    NumericRange,
    ArrayWriter,
    DummyWriter,
    FdWriter,
    StringWriter,
    FileWriter,
    ResolveAlias,
    Range,
  });

  globalThis.console = new Console(std_err, {
    inspectOptions: {
      colors: true,
      depth: 2,
      stringBreakNewline: true,
      maxStringLength: 1000,
      maxArrayLength: 100,
      compact: 1,
      hideKeys: [Symbol.toStringTag /*, 'code'*/],
    },
  });
  let optind = 0,
    code = 'c',
    exp = true;

  let out,
    stream = define(
      { indent: 0 },
      {
        lines: [],
        write(buf, len) {
          let s = toString(buf, 0, len);
          return this.puts(s);
        },
        puts(s) {
          let pad = '  '.repeat(this.indent);
          this.lines.push(...s.split(/\r?\n/g).map(line => pad + line));
          return s.length;
        },
        close() {
          let prev = '';
          const isWS = s => s.trim() == '';
          for(let line of this.lines) {
            if(!(isWS(line) && isWS(prev))) {
              out.puts(line.trimEnd() + '\n');
            }

            prev = line;
          }

          out.close();
        },
      },
    );

  let opts;
  const params = (globalThis.params = getOpt(
    (opts = {
      help: [false, null, 'h'],
      debug: [false, () => ++debug, 'x'],
      interactive: [false, null, 'y'],
      log: [true, file => (logFile = FileWriter(file)), 'O'],
      verbose: [false, () => ++verbose, 'v'],
      sort: [false, null, 's'],
      'case-sensitive': [false, null, 'c'],
      quiet: [false, () => (quiet = (quiet | 0) + 1), 'q'],
      export: [false, () => (exp = true), 'e'],
      imports: [false, () => (onlyImports = true), 'i'],
      //'relative-to': [true, arg => (relativeTo = path.resolve(arg)), 'R'],
      output: [true, file => (outputFile = file), 'o'],
      flatten: [false, null, 'f'],
      merge: [false, null, 'm'],
      recursive: [false, () => (recursive = true), 'r'],
      'no-recursive': [false, () => (recursive = false), 'R'],
      'remove-exports': [false, () => (removeExports = true), 'E'],
      'remove-imports': [false, () => (removeImports = true), 'I'],
      'check-imports': [false, () => (scriptArgs[0] = 'check-imports'), null],
      'list-imports': [false, () => (scriptArgs[0] = 'list-imports'), null],
      'remove-comments': [false, () => (removeComments = true), 'C'],
      'global-exports': [false, () => ++globalExports, 'G'],
      'show-dependencies': [false, () => ++showDeps, 'd'],
      'print-imports': [false, () => (printImports = true), null],
      'print-files': [false, () => (printFiles = true), 'l'],
      'no-print-files': [false, () => (printFiles = false), 'L'],
      'module-map': ['NAME=PATH', spec => moduleMapSpecs.push(spec), 'M'],
      'read-package': [false, () => (readPackage = true), 'p'],
      'no-read-package': [false, () => (readPackage = false), 'P'],
      userscript: [false, () => (userScript = true), 'U'],
      'remove-unused': [false, null, 'u'],
      'named-imports': ['[MODULES]', v => (typeof v == 'string' && namedModules.push(...v.split(',')), true), 'N'],
      'star-imports': ['[MODULES]', v => (typeof v == 'string' && starModules.push(...v.split(',')), true), 'S'],
      time: [false, () => (showTiming = true), 't'],
      '@': 'files',
    }),
    args,
  ));

  //if(debug > 1) console.log('main', { debug, logFile, quiet, exp, onlyImports, relativeTo, outputFile, recursive, removeExports, removeImports, removeComments, globalExports, showDeps, printImports, printFiles, readPackage, userScript, showTiming, });

  if(!debug) if (process.env.DEBUG) debug = +process.env.DEBUG;

  if(params.help) {
    std_puts(HELP);
    exit(0);
  }

  /* validated here: an exception thrown from inside the option handler would be swallowed */
  for(const spec of moduleMapSpecs) AddModuleMap(spec);

  let doOutput = true;

  let files = params['@'];

  /* standard input: the file `-`, or no file at all when it is not a terminal; it is read as a script */
  if(!files.length && !isatty(0)) files = ['-'];

  files = files.map(file => {
    if(file != '-') return file;

    buffers[resolve(STDIN_NAME)] = toArrayBuffer(std_in.readAsString());
    return STDIN_NAME;
  });

  if(/check-import/.test(scriptArgs[0])) {
    if(printFiles === undefined) printFiles = false;
    onlyImports = false;
    outputFile = null;
    out = DummyWriter('/dev/null');
  } else if(/list-import/.test(scriptArgs[0])) {
    if(printFiles === undefined && printImports === undefined) printImports = true;
    quiet = true;
    onlyImports = true;
    outputFile = null;
    out = DummyWriter('/dev/null');
  } else if(!params.merge) {
    if(typeof recursive == 'undefined') recursive = true;
  }

  if(params.merge) {
    onlyImports = !params['remove-unused'];
    if(params['remove-unused']) identifiersUsed = globalThis.identifiersUsed ??= memoize(arg => new Set());
  }

  if(typeof recursive == 'undefined') recursive = false;

  /* -q: no diagnostics at all; results (--print-files, --print-imports, the output) and errors still show */
  if(quiet) for(const method of ['log', 'debug', 'info']) console[method] = () => {};

  const { sort, 'case-sensitive': caseSensitive } = params;

  if(outputFile) out = FileWriter(outputFile);

  let argList = [...scriptArgs];

  //log =  (...args) => console.log(`${file}:`, ...args);

  logFile(`Start of: ${argList.join(' ')}\n`);

  if(!files.length) throw new ArgumentError('Expecting argument <files...>');

  /* rewrites only the named files, in place unless -o or standard input */
  if(params['named-imports'] && params['star-imports']) throw new ArgumentError('-N and -S exclude each other');

  if(params['named-imports'] || params['star-imports']) {
    for(const file of files) {
      const str = params['star-imports'] ? StarImports(file, starModules) : await NamedImports(file, namedModules);

      if(outputFile || file == STDIN_NAME) {
        out ??= FdWriter(1, 'stdout');
        out.puts(str ?? toString(BufferFile(file)));
      } else if(str !== null) {
        const writer = FileReplacer(file);

        writer.puts(str);
        writer.close();
      }
    }

    if(outputFile) out.close();
    return;
  }

  const results = (globalThis.results = []);

  for(let file of files) {
    const result = ProcessFile(file, recursive, 0);

    if(debug >= 1) console.log('result', compact(2, { depth: 2 }), result);

    //Object.freeze(result.map);

    results.push(result);

    if(params.merge) {
      const map = result.map ?? FileMap.for(file);

      map.reset();

      const statements = result.imports.filter(st => !st.reexport);

      if(statements[0]) {
        const [start] = statements[0].range;

        for(let st of statements) map.replaceRange(st.range, '');

        const used = identifiersUsed && identifiersUsed(file);
        const outstr = merge(statements)
          .map(st => {
            const bindings = st.bindings.filter(({ local }) => {
              if(used && !used.has(local)) {
                console.log(`Removing unused import identifier '${local}' imported from '${st.file}'`);
                return false;
              }

              return true;
            });

            if(st.bindings.length && !bindings.length) return '';

            return st.attributes ? st.code : print({ ...st, path: st.file, bindings });
          })
          .filter(istr => istr !== '')
          .join('\n');

        map.insertAt(start, toArrayBuffer(outstr));
        map.trim();

        if(outputFile || file == STDIN_NAME) {
          out ??= FdWriter(1, 'stdout');
          map.write(out);
        } else {
          const writer = FileReplacer(file);

          map.write(writer);
          writer.close();
        }
      }

      doOutput = false;
    }
  }

  if(params.merge) out?.close();

  if(debug > 3) console.log('results', console.config({ compact: 3, depth: Infinity }), results);

  /* the builtin imports of every file, hoisted into one header */
  const hoisted = allImports()
    .filter(imp => imp.external)
    .map(imp => ({ ...imp, path: ResolveAlias(imp.file) }));

  if(doOutput) {
    const str = merge(hoisted)
      .map(imp => (imp.attributes ? imp.code : print(imp)) + '\n')
      .join('');

    if(debug >= 1) console.log('header =', str);

    out ??= FdWriter(1, 'stdout');

    if(globalSheBang) out.puts(globalSheBang.lexeme + '\n');

    if(!removeImports) out.puts(str + '\n');

    if(userScript) {
      for(let line of PrintUserscriptBanner({
        name: out.file,
        'run-at': 'document-start',
        version: '1.0',
        description: files.join(', '),
        downloadURL: `https://localhost:9000/${out.file}`,
        updateURL: `https://localhost:9000/${out.file}`,
      }))
        stream.puts(line);

      stream.puts("\n(function() {\n  'use strict';\n");
      ++stream.indent;
    }

    if(debug > 1) console.log('out', out, out.file);

    if(out.file) {
      let nbytes;

      try {
        if(debug >= 1) console.log(`results[0]`, compact(2, { depth: Infinity }), results[0]);
        nbytes = results[0].map.write(stream);
      } catch(error) {
        console.error(`write error ('${out.file}'):`, error);
        throw error;
      }

      if(debug >= 1) console.log(`${nbytes} bytes written to '${out.file}'`);
    }

    if(globalExports) {
      const maxDepth = globalExports - 1;
      let exportedNames = footer.filter(({ depth }) => depth <= maxDepth);

      if(debug > 3) console.log(`exportedNames`, exportedNames);

      const isIdent = n => typeof n == 'string' && n != 'default' && /^[A-Za-z_$][\w$]*$/.test(n);

      exportedNames = exportedNames
        .flatMap(({ names }) => names ?? [])
        .filter(([local, exp]) => isIdent(local) && isIdent(exp))
        .map(([local, exp]) => (local == exp ? local : `${exp}: ${local}`))
        .unique();

      stream.puts(`\nObject.assign(globalThis, { ${exportedNames.join(', ')} });\n`);
    }

    if(userScript) {
      --stream.indent;
      stream.puts('})();\n');
    }

    stream.close();
  }

  if(params.interactive) startInteractive();

  logFile(`Processed files: ${SpreadAndJoin(dependencyMap.keys(), ' ')}\n`);
}

try {
  await main(...scriptArgs.slice(1));
} catch(error) {
  if(error instanceof ArgumentError || error instanceof ResolveError) {
    console.error(error instanceof ResolveError ? `error: ${error.message}` : `${error.constructor.name}: ${error.message}`);
    exit(1);
  }

  console.error(`${error.constructor.name}: ${error.message}${error.stack ? '\n' + error.stack : ''}`);
  startInteractive();
} finally {
}

function ProcessFile(source, recursive, depth = 0) {
  if(modules[source]) return modules[source];

  const log = (...args) => console.log(`[${depth}]\x1b[38;5;208m${relative(process.cwd(), source)}\x1b[0m:`, ...args);

  if(debug >= 1) log('Processing...', compact(true), { recursive, depth });
  if(printFiles) process.stdout.write(`${source}\n`);

  let start = Date.now();
  const dir = dirname(source);

  const bytebuf = BufferFile(source),
    type = extname(source).substring(1);

  if(!['js', 'mjs', 'cjs', 'json'].includes(type)) throw new Error(`Error lexing: ${source}`);

  const text = toString(bytebuf),
    toByte = ByteOffsets(text, bytebuf.byteLength);
  const { imports, exports, error: lexError } = parse(text);

  if(lexError) console.error(`${source}:${lexError.line}:${lexError.column}: ${lexError.code}`);

  /* import and export-from statements, the ones bundling replaces */
  const statements = [],
    byIndex = new Map();

  imports.forEach((r, i) => {
    if(r.kind != 'import-statement') return;

    byIndex.set(i, Statement(r, text, toByte, source, depth));
    statements.push(byIndex.get(i));
  });

  /* what -G assigns for export { a as b } from: b = a */
  for(const e of exports) if(e.kind == 'reexport' && e.imported) byIndex.get(e.importIndex).names.push([e.imported, e.name]);

  /* export { a, b as c }: one statement per list, for -G and -E */
  const lists = new Map();

  for(const e of exports) {
    if(e.kind != 'list') continue;

    if(!lists.has(e.range[0])) lists.set(e.range[0], Statement({ ...e, path: null }, text, toByte, source, depth));

    lists.get(e.range[0]).names.push([e.local, e.name]);
  }

  const map = FileMap.for(source);
  const result = (modules[source] = { imports: statements, exports, map });

  /* where an import of spec goes, as qjsm resolves it (import.meta.resolve):
   *
   *   { file }  a file to follow and bundle, relative to the cwd
   *   {}        a builtin, or a module qjsm finds on its search path: stays an import
   *   undefined nothing resolves it
   *
   * a path gets .js and a directory its package.json entry, as bundlers do,
   * a bare name is a file only from node_modules, -p applies _moduleAliases first */
  const Locate = spec => {
    if(readPackage) spec = ResolveAlias(spec);

    let j = spec;

    if(!/^\.{0,2}\//.test(spec)) {
      let url;

      try {
        url = import.meta.resolve(spec, resolve(source));
      } catch(e) {
        return IsBuiltin(spec) ? {} : undefined;
      }

      if(!url.startsWith('file://') || !url.includes('/node_modules/')) return {};

      j = decodeURIComponent(url.slice(7));
    } else if(!isAbsolute(j)) {
      j = normalize(join(dir, j));
    }

    if(!exists(j) && extname(j) === '' && isFile(j + '.js')) j += '.js';
    if(isDirectory(j)) j = PackageDirectory(j);
    if(!j || !isFile(j)) return undefined;

    /* one spelling per file (relative to the cwd): FileMaps are keyed by the path string, so
       an absolute path (e.g. from --module-map) would get a second map for the same file */
    return { file: isAbsolute(j) ? relative(process.cwd(), j) : j };
  };

  const used = identifiersUsed ? identifiersUsed(source) : null;
  const comments = [];

  /* -u: the identifiers outside import statements, -C: the comments */
  if(used || removeComments) {
    const lexer = new ECMAScriptLexer(bytebuf, source);
    const ranges = statements.map(st => st.range);

    for(let token; (token = lexer.nextToken());) {
      if(/comment/i.test(token.type)) comments.push(token);
      else if(used && token.type == 'identifier' && !ranges.some(r => InRange(r, token.byteRange[0]))) used.add(token.lexeme);
    }
  }

  let end = Date.now();

  if(showTiming) log('Lexing ' + source.replace(/^\.\//, '') + ' took ${end - start}ms');
  start = Date.now();

  importsFor[source] = statements.filter(st => !st.reexport);

  if(debug >= 1) log(`importsFor`, compact(true, { maxStringLength: +(process.env.COLUMNS ?? 45) - 8 }), importsFor[source]);

  const sheBang = /^#![^\n]*/.exec(text);

  if(sheBang) {
    map.replaceRange([0, toByte(sheBang[0].length)], null);
    globalSheBang = { lexeme: sheBang[0] };
  }

  /* -m -u writes the merged imports in main(), with the unused names left out */
  if(used) {
    if(debug >= 1) {
      const imported = new Set(statements.flatMap(st => st.bindings.map(b => b.local)));

      log(`imported [ ${source} ]`, console.config({ compact: 1 }), [...imported]);
      log(`used     [ ${source} ]`, console.config({ compact: 1 }), [...intersection(used, imported)]);
      log(`unused   [ ${source} ]`, console.config({ compact: 1 }), [...difference(imported, used)]);
    }
  } else {
    for(const st of [...statements, ...lists.values()].sort((a, b) => a.range[0] - b.range[0])) {
      const { file, range, code, loc } = st;

      /* a local `export { a, b as c }` has no file to resolve: it only feeds -G, and -E drops it */
      if(st.kind == 'list') {
        footer.push(st);
        if(removeExports) map.replaceRange(range, null);
        continue;
      }

      const where = Locate(file);

      if(!where) throw new ResolveError(st, source);

      /* builtin modules ('os', 'std', ...) stay imports: they are collected into the header
         main() prints, so the statement itself is dropped from the body unless the header is */
      if(!where.file) {
        st.external = true;
        if(!st.reexport && !removeImports) map.replaceRange(range, null);
        continue;
      }

      const p = where.file;

      (st.reexport ? footer : header).push(st);

      if(debug > 2) log('impexp', compact(1), { code, file, range: new NumericRange(...range), replacement: p, loc });
      else if(debug > 1) log('impexp', compact(true), { file, range: new NumericRange(...range), loc });

      map.replaceRange(range, p);
    }
  }

  if(removeComments && comments.length) {
    let i = -1;
    debugLog(`Removing ${comments.length} comments from '${source}'`);
    for(let { byteRange } of comments) {
      let sl = bytebuf.slice(...byteRange);
      if(debug > 1)
        debugLog(`comment[${++i}]`, compact(2), {
          byteRange,
          str: toString(sl),
        });

      map.replaceRange(byteRange, null);
    }
  }

  end = Date.now();

  processed.add(source);

  /* every import of the file is listed, builtin or not, whether or not it is followed:
     static, dynamic and require, as long as the specifier is a literal */
  if(printImports) {
    for(const imp of imports) {
      if(typeof imp.path != 'string') continue;

      const file = RemapModule(imp.path);
      let name = file;

      const where = Locate(file);

      if(where?.file) name = where.file;

      std_puts(source + ':' + name + ' ' + imp.bindings.map(b => b.local).join(' ') + `\n`);
    }
  }

  if(recursive > 0) {
    for(let imp of statements) {
      let { file } = imp;

      const where = Locate(file);

      if(!where) throw new ResolveError(imp, source);

      if(!where.file) {
        log(`Builtin module '${file}'`);
        continue;
      }

      file = where.file;

      if(readPackage) {
        let alias = ResolveAlias(file);
        if(alias != file) {
          log(`\x1b[1;31mAliasing '${file}' to '${alias}'\x1b[0m`);
          file = alias;
        }
      }

      if(!/\.|\//.test(file)) {
        log(`Builtin module '${file}'`);
        continue;
      }

      if(processed.has(file) || file == source) continue;

      if(debug >= 1) log(`Import(recursive)`, compact(true), { recursive, file });

      if(debug >= 1) log(`Processed`, compact(true), { file });

      processed.add(file);

      AddDep(source, file);

      if(debug >= 1) log(`Recursing`, compact(true), { source, file });

      if(/\.(so|dll)$/i.test(file)) {
        if(printFiles) std_puts(`${resolve(file)}\n`);
      } else {
        try {
          ProcessFile(file, typeof recursive == 'number' ? recursive - 1 : recursive, depth + 1);
        } catch(e) {
          if(e instanceof ResolveError) throw e;
          console.error(`ERROR processing file '${file}': ${e.message}`);
        }
      }
    }
  }

  gc();

  if(showDeps) {
    let deps = [...DependencyTree(source, ' ', false, 0, '    ')];
    log(`Dependencies of '${source}':\n${SpreadAndJoin(deps)}`);
  }

  return result;
}
