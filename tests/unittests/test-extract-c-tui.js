/* test-extract-c-tui.js: the function list of extract-c.js --tui, its items and a run on a pty */
import * as std from 'std';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'fs';
import { functionItems, planSplit } from '../../utilities/lib/function-list.js';
import { assert, eq, tests } from '../../lib/tinytest.js';

const SOURCE = `#include <stdio.h>

static int
add(int a, int b) {
  return a + b;
}

int
twice(int a) {
  return add(a, a);
}
`;

const dir = mkdtempSync(`${std.getenv('TMPDIR') || '/tmp'}/extract-c-tui-`);
const src = `${dir}/s.c`;
writeFileSync(src, SOURCE);
/* the parses of the test stay out of the user's cache */
std.setenv('XDG_CACHE_HOME', `${dir}/cache`);

/* types keys into extract-c.js, one every half second */
const type = (keys, out, args = `--tui -s ${out} ${src}`) => {
  const feed = keys.map(k => `sleep 0.5; printf '${k}'`).join('; ');
  const p = std.popen(`(sleep 1; ${feed}) | timeout 30 script -qec "qjsm utilities/extract-c.js ${args}" /dev/null 2>&1`, 'r');
  const text = p.readAsString();

  p.close();
  return text;
};

await tests({
  'items and their local calls'() {
    const items = functionItems([src]);

    eq(items.map(i => i.name).join(), 'add,twice');
    eq(items[1].deps.join(), 'add');
    eq(items[0].deps.length, 0);
  },
  'two functions of one name are refused'() {
    const [add] = functionItems([src]);

    assert(planSplit([add, { ...add }], dir).error);
  },
  'the destination keeps the extension of its source'() {
    const [add] = functionItems([src]);

    eq(planSplit([{ ...add, file: 'x.cc' }], dir).plan[0].dest, `${dir}/add.cc`);
  },
  'mark, preview, write'() {
    const text = type([' ', 'w', 'y', 'q'], `${dir}/out`);

    assert(/write 1 files:/.test(text), text);
    eq(readFileSync(`${dir}/out/add.c`, 'utf8').startsWith('#include <stdio.h>\n\nstatic int\nadd('), true);
    eq(existsSync(`${dir}/out/twice.c`), false);
  },
  'a cancelled preview writes nothing'() {
    const text = type(['a', 'w', 'x', 'q'], `${dir}/no`);

    assert(/write 2 files:/.test(text), text);
    eq(existsSync(`${dir}/no`), false);
  },
  'filter, then open in the browser and return'() {
    const text = type(['/', 'twi', '\\r', '\\r', 'q', ' ', 'w', 'y', 'q'], `${dir}/one`);

    assert(/filter: twi/.test(text));
    eq(existsSync(`${dir}/one/twice.c`), true);
    eq(existsSync(`${dir}/one/add.c`), false);
  },
  'a file that is not there is named'() {
    const text = type(['q'], '', `--tui ${src} nothing`);

    assert(/extract-c\.js: nothing: no such file or directory/.test(text), text);
  },
  'the browser starts with the function list, esc comes back to it'() {
    const text = type(['\\r', '\\033', 'q'], '', src);

    /* the list is drawn, the browser opens add, then the list is drawn again */
    const [before, ...after] = text.split('\x1b[?1000h');

    assert(/2 of 2 functions/.test(before), text);
    assert(after.length == 1 && /2 of 2 functions/.test(after[0]), text);
  },
});

rmSync(dir, { recursive: true });
