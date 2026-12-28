#!/usr/bin/env qjsm
/* list-exports.js: list what JS modules export, one name per line or as an
 * import statement for each file.
 *
 * modules are read, not run. */
import { readFileSync } from 'fs';
import { isatty } from 'os';
import { extname, basename, resolve, exists, isDirectory, dirname, relative, isAbsolute, normalize, join } from 'path';
import { camelize, curry, define, getOpt, split, startInteractive, toString, unique } from 'util';
import { Console } from 'console';
import extendArray from 'extendArray';
import { Lexer, Token } from 'lexer';
import ECMAScriptLexer from 'lexer/ecmascript.js';
import { out, err, puts, exit, open, in as std_in } from 'std';
import { toArrayBuffer } from 'misc';

const buffers = {},
  modules = {};

let T,
  log,
  code = 'c',
  debug,
  verbose,
  caseSensitive,
  quiet,
  exp,
  relativeTo,
  printFiles,
  filter = null,
  match = new Set(),
  identifiers;

extendArray(Array.prototype);

const AddUnique = (arr, item) => (arr.indexOf(item) == -1 ? arr.push(item) : null);
const IntToDWord = ival => (isNaN(ival) === false && ival < 0 ? ival + 4294967296 : ival);
const IntToBinary = i => (i == -1 || typeof i != 'number' ? i : '0b' + IntToDWord(i).toString(2));
const bufferRef = new WeakMap();

function compareFn() {
  let compare = (a, b) => ('' + a).localeCompare('' + b);

  if(!caseSensitive) {
    let fn = compare;
    compare = (...args) => fn(...args.map(s => ('' + s).toLowerCase()));
  }

  return compare;
}

function BufferFile(file) {
  if(buffers[file]) return buffers[file];

  const b = (buffers[file] = readFileSync(file, { flag: 'r' }));

  if(typeof b == 'object' && b !== null) bufferRef.set(b, file);
  return b;
}

const What = {
  IMPORT: 0,
  EXPORT: 1,
};

const ImportTypes = {
  IMPORT: 0,
  IMPORT_DEFAULT: 1,
  IMPORT_NAMESPACE: 2,
};

const TokIs = curry((type, lexeme, tok) => {
  if(!tok) return false;

  if(lexeme != undefined) {
    if(typeof lexeme == 'string' && tok.lexeme != lexeme) return false;
    else if(Array.isArray(lexeme) && lexeme.indexOf(tok.lexeme) == -1) return false;
  }

  if(type != undefined) {
    if(typeof type == 'string' && tok.type != type) return false;
    if(typeof type == 'number' && tok.id != type) return false;
  }

  return true;
});

const IsKeyword = TokIs('keyword');

const IsPunctuator = TokIs('punctuator');
const IsIdentifier = TokIs('identifier');

function ImportType(seq) {
  if(IsKeyword('import', seq[0])) seq.shift();

  if(IsPunctuator('*', seq[0])) {
    if(IsKeyword('as', seq[1])) return ImportTypes.IMPORT_NAMESPACE;
  } else if(IsIdentifier(undefined, seq[0])) {
    if(IsKeyword('from', seq[1])) return ImportTypes.IMPORT_DEFAULT;
  }

  return ImportTypes.IMPORT;
}

