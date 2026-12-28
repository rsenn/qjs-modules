import { entriesFromIdentifiers, removeDeadFunctions } from '../../utilities/remove-dead-functions.js';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { getenv } from 'std';
import { assert, eq, tests } from '../../lib/tinytest.js';

const fn = (name, declaration, references = []) => ({ name, declaration: { kind: 'function', ...declaration }, prototype: [], references });

tests({
  'removeDeadFunctions() cuts the right lines after astral characters'() {
    const dir = mkdtempSync((getenv('TMPDIR') || '/tmp') + '/remove-dead-'),
      file = dir + '/b.c',
      head = '/* ' + '\u{1f600}'.repeat(20) + ' */\nint keep(void) { return 1; }\n',
      dead = 'int dead(void) {\n  return 0;\n}\n',
      tail = 'int also_keep(void) { return 2; }\n',
      src = head + dead + tail;

    try {
      for(const entry of [{ startLine: 3 }, { startOffset: src.indexOf('dead(') }]) {
        writeFileSync(file, src);
        removeDeadFunctions([{ file, name: 'dead', ...entry }], { apply: true, log: () => {} });
        eq(readFileSync(file, 'utf-8'), head + tail);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  'the --script case: a function that starts on line 1'() {
    const dir = mkdtempSync((getenv('TMPDIR') || '/tmp') + '/remove-dead-'),
      file = dir + '/a.c';
    writeFileSync(file, 'int dead(void) {\n  return 0;\n}\nint keep(void) { return 1; }\n');

    try {
      const lines = [];
      removeDeadFunctions([{ file, name: 'dead', startLine: 1 }], { apply: false, log: () => {}, script: l => lines.push(l) });
      eq(lines.length, 1);
      assert(/^sed -i '1,3d' /.test(lines[0]), lines[0]);
      assert(/ # dead\n$/.test(lines[0]), lines[0]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  'the --script case: a function that ends at the end of a file without a newline'() {
    const dir = mkdtempSync((getenv('TMPDIR') || '/tmp') + '/remove-dead-'),
      file = dir + '/a.c';
    writeFileSync(file, 'int keep(void) { return 1; }\nint dead(void) {\n  return 0;\n}');

    try {
      const lines = [];
      removeDeadFunctions([{ file, name: 'dead', startLine: 2 }], { apply: false, log: () => {}, script: l => lines.push(l) });
      eq(lines.length, 1);
      assert(/^sed -i '2,4d' /.test(lines[0]), lines[0]);
      assert(/ # dead\n$/.test(lines[0]), lines[0]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  'entriesFromIdentifiers() picks unreferenced functions from -L start,end output'() {
    const e = entriesFromIdentifiers([
      fn('dead', { start: 'src/a.c:12:5', end: 'src/a.c:12:9' }),
      fn('used', { start: 'src/a.c:20:5', end: 'src/a.c:20:9' }, [{ in: 'x', start: 'src/b.c:1:1', end: 'src/b.c:1:5' }]),
      fn('main', { start: 'src/m.c:3:5', end: 'src/m.c:3:9' }),
      { name: 'T', declaration: { kind: 'typedef', start: 'src/a.h:1:1', end: 'src/a.h:1:2' }, prototype: [], references: [] },
    ]);
    eq(JSON.stringify(e), JSON.stringify([{ file: 'src/a.c', name: 'dead', startLine: 12 }]));
  },
  'entriesFromIdentifiers() understands -L range and -L loc output'() {
    const e = entriesFromIdentifiers([
      fn('r', { range: { start: 40, end: 41, file: 'src/r.c' } }),
      fn('l', { loc: { line: 7, column: 3, file: 'src/l.c' } }),
    ]);
    eq(e[0].startOffset, 40);
    eq(e[0].file, 'src/r.c');
    eq(e[1].startLine, 7);
  },
  'entriesFromIdentifiers() takes a file name containing colons from the right'() {
    eq(entriesFromIdentifiers([fn('f', { start: 'C:/x/a.c:3:1' })])[0].file, 'C:/x/a.c');
  },
  'entriesFromIdentifiers() rejects positions without a file'() {
    let msg = '';
    try {
      entriesFromIdentifiers([fn('f', { line: 3 })]);
    } catch(e) {
      msg = e.message;
    }
    assert(/no file/.test(msg));
  },
});
