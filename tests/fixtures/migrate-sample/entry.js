#!/usr/bin/env qjsm
/* sample entry point for the migration self-test: state at the top, one big main() */
import { exit } from 'std';
import { runtime } from './lib/session/runtime.js';

let counter = 0;
const names = [];
const log = msg => names.push(msg);
const bump = n => {
  counter += n;
  return counter;
};
function describe(x) {
  return `${x}:${counter}`;
}

async function main() {
  const opts = { name: 'a', n: 2 };
  let greeting;
  greeting = `hello ${opts.name}`;
  log(greeting);
  bump(opts.n);
  const doubled = counter * 2;
  log(`doubled ${doubled}`);
  runtime.opts = opts;

  for(let i = 0; i < 3; i++) bump(i);
  log(describe('x'));
  const total = counter + doubled;
  log(`total ${total}`);

  console.log(names.join(','));
  console.log(greeting, doubled, runtime.opts.name);
}

try {
  await main();
} catch(e) {
  console.error(e);
  exit(1);
}
