#!/usr/bin/env qjsm
import * as std from 'std';
import { readFileSync, writeFileSync } from 'fs';
import { basename } from 'path';
import { getOptHelp } from 'util';
import Console from 'console';
import { Attr, Comment, CSSStyleDeclaration, Document, Element, Entities, Factory, GetType, Interface, NamedNodeMap, Node, NodeList, nodeTypes, Parser, Prototypes, Serializer, Text, TokenList } from 'dom';
import { REPL } from 'repl';
import { read , write } from 'xml';

let repl;

async function main(...args) {
  globalThis.console = new Console(process.stdout, {
    inspectOptions: {
      colors: true,
      depth: 10,
      stringBreakNewline: false,
      maxArrayLength: 10000,
      compact: false,
      maxStringLength: Infinity,
      customInspect: true /*,
      hideKeys: [Symbol.iterator, Symbol.for('quickjs.inspect.custom'), Symbol.inspect]*/,
    },
  });

  let params = getOptHelp(
    {
      output: [true, null, 'o', 'ignored'],
      interactive: [true, null, 'i', 'ignored'],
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

  for(let arg of params['@']) {
    globalThis.document = isURL(arg) ? parser.parseFromString(await download(arg), arg) : parser.parseFromFile(arg);
    documents.push(document);
  }

  /* -e EXPR: print the value of EXPR and leave, no prompt */
  if(params.eval !== undefined) {
    console.log(await (0, eval)(params.eval));
    std.exit(0);
  }

  /* -s SELECTOR: print the text of the first matching node and leave */
  if(params.selector !== undefined) {
    const node = document.querySelector(params.selector);

    if(!node) throw new Error(`no node matches '${params.selector}'`);

    console.log(node.innerText);
    std.exit(0);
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
