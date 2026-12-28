#!/usr/bin/env qjsm
/* xml-shell.js: load an XML or HTML file or URL and explore its DOM in an
 * interactive shell.
 *
 * -e prints the value of an expression and -s the text of a node, then
 * exit without the shell. */
import * as std from 'std';
import { readFileSync, writeFileSync } from 'fs';
import { basename } from 'path';
import { getOptHelp } from 'util';
import Console from 'console';
import inspect from 'inspect';
import { Attr, Comment, CSSStyleDeclaration, Document, Element, Entities, Factory, GetType, Interface, NamedNodeMap, Node, NodeList, nodeTypes, Parser, Prototypes, Serializer, Text, TokenList } from 'dom';
import { REPL } from 'repl';
import { read , write } from 'xml';

let repl;

const inspectOptions = {
  colors: true,
  depth: 10,
  stringBreakNewline: false,
  maxArrayLength: 10000,
  compact: false,
  maxStringLength: Infinity,
  customInspect: true /*,
  hideKeys: [Symbol.iterator, Symbol.for('quickjs.inspect.custom'), Symbol.inspect]*/,
};

async function main(...args) {
  globalThis.console = new Console(process.stdout, { inspectOptions });

  let params = getOptHelp(
    {
      eval: ['EXPR', null, 'e', 'print the value of EXPR and exit'],
      selector: ['SELECTOR', null, 's', 'print the text of the node SELECTOR matches and exit'],
      '@': '*file|url',
    },
    args,
  );

  Object.assign(globalThis, {
    xml: {
      parse,
      load,
      save,
      serialize,
      read: read,
      write: write,
    },
    json: {
      read(...args) {
        return JSON.parse(...args);
      },
      write(...args) {
        return JSON.stringify(...args);
      },
      load,
      save,
    },
    ['@']: params['@'],
  });

  const dom = (globalThis.dom = {
    Attr,
    CSSStyleDeclaration,
    Comment,
    Document,
    Element,
    Entities,
    Factory,
    GetType,
    Interface,
    NamedNodeMap,
    Node,
    NodeList,
    Parser,
    Prototypes,
    Serializer,
    Text,
    TokenList,
    nodeTypes,
  });

  Object.assign(globalThis, {
    ...globalThis.xml,
    ...globalThis.dom,
    dom,
    Q(...args) {
      return document.querySelector(...args);
    },
    QA(...args) {
      let result = document.querySelectorAll(...args);
      try {
        if(result) result = [...result];
      } catch(e) {}
      return result;
    },
  });

  globalThis.parser ??= new Parser();
  globalThis.documents ??= [];

  /* -e and -s run once per document and leave, a failing one is skipped */
  const batch = params.eval !== undefined || params.selector !== undefined;
  let failed = false;

  /* several documents: every line says which one it is from, a terminal
     gets the results in one column */
  const label = arg => (isURL(arg) ? `${arg} ` : `${arg}: `);
  const width = process.stdout.isTTY ? Math.max(0, ...params['@'].map(arg => label(arg).length)) : 0;

  for(let arg of params['@']) {
    try {
      globalThis.document = isURL(arg) ? parser.parseFromString(await download(arg), arg) : parser.parseFromFile(arg);
      documents.push(document);

      if(batch) await query(params, params['@'].length > 1 ? label(arg).padEnd(width) : '');
    } catch(error) {
      if(!batch) throw error;

      process.stderr.write(`FAIL: ${arg}: ${error.message}\n`);
      failed = true;
    }
  }

  if(batch) {
    if(!params['@'].length) await query(params);
    std.exit(failed ? 1 : 0);
  }

  repl = globalThis.repl = new REPL('\x1b[38;2;80;200;255m' + basename(process.argv[1], '.js').replace(/test_/, '') + ' \x1b[0m', false);
  repl.historyLoad(null);
  repl.loadSaveOptions();

  repl.run();
}

main(...scriptArgs.slice(1)).catch(error => {
  console.log(`FAIL: ${error.message}\n${error.stack}`);
  std.exit(1);
});

/* prints what -e and -s ask of the current document */
async function query({ eval: expr, selector }, prefix = '') {
  if(expr !== undefined) print(await (0, eval)(expr), prefix);

  if(selector !== undefined) {
    const node = document.querySelector(selector);

    if(!node) throw new Error(`no node matches '${selector}'`);

    print(node.innerText, prefix);
  }
}

/* console.log with prefix before each line, outer blank lines dropped */
function print(value, prefix) {
  if(!prefix) return console.log(value);

  const text = typeof value == 'string' ? value : inspect(value, inspectOptions);

  console.log(text.replace(/^\n+|\n+$/g, '').replace(/^/gm, () => prefix));
}

function isURL(arg) {
  return /^https?:\/\//i.test(arg);
}

/* resolves to the body text of url, rejects on an HTTP error status */
async function download(url) {
  const response = await fetch(url);

  if(!response.ok) throw new Error(`${url}: HTTP ${response.status} ${response.statusText}`);

  return response.text();
}

function load(filename, ...args) {
  let data;

  try {
    data = fs.readFileSync(filename, 'utf-8');
  } catch(e) {}

  if(data) return read(data, filename, ...args);
}

function parse(filename, ...args) {
  let doc,
    parser = (globalThis.parser ??= new Parser());

  try {
    doc = parser.parseFromFile(filename, 'utf-8');
  } catch(e) {}
  return (globalThis.document = doc);
}

function serialize(...args) {
  let [filename, doc, wfn = (filename, data) => fs.writeFileSync(filename, data)] = args.length == 1 ? [null, ...args] : args;
  let data,
    s = (globalThis.serializer ??= new Serializer());

  try {
    data = s.serializeToString(doc);
  } catch(e) {}
  if(data && filename) return wfn(filename, data.trimEnd() + '\n');
  return data;
}

function save(filename, obj, wfn = (filename, data) => fs.writeFileSync(filename, data)) {
  let data, err;

  try {
    data = write(Node.raw(obj) ?? obj);
  } catch(e) {
    err = e;
  }
  if(data && !err) return wfn(filename, data.trimEnd() + '\n');
  if(err) throw err;
}
