#!/usr/bin/env qjsm
/* extract-structs.js: print the struct and typedef declarations of C
 * sources and, with -c, their QuickJS binding tables as JSON.
 *
 * run as extract-bindings.js it prints the binding tables only. */
import * as os from 'os';
import { define, getOpt } from 'util';
import { Console } from 'console';
import CLexer from 'lexer/c.js';
import * as std from 'std';

let jsCFuncs, noStructs;

const MaybeNumber = t => (Array.isArray(t) ? t.map(MaybeNumber) : isNaN(+t) ? t : +t);

/* whitespace, comments and preprocessor lines */
const IsCode = tok => !/^(whitespace|pp_)|Comment$/.test(tok.type);

const Lexemes = toklist => toklist.map(tok => tok.lexeme).join('');

/* +1 for an opening bracket, -1 for a closing one */
const Nesting = tok => ('([{'.includes(tok.lexeme) ? 1 : ')]}'.includes(tok.lexeme) ? -1 : 0);

/* the tokens inside the bracket at toklist[open], split at its own commas */
function CommaList(toklist, open) {
  const list = [[]];
  let depth = 0;

  for(let i = open; i < toklist.length; i++) {
    const tok = toklist[i],
      n = Nesting(tok);

    if(depth == 1 && tok.lexeme == ',') list.push([]);
    else if(depth > 1 || (depth == 1 && n >= 0)) list.at(-1).push(tok);
    else if(depth == 1) break;

    depth += n;
  }

  return list.filter(item => item.length);
}

/* the struct or typedef declaration at tokens[start] as written, null if
 * what starts there is a function or a variable */
function Declaration(tokens, start) {
  const isTypedef = tokens[start].lexeme == 'typedef';
  let depth = 0;

  for(let i = start; i < tokens.length; i++) {
    const { lexeme } = tokens[i];

    if(!isTypedef && depth == 0 && (lexeme == '(' || lexeme == '=')) return null;
    if(depth == 0 && lexeme == ';') return Lexemes(tokens.slice(start, i + 1));

    depth += Nesting(tokens[i]);
  }

  return null;
}

/* code[i] is JSCFunctionListEntry: [[name, location], entries] of the table
 * defined there, null if there is none */
function FunctionList(code, i) {
  const name = code[i + 1];
  let open = i + 2;

  while(open < code.length && !['{', ';', ')'].includes(code[open].lexeme)) open++;

  if(name?.type != 'identifier' || code[open]?.lexeme != '{') return null;

  const entries = CommaList(code, open).map(entry => [entry[0].lexeme, ...CommaList(entry, 1).map(Lexemes)]);

  return [[name.lexeme, code[i].loc + ''], entries];
}

/* records in objects what a statement attaches or creates */
function Statement(statement, objects) {
  const calls = ['JS_SetPropertyFunctionList', 'JS_NewClass', 'JS_SetClassProto'];
  const start = statement.findIndex(tok => calls.includes(tok.lexeme)),
    created = start == -1 && statement[1]?.lexeme == '=' && /_(proto|ctor)$/.test(statement[0].lexeme);

  if(start == -1 && !created) return;

  const call = statement.slice(created ? 2 : start),
    args = CommaList(call, 1).map(Lexemes),
    { loc } = statement[0];

  if(call[1]?.lexeme != '(') return;

  if(args[0] == 'ctx' || args[0] == 'm') args.shift();

  if(created) {
    const [cCall, cName, ...rest] = args;
    const values = cName ? [cCall, cName.replace(/^"|"$/g, ''), ...rest] : rest;

    objects[statement[0].lexeme] = define(MaybeNumber(values), { loc });
  } else if(call[0].lexeme == 'JS_SetPropertyFunctionList') {
    objects[args[1]] = define([args[0]], { loc });
  } else if(call[0].lexeme == 'JS_SetClassProto') {
    objects[args[1]] = define([args[0]], { loc });
  } else {
    /* JS_NewClass(runtime, id, class) */
    objects[args[1]] = define([args[2]], { loc });
  }
}