function ImportFile(seq) {
  let idx = seq.findIndex(tok => IsKeyword('from', tok));

  while(seq[idx] && seq[idx].type != 'stringLiteral') ++idx;

  return seq[idx].lexeme.replace(/^[\'\"\`](.*)[\'\"\`]$/g, '$1');
}

function ExportName(seq) {
  seq = seq.filter(({ type }) => type != 'whitespace');
  let idx = seq.findIndex(tok => IsIdentifier(undefined, tok) || IsKeyword('default', tok));

  if(seq[idx + 1] && IsKeyword('as', seq[idx + 1])) idx += 2;

  return seq[idx]?.lexeme;
}

function ExportNames(seq) {
  seq = seq.filter(({ type }) => type != 'whitespace');
  const ret = [];

  for(let idx = seq.findIndex(tok => IsPunctuator('{', tok)) + 1; idx < seq.length; idx++) {
    if(IsPunctuator(',', seq[idx])) idx++;
    if(seq[idx + 1] && IsKeyword('as', seq[idx + 1])) idx += 2;
    if(IsPunctuator('}', seq[idx])) break;

    ret.push(seq[idx]?.lexeme);
  }

  return ret;
}

function IsWS(tok) {
  return tok.type == 'whitespace';
}

function NonWS(tokens) {
  return tokens.filter(tok => !IsWS(tok));
}

function HasStar(tokens) {
  if(tokens.some(({ type, lexeme }) => type == 'punctuator' && lexeme == '*')) return '*';
}

function HasFrom(tokens) {
  let idx;

  if((idx = tokens.findIndex(tok => IsKeyword('from', tok))) != -1) return tokens[idx + 1].lexeme.slice(1, -1);
}

function AddExport(tokens) {
  let code = tokens.map(tok => tok.lexeme).join('');

  tokens = NonWS(tokens);
  const multi = IsPunctuator('{', tokens[1]);

  if(!multi) {
    let offset = tokens.findIndex(tok => IsIdentifier(undefined, tok) || IsKeyword('default', tok));

    if(offset != -1) tokens = tokens.slice(0, offset + 1);
  }

  let file = HasFrom(tokens);
  let exported = (multi ? ExportNames(tokens) : ExportName(tokens)) || (HasStar(tokens) ? ModuleExports(file) : undefined);

  let exp = define(
    {
      type: ImportType(tokens),
      tokens,
      exported,
      range: [+tokens[0]?.loc, +tokens.back?.loc],
    },
    { code, loc: tokens[0]?.loc },
    file ? { file } : {},
  );

  return exp;
}

function AddImport(tokens) {
  let range = [+tokens[0]?.loc, +tokens?.back?.loc],
    code = tokens.map(tok => tok.lexeme).join('');
  tokens = tokens.filter(tok => tok.type != 'whitespace');
  let type = ImportType(tokens),
    file = ImportFile(tokens);
  const { loc, seq } = tokens[0];
  let imp = define({ type, file, loc, seq, range }, { tokens, code });
  imp.local = {
    [ImportTypes.IMPORT_NAMESPACE]: () => {
      let idx = tokens.findIndex(tok => IsKeyword('as', tok));
      return tokens[idx + 1].lexeme;
    },
    [ImportTypes.IMPORT_DEFAULT]: () => {
      let idx = tokens.findIndex(tok => IsKeyword('import', tok));
      return tokens[idx + 1].lexeme;
    },
    [ImportTypes.IMPORT]: () => {
      let idx = 0,
        specifier = [],
        specifiers = [];

      if(IsKeyword('import', tokens[idx])) ++idx;
      if(IsPunctuator('{', tokens[idx])) ++idx;

      for(; !IsKeyword('from', tokens[idx]); ++idx) {
        if(IsPunctuator([',', '}'], tokens[idx])) {
          if(specifier.length) specifiers.push(specifier);
          specifier = [];
        } else {
          specifier.push(tokens[idx].lexeme);
        }
      }

      return specifiers;
    },
  }[type]();

  return imp;
}

function* GetTokens(file, pred = ({ type }) => type == 'identifier') {
  console.log('file', file);

  let str = BufferFile(file);
  let tok,
    lex = new ECMAScriptLexer(str, file);

  while((tok = lex.next())) {
    const { token } = lex;

    if(pred(token)) yield token;
  }
}

function* TransformLexeme(gen) {
  for(const token of gen) yield token.lexeme;
}

function SortAndFilter(list, { sort, exclude, include, uppercase, 'case-sensitive': caseSensitive }) {
  if(sort) list.sort(compareFn());

  const flags = caseSensitive ? '' : 'i';

  if(exclude) {
    const re = new RegExp(exclude, flags);
    list = list.filter(n => !re.test(n));
  }

  if(include) {
    const re = new RegExp(include, flags);
    list = list.filter(n => re.test(n));
  }

  if(uppercase) list = list.filter(name => /^[A-Z]/.test(name));

  return list;
}

function ListExports(file, output, params) {
  if(printFiles) {
    out.puts(`${file}\n`);
    out.flush();
  }

  if(debug >= 3) log('ListExports', { file, output, log: log + '' });

  let str = file ? BufferFile(file) : code[1],
    len = str.length,
    type = extname(file).substring(1),
    base = camelize(basename(file, '.' + type).replace(/[^0-9A-Za-z_]/g, '_'));

  let lex = {
    js: new ECMAScriptLexer(str, file),
  };
  lex.es = lex.js;
  lex.mjs = lex.js;

  const lexer = (globalThis.lexer = lex[type]);

  T = lexer.tokens.reduce((acc, name, id) => ({ ...acc, [name]: id }), {});
  if(debug >= 3) log('ListExports', { lexer, T, verbose });

  let e = new SyntaxError();

  lexer.handler = lex => {
    const { loc, mode, pos, start, byteLength, state } = lex;
    log(' '.repeat(loc.column - 1) + '^');
  };
  let tokenList = [],
    declarations = [];
  const colSizes = [12, 8, 4, 20, 32, 10, 0];
  const printTok =
    debug > 3
      ? (tok, prefix) => {
          const range = tok.charRange;
          const cols = [prefix, `tok[${tok.byteLength}]`, tok.id, tok.type, tok.lexeme, tok.lexeme.length, tok.loc];
          err.puts(cols.reduce((acc, col, i) => acc + (col + '').replaceAll('\n', '\\n').padEnd(colSizes[i]), '') + '\n');
        }
      : () => {};

  let tok,
    i = 0,
    mask = IntToBinary(lexer.mask),
    state = lexer.topState();
  lexer.beginCode = () => (code == 'js' ? 0b1000 : 0b0100);
  let tokens = [],
    start = Date.now();
  const balancer = () => {
    let self;
    let stack = [];
    const table = { '}': '{', ']': '[', ')': '(' };
    self = function ParentheseBalancer(tok) {
      switch (tok?.lexeme) {
        case '{':
        case '[':
        case '(': {
          stack.push(tok.lexeme);
          break;
        }

        case '}':
        case ']':
        case ')': {
          if(stack.back != table[tok.lexeme]) throw new Error(`top '${stack.back}' != '${tok.lexeme}' [ ${stack.map(s => `'${s}'`).join(', ')} ]`);

          stack.pop();
          break;
        }
      }
    };
    Object.assign(self, {
      stack,
      reset() {
        stack.clear();
      },
      /* prettier-ignore */ get depth() { return stack.length; },
    });

    return self;
  };
  let balancers = [balancer()],
    imports = [],
    exports = (globalThis.exports = []),
    impexp,
    cond,
    imp = [];

  for(;;) {
    let { stateDepth } = lexer;
    tok = lexer.nextToken();
    let value = tok?.id;
    let done = value === undefined;

    if(debug >= 2) log('ListExports', console.config({ compact: 2 }), { value, done });

    if(done) break;
    let newState = lexer.topState();

    if(newState != state) {
      if(state == 'TEMPLATE' && lexer.stateDepth > stateDepth) balancers.push(balancer());
      if(newState == 'TEMPLATE' && lexer.stateDepth < stateDepth) balancers.pop();
    }

    let n = balancers.back?.depth;

    if(debug >= 2) log('ListExports', console.config({ compact: 2 }), { tok });

    if(tok == null) break;
    if(debug >= 4) log('ListExports', console.config({ compact: 2 }), tok);

    if(n == 0 && tok.lexeme == '}' && lexer.stateDepth > 0) {
      lexer.popState();
    } else {
      balancer(tok);
      if(n > 0 && balancers.back.depth == 0) log('balancer');
      if(['import', 'export'].indexOf(tok.lexeme) >= 0) {
        impexp = What[tok.lexeme.toUpperCase()];
        let prev = tokens[tokens.length - 1];
        cond = true;
        imp = [];
      }

      if(cond == true) {
        imp.push(tok);

        if([';', '\n'].indexOf(tok.lexeme) != -1) {
          cond = false;

          if(imp.some(i => i.lexeme == 'from')) if (impexp == What.IMPORT) imports.push(AddImport(imp));

          if(impexp == What.EXPORT) exports.push(AddExport(imp));
        }
      }

      printTok(tok, newState);
      tokens.push(tok);
    }

    state = newState;
  }

  const exportTokens = tokens.reduce((acc, tok, i) => (tok.lexeme == 'export' ? acc.concat([i]) : acc), []);

  let exportNames = exportTokens
    .map(index => ExportName(tokens.slice(index)))
    .filter(n => n !== undefined)
    .unique();

  for(const exp of exports) {
    const { type, exported, code } = exp;

    if(exported) exportNames.pushUnique(...(Array.isArray(exported) ? exported : [exported]));
  }

  if(debug > 2) log('Export names', exportNames);

  exportNames = SortAndFilter(exportNames, params);

  let idx;
  if((idx = exportNames.indexOf(base)) != -1 && exportNames.indexOf('default') != -1) {
    exportNames.splice(idx, 1);
    log(`\x1b[1;31mremoving '${base}'\x1b[0m`);
  }

  let source = file;

  if(relativeTo) {
    let rel = resolve(relativeTo);
    source = resolve(source);

    if(exists(rel) && !isDirectory(rel)) rel = dirname(rel);

    source = relative(source, rel);
  }

  if(!isAbsolute(source) && !/^(\.|\.\.)\//.test(source)) source = './' + source;

  if(debug >= 3) log('exportNames', exportNames);

  if(exportNames.length) {
    let names = exportNames.map(t => (t == 'default' ? t + ' as ' + base : t));
    const keyword = exp ? 'export' : 'import';

    if(filter) names = names.filter(filter);

    if(identifiers) {
      identifiers.delete(...names);
      match.add(...names);
    }

    if(params.raw) output.puts(names.join('\n') + '\n');
    else if(names.length == 1 && /^default as/.test(names[0])) output.puts(keyword + ` ${base} from '${source}'\n`);
    else if(names.length > 0) output.puts(keyword + ` { ${names.join(', ')} } from '${source}'\n`);
  }

  modules[source] = { imports, exports };

  let fileImports = imports.filter(imp => /\.js$/i.test(imp.source));
  let splitPoints = unique(fileImports.reduce((acc, imp) => [...acc, ...imp.range], []));
  buffers[source] = [...split(BufferFile(source), ...splitPoints)].map(b => b ?? toString(b, 0, b.byteLength));

  let dir = dirname(source);

  fileImports.forEach(imp => {
    let p = normalize(join(dir, imp.file));

    AddUnique(files, p);
  });

  let end = Date.now();

  log(`took ${end - start}ms`);
}

function ModuleExports(file) {
  let m;
  try {
    if((m = moduleList.find(m => new RegExp(file).test(m.name))) || (m = loadModule(file))) {
      let list = getModuleNS(m);
      let keys = Object.keys(list);

      return keys;
    }
  } catch(error) {
    log('ERROR', error.message + '\n' + error.stack);
  }
}

const HELP = `Usage: list-exports.js [OPTIONS] FILE...

Prints for each module the statement that imports all it exports:

  import { alpha, Gamma, default as a, z } from './a.js'

A default export is named after the file, a.js gives "default as a". The names
of export * from are included. A FILE of -, or no FILE when standard input is
not a terminal, reads standard input. Without any FILE on a terminal,
lib/util.js of the installation is listed. FILE ends in .js, .es or .mjs.

Output:
  -e, --export             print export { ... } from, instead of import
  -R, --raw                the names only, one per line
  -s, --sort               sort the names, default is the order in the file
  -o, --output FILE        write to FILE instead of stdout
  -p, --print-files        name each FILE before its result
  -r, --relative-to PATH   write the module path relative to PATH

Which names:
  -I, --include REGEXP     only names that match, repeatable: any of them
  -X, --exclude REGEXP     leave out names that match, repeatable
  -c, --case-sensitive     -I, -X and -s tell upper from lower case
  -u, --uppercase          only names starting with an upper case letter
  -f, --for FILE           only names used as identifiers in FILE

Other:
  -q, --quiet              no diagnostics, without it "FILE: took Nms" and the
                           like go to stderr
  -x, --debug              more diagnostics, repeatable
  -v, --verbose            accepted without effect
  -y, --interactive        start a REPL after each FILE
  -h, --help               show this help

Known limits:
  export const a = 1, b = 2 lists only a. -f fails, -r prints the wrong path,
  and a module name instead of a file (os, path) is not found.

Examples:
  list-exports.js -q lib/util.js
  list-exports.js -q -R -s lib/events.js
  list-exports.js -q -e -I '^read' -I '^write' lib/fs.js
`;

function main(...args) {
  globalThis.console = new Console(process.stderr, {
    inspectOptions: {
      colors: true,
      depth: 8,
      breakLength: 160,
      maxStringLength: Infinity,
      maxArrayLength: Infinity,
      compact: 0,
      stringBreakNewline: false,
      hideKeys: [Symbol.toStringTag],
    },
  });

  let output = out,
    outputFile,
    params;

  params = getOpt(
    {
      help: [
        false,
        () => {
          puts(HELP);
          exit(0);
        },
        'h',
      ],
      debug: [false, () => (debug = (debug | 0) + 1), 'x'],
      verbose: [false, () => (verbose = (verbose | 0) + 1), 'v'],
      sort: [false, null, 's'],
      include: [true, (v, old) => (old ? old + '|' : '') + v, 'I'],
      exclude: [true, (v, old) => (old ? old + '|' : '') + v, 'X'],
      'case-sensitive': [false, () => (caseSensitive = true), 'c'],
      raw: [false, null, 'R'],
      quiet: [false, () => (quiet = true), 'q'],
      export: [false, () => (exp = true), 'e'],
      for: [true, null, 'f'],
      'print-files': [false, () => (printFiles = true), 'p'],
      output: [true, filename => (outputFile = filename), 'o'],
      'relative-to': [true, arg => (relativeTo = resolve(arg)), 'r'],
      uppercase: [false, null, 'u'],
      interactive: [false, null, 'y'],
      '@': 'files',
    },
    args,
  );
  let files = params['@'];

  if(debug > 2) console.log('params', params);
  if(outputFile) output = open(outputFile, 'w+');

  const RelativePath = file => join(dirname(process.argv[1]), '..', file);

  /* standard input: the file `-`, or no file at all when it is not a terminal; it is read as a script */
  if(!files.length && !isatty(0)) files.push('-');

  files = files.map(file => {
    if(file != '-') return file;

    const stdin = '<stdin>.js';

    buffers[stdin] = buffers['./' + stdin] = toArrayBuffer(std_in.readAsString());
    return stdin;
  });

  if(!files.length) files.push(RelativePath('./lib/util.js'));

  if(params['for']) {
    identifiers = new Set(TransformLexeme(GetTokens(params['for'])));

    filter = (() => {
      const re = new RegExp('^(' + [...identifiers].join('|') + ')$');

      return name => re.test(name);
    })();
  }

  for(const file of files) {
    log = quiet ? () => {} : (...args) => console.log(`${file}:`, console.config({ compact: 10 }), ...args);

    try {
      ProcessFile(file);
    } catch(error) {
      console.log('ERROR:', error.message + '\n' + error.stack);
    }

    if(params.interactive) startInteractive();
  }

  function ProcessFile(file) {
    if(!/\.(js|es|mjs)$/.test(file)) {
      let keys;
      if((keys = ModuleExports(file))) {
        keys = SortAndFilter(keys, params);

        if(params.raw) output.puts(keys.join('\n') + '\n');
        else if(keys.length > 0) output.puts(`import { ${keys.join(', ')} } from '${file}'\n`);
        return;
      }
    }

    ListExports(file, output, params);
  }
}

try {
  main(...scriptArgs.slice(1));
} catch(error) {
  console.log(`FAIL: ${error.message}\n${error.stack}`);
  exit(1);
}
