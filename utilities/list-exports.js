#!/usr/bin/env qjsm
/* list-exports.js: list what JS modules export, one name per line or as an
 * import statement for each file.
 *
 * modules are read, not run. */
import { readFileSync } from 'fs';
import { isatty } from 'os';
import { extname, basename, resolve, exists, isDirectory, dirname, relative, isAbsolute, join } from 'path';
import { camelize, getOpt, startInteractive } from 'util';
import { Console } from 'console';
import ECMAScriptLexer from 'lexer/ecmascript.js';
import { parse } from 'module-lexer';
import { out, puts, exit, open, in as std_in } from 'std';

const sources = {};

let log,
  caseSensitive,
  exp,
  relativeTo,
  printFiles,
  filter = null;

function compareFn() {
  const compare = (a, b) => ('' + a).localeCompare('' + b);

  return caseSensitive ? compare : (a, b) => compare(('' + a).toLowerCase(), ('' + b).toLowerCase());
}

/* the text of a file, or of standard input under the name it was given */
const ReadSource = file => sources[file] ?? readFileSync(file, 'utf-8');

function Identifiers(file) {
  const lex = new ECMAScriptLexer(ReadSource(file), file),
    ids = new Set();
  let tok;

  while((tok = lex.nextToken())) if(tok.type == 'identifier') ids.add(tok.lexeme);

  return ids;
}

/* the export names of a module qjsm can load, undefined when it cannot */
function ModuleExports(name) {
  try {
    return Object.keys(requireModule(name));
  } catch(error) {
    log('ERROR', error.message);
  }
}

/* what `export * from specifier` in the file parent adds, never default */
function StarExports(specifier, parent, seen) {
  let names;

  if(/^\.{0,2}\//.test(specifier)) {
    const file = isAbsolute(specifier) ? specifier : join(dirname(parent), specifier);

    names = seen.has(file) ? [] : ExportedNames(file, seen);
  } else {
    names = ModuleExports(specifier) ?? [];
  }

  return names.filter(name => name != 'default');
}

/* the names a file exports, in source order, those of export * included */
function ExportedNames(file, seen = new Set()) {
  seen.add(file);

  const { exports, error } = parse(ReadSource(file));
  const names = new Set();

  if(error) log(`lexing error ${error.code} at line ${error.line}`);

  for(const { kind, name, path } of exports) {
    if(kind == 'commonjs') continue;

    for(const n of name == '*' ? StarExports(path, file, seen) : [name]) names.add(n);
  }

  return [...names];
}

function SortAndFilter(list, { sort, exclude, include, uppercase }) {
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

/* the statement, or with -R the names, for what source exports */
function Print(exported, source, base, output, raw) {
  if(filter) exported = exported.filter(name => filter(name == 'default' ? base : name));
  if(!exported.length) return;

  const names = exported.map(t => (t == 'default' ? t + ' as ' + base : t));
  const keyword = exp ? 'export' : 'import';

  if(raw) output.puts(names.join('\n') + '\n');
  else if(names.length == 1 && exported[0] == 'default') output.puts(`${keyword} ${base} from '${source}'\n`);
  else output.puts(`${keyword} { ${names.join(', ')} } from '${source}'\n`);
}

function ListExports(file, output, params) {
  if(printFiles) {
    out.puts(`${file}\n`);
    out.flush();
  }

  const start = Date.now(),
    base = camelize(basename(file, extname(file)).replace(/[^0-9A-Za-z_]/g, '_'));
  const names = SortAndFilter(ExportedNames(file), params);

  if(names.includes('default') && names.includes(base)) {
    names.splice(names.indexOf(base), 1);
    log(`\x1b[1;31mremoving '${base}'\x1b[0m`);
  }

  let source = file;

  if(relativeTo) {
    const dir = exists(relativeTo) && !isDirectory(relativeTo) ? dirname(relativeTo) : relativeTo;

    source = relative(dir, resolve(file));
  }

  if(!isAbsolute(source) && !/^(\.|\.\.)\//.test(source)) source = './' + source;

  Print(names, source, base, output, params.raw);

  log(`took ${Date.now() - start}ms`);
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
  -x, --debug              print the parsed options
  -v, --verbose            accepted without effect
  -y, --interactive        start a REPL after each FILE
  -h, --help               show this help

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
      debug: [false, null, 'x'],
      verbose: [false, null, 'v'],
      sort: [false, null, 's'],
      include: [true, (v, old) => (old ? old + '|' : '') + v, 'I'],
      exclude: [true, (v, old) => (old ? old + '|' : '') + v, 'X'],
      'case-sensitive': [false, () => (caseSensitive = true), 'c'],
      raw: [false, null, 'R'],
      quiet: [false, null, 'q'],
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

  if(params.debug) console.log('params', params);
  if(outputFile) output = open(outputFile, 'w+');

  const RelativePath = file => join(dirname(process.argv[1]), '..', file);

  /* standard input: the file `-`, or no file at all when it is not a terminal; it is read as a script */
  if(!files.length && !isatty(0)) files.push('-');

  files = files.map(file => {
    if(file != '-') return file;

    const stdin = '<stdin>.js';

    sources[stdin] = sources['./' + stdin] = std_in.readAsString();
    return stdin;
  });

  if(!files.length) files.push(RelativePath('./lib/util.js'));

  if(params['for']) {
    const identifiers = Identifiers(params['for']);

    filter = name => identifiers.has(name);
  }

  for(const file of files) {
    log = params.quiet ? () => {} : (...args) => console.log(`${file}:`, console.config({ compact: 10 }), ...args);

    try {
      ProcessFile(file);
    } catch(error) {
      console.log('ERROR:', error.message + '\n' + error.stack);
    }

    if(params.interactive) startInteractive();
  }

  function ProcessFile(file) {
    /* not a source file: the name of a module */
    if(!/\.(js|es|mjs)$/.test(file)) {
      const keys = ModuleExports(file);

      if(keys) {
        const names = SortAndFilter(
          keys.filter(n => n != '__esModule'),
          params,
        );

        Print(names, file, camelize(file.replace(/[^0-9A-Za-z_]/g, '_')), output, params.raw);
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
