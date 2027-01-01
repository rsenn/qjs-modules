#!/usr/bin/env bun
/**
 * wrap-arrow.js: turn an arrow function in main's body into a function
 * declaration, so utilities/move-function.js can lift it into lib/.
 *
 *   wrap-arrow.js repl.js NAME[=IMPL] ...
 *
 * Three shapes of statement directly in main's body are understood:
 *
 *   const NAME = async (a) => {...};       ->  async function NAME(a) {...}
 *   NAME = async (a) => {...};             ->  async function IMPL(a) {...}  NAME = IMPL;
 *   NAME(async (a) => {...});  (a setter)  ->  async function IMPL(a) {...}  NAME(IMPL);
 *
 * An expression-bodied arrow gets `return` and braces. IMPL defaults to
 * NAME + "Impl" (the setter shape: the name without its `set`, lowercased first).
 */
import fs from 'fs';
import { parse } from './lib/parse.js';

const [file, ...specs] = process.argv.slice(2);
let src = fs.readFileSync(file, 'utf8');

for(const spec of specs) {
  const [name, implArg] = spec.split('=');
  const ast = parse(src, { module: true, next: true, ranges: true, loc: true });
  const main = ast.body.find(n => n.type === 'FunctionDeclaration' && n.id.name === 'main');
  let hit = null;
  for(const st of main.body.body) {
    if(st.type === 'VariableDeclaration' && st.declarations.length === 1 && st.declarations[0].id.name === name && st.declarations[0].init?.type === 'ArrowFunctionExpression')
      hit = { st, arrow: st.declarations[0].init, shape: 'const' };
    else if(st.type === 'ExpressionStatement') {
      const e = st.expression;
      if(e.type === 'AssignmentExpression' && e.left.name === name && e.right.type === 'ArrowFunctionExpression') hit = { st, arrow: e.right, shape: 'assign' };
      else if(e.type === 'CallExpression' && e.callee.name === name && e.arguments.length === 1 && e.arguments[0].type === 'ArrowFunctionExpression') hit = { st, arrow: e.arguments[0], shape: 'call' };
    }
    if(hit) break;
  }
  if(!hit) { console.error(`wrap-arrow: ${name}: no arrow statement in main`); process.exit(1); }
  const { st, arrow, shape } = hit;
  const impl = implArg ?? (shape === 'const' ? name : shape === 'call' ? name.replace(/^set/, '').replace(/^./, c => c.toLowerCase()) : `${name}Impl`);
  const params = src.slice(arrow.params.length ? arrow.params[0].start : arrow.start, arrow.params.length ? arrow.params.at(-1).end : arrow.start);
  /* the parameter list as written (keeps defaults and patterns): from the arrow start to the `=>` */
  const head = src.slice(arrow.start, arrow.body.start);
  const arrowAt = head.lastIndexOf('=>');
  let plist = head.slice(0, arrowAt).trim().replace(/^async\s+/, '');
  if(!plist.startsWith('(')) plist = `(${plist})`;
  let body = src.slice(arrow.body.start, arrow.body.end);
  if(arrow.body.type !== 'BlockStatement') body = `{\n    return ${body};\n  }`;
  const indent = ' '.repeat(st.loc.start.column);
  const decl = `${indent}${arrow.async ? 'async ' : ''}function ${impl}${plist} ${body}\n`;
  let text;
  if(shape === 'const') text = decl.trimEnd();
  else if(shape === 'assign') text = `${decl}${indent}${name} = ${impl};`;
  else text = `${decl}${indent}${name}(${impl});`;
  src = src.slice(0, st.start) + text.slice(indent.length) + src.slice(st.end);
  console.log(`wrapped ${name} as ${impl}`);
}
fs.writeFileSync(file, src);
