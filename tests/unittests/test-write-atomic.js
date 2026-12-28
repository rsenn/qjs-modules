/* utilities/lib/write-atomic.js: replacing a file keeps its mode and leaves no temp file */
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, mkdirSync, chmodSync, statSync, rmSync } from 'fs';
import { join } from 'path';
import { getenv } from 'std';
import { assert, eq, tests } from '../../lib/tinytest.js';
import { writeAtomic } from '../../utilities/lib/write-atomic.js';

const root = mkdtempSync(join(getenv('TMPDIR') || '/tmp', 'write-atomic-'));
const list = dir => readdirSync(dir).filter(name => name != '.' && name != '..').join();
const read = file => readFileSync(file, 'utf-8');
const mode = file => statSync(file).mode & 0o7777;

/* a new directory holding one file 't' */
function make(name, data = 'original') {
  const dir = join(root, name);

  mkdirSync(dir);
  writeFileSync(join(dir, 't'), data);

  return [dir, join(dir, 't')];
}

function throws(fn) {
  try {
    fn();
  } catch(e) {
    return true;
  }

  return false;
}

tests({
  'a string replaces the content'() {
    const [dir, file] = make('string');

    writeAtomic(file, 'new \u00e4\u00f6\u00fc content');

    eq(read(file), 'new \u00e4\u00f6\u00fc content');
    eq(list(dir), 't');
  },

  'an ArrayBuffer replaces the content byte for byte'() {
    const [dir, file] = make('buffer');

    writeAtomic(file, new Uint8Array([0, 255, 10, 128]).buffer);

    eq(new Uint8Array(readFileSync(file).slice().buffer).join(), '0,255,10,128');
    eq(list(dir), 't');
  },

  'the mode is kept'() {
    for(const bits of [0o755, 0o600]) {
      const [, file] = make('mode-' + bits);

      chmodSync(file, bits);
      writeAtomic(file, 'new');

      eq(mode(file), bits);
    }
  },

  'a missing file throws and nothing is created'() {
    const [dir] = make('missing');

    assert(throws(() => writeAtomic(join(dir, 'nope'), 'new')), 'no error');
    eq(list(dir), 't');
  },

  'a read-only directory throws and the file is unchanged'() {
    const [dir, file] = make('readonly');

    chmodSync(dir, 0o555);

    /* root writes into it anyway */
    let writable = !throws(() => writeFileSync(join(dir, 'probe'), ''));

    if(!writable) assert(throws(() => writeAtomic(file, 'new')), 'no error');

    chmodSync(dir, 0o755);

    if(!writable) {
      eq(read(file), 'original');
      eq(list(dir), 't');
    }
  },

  'cleanup'() {
    rmSync(root, { recursive: true, force: true });
  },
});
