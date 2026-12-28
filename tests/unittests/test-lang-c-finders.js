/* lang/c.js finds the same functions as c-functions.js on this repo. */
import { findFunctions, findPrototypes } from '../../lib/lang/c.js';
import { findFunctionDefinitions, findFunctionPrototypes } from '../../lib/c-functions.js';
import { readdirSync, readFileSync } from 'fs';
import { resolve, dirname, join } from 'path';
import { eq, tests } from '../../lib/tinytest.js';

const root = resolve(dirname(scriptArgs[0]), '../..');
const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(join(dir, e.name)) : /\.c$/.test(e.name) ? [join(dir, e.name)] : []));
const files = [...readdirSync(root).filter(n => /^quickjs-.*\.c$/.test(n)).map(n => join(root, n)), ...walk(join(root, 'src'))];

const keyNew = r => `${r.name} ${r.declStart} ${r.end}`;
const keyOld = r => `${r.name} ${r.declStartOffset} ${r.endOffset}`;

/* "file: key" lines where the old finder is wrong */
const KNOWN = new Set([
  'src/qjsm.c: missing FORMAT_STRING 87208 87952',
  'src/qjsm.c: extra jsm_trace_malloc_printf 87208 87952',
  'src/json/jread.c: missing jr_read_ 7022 42358',
  'src/json/jread.c: missing jr_read 42360 42585',
  'src/json/jread.c: extra jr_read_ 7022 42356',
  'src/json/jread.c: extra jr_read 42357 42585',
]);

function differences(finder, oldFinder) {
  const out = [];

  for(const file of files) {
    const src = readFileSync(file, 'utf-8');
    const a = new Set(finder(src, file).map(keyNew)),
      b = new Set(oldFinder(src, file).map(keyOld));
    const name = file.slice(root.length + 1);

    for(const k of b) if(!a.has(k)) out.push(`${name}: missing ${k}`);
    for(const k of a) if(!b.has(k)) out.push(`${name}: extra ${k}`);
  }

  return out.filter(l => !KNOWN.has(l));
}

tests({
  'definitions agree'() {
    eq(differences(findFunctions, findFunctionDefinitions).join('\n'), '');
  },
  'prototypes agree'() {
    eq(differences(findPrototypes, findFunctionPrototypes).join('\n'), '');
  },
});