/* appends the binding tables of tokens to lists, returns the objects map */
function Bindings(tokens, lists) {
  const code = tokens.filter(IsCode),
    objects = {};
  let statement = [];

  for(let i = 0; i < code.length; i++) {
    const { lexeme } = code[i];

    if(lexeme == 'JSCFunctionListEntry') {
      const list = FunctionList(code, i);

      if(list) lists.push(list);
    }

    if(lexeme == ';') Statement(statement, objects);

    if(lexeme == ';' || lexeme == '{' || lexeme == '}') statement = [];
    else statement.push(code[i]);
  }

  return objects;
}

const HELP = `Usage: extract-structs.js [OPTIONS] FILE.c...
       extract-bindings.js [OPTIONS] FILE.c...    same with -S

Prints from C sources the struct and typedef declarations, and with -c the
QuickJS binding tables as JSON. A FILE of -, or no FILE when standard input is
not a terminal, reads standard input.

Options:
  -o, --output FILE   write declarations and JSON to FILE instead of stdout,
                      the cFuncListObjects dump stays on stdout
  -c, --cfunc         look for binding tables too
  -S, --no-structs    leave out struct and typedef declarations
  -x, --debug         accepted without effect
  -h, --help          show this help

Output:
  declarations        each struct or typedef starting in the first column, as
                      written, separated by blank lines
  cFuncLists          with -c: JSON array, per JSCFunctionListEntry table its
                      name and location, then its entries (macro and arguments)
  cFuncListObjects    with -c: per table, class id or prototype what it is
                      attached to (JS_SetPropertyFunctionList, JS_NewClass,
                      JS_SetClassProto), and the arguments that create each
                      *_proto and *_ctor
`;

function main(...args) {
  globalThis.console = new Console({
    inspectOptions: {
      colors: true,
      maxStringLength: 100,
      maxArrayLength: Infinity,
      compact: false,
    },
  });

  let outputName,
    debug,
    output = std.out;
  let params = getOpt(
    {
      help: [false, null, 'h'],
      output: [true, file => (output = std.open((outputName = file), 'w+')), 'o'],
      debug: [false, () => (debug = (debug | 0) + 1), 'x'],
      'no-structs': [false, () => (noStructs = true), 'S'],
      cfunc: [false, () => (jsCFuncs = true), 'c'],
      '@': 'files',
    },
    args,
  );

  if(params.help) {
    std.puts(HELP);
    return;
  }

  const cFuncLists = [];
  let files = params['@'];

  if(/bindings/.test(scriptArgs[0])) noStructs = jsCFuncs = true;

  /* standard input: the file `-`, or no file at all when it is not a terminal */
  if(!files.length && !os.isatty(0)) files = ['-'];

  for(let file of files) {
    const str = file == '-' ? std.in.readAsString() : std.loadFile(file, 'utf-8');

    if(str === null) throw new Error(`cannot read '${file}'`);

    const tokens = [...new CLexer(str, file == '-' ? '<stdin>' : file)];

    if(!noStructs)
      for(let i = 0; i < tokens.length; i++) {
        const { lexeme, loc } = tokens[i];

        if((lexeme == 'struct' || lexeme == 'typedef') && loc.column == 1) {
          const text = Declaration(tokens, i);

          if(text) output.puts(text + '\n\n');
        }
      }

    if(jsCFuncs) console.log('cFuncListObjects', console.config({ depth: 10, compact: 1 }), Bindings(tokens, cFuncLists));

    output.flush();
  }

  if(jsCFuncs) output.puts(JSON.stringify(cFuncLists, null, 2) + '\n');

  if(outputName) console.log(output.tell() + ` bytes written to '${outputName}'`);
  output.close();
}

try {
  main(...scriptArgs.slice(1));
} catch(error) {
  console.log(`FAIL: ${error.message}\n${error.stack}`);
  std.exit(1);
}
