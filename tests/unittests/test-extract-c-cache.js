/* test-extract-c-cache.js: the parse cache behind the function list of extract-c.js --tui */
import * as std from 'std';
import { setenv } from 'std';
import { sleep } from 'os';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { addIdentifiers, packIdentifiers, findIdentifiers, scan } from '../../lib/lang/c.js';
import { loadIdentifiers, loadList, startIndex, store } from '../../utilities/lib/parse-cache.js';
import { assert, eq, tests } from '../../lib/tinytest.js';

const dir = mkdtempSync(`${std.getenv('TMPDIR') || '/tmp'}/extract-c-cache-`);

setenv('XDG_CACHE_HOME', `${dir}/cache`);

const HEADER = `#define TWICE(a) ((a) * 2)
#ifdef DEBUG
#define LOG(s) puts(s)
#endif
typedef struct { int x; } point_t;
int twice(int a);
`;
const SOURCE = `#include "s.h"
#undef LOG
static int add(int a, int b) { return a + b; }
int twice(int a) { point_t p; p.x = TWICE(a); return add(p.x, 0); }
`;

const files = [`${dir}/s.h`, `${dir}/s.c`];
writeFileSync(files[0], HEADER);
writeFileSync(files[1], SOURCE);

/* JSON with sorted keys */
const canonical = v => JSON.stringify(v, (k, o) => (o && typeof o == 'object' && !Array.isArray(o) ? Object.fromEntries(Object.entries(o).sort()) : o));

/* takes from the index until the child is done */
const drain = index => {
  const got = index.take();

  for(let i = 0; index.running() && i < 600; i++) {
    sleep(50);
    got.push(...index.take());
  }

  return got;
};

await tests({
  'packed identifiers add up to what scan() makes'() {
    const ids = new Map();

    for(const f of files) addIdentifiers(ids, JSON.parse(JSON.stringify(packIdentifiers(findIdentifiers(std.loadFile(f), f)))), f);

    eq(canonical([...ids]), canonical([...scan(files)]));
  },
  'a child parses, the next time the cache answers'() {
    const first = startIndex(files, 'utilities/extract-c.js');

    assert(first.running());
    assert(/^parsing 1\/2 /.test(first.status()), first.status());
    eq(drain(first).map(r => r.file).join(), files.join());
    eq(first.status(), '');

    const second = startIndex(files, 'utilities/extract-c.js');

    assert(!second.running());
    eq(second.take()[1].entry.functions.map(f => f.name).join(), 'add,twice');
    assert(loadIdentifiers(files[1]).length > 0);
    eq(readdirSync(`${dir}/cache/extract-c`).filter(n => n.startsWith('worker')).length, 0);
  },
  'a changed file is parsed again'() {
    writeFileSync(files[1], SOURCE + 'void more(void) {}\n');
    eq(loadList(files[1]), null);
    eq(loadIdentifiers(files[1]), null);
    store(files[1]);
    eq(loadList(files[1]).functions.at(-1).name, 'more');
  },
});

rmSync(dir, { recursive: true });
