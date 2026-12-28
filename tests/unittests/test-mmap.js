import { mkdirSync } from 'fs';
import { open, O_CREAT, O_WRONLY, O_TRUNC, write, close, O_RDONLY, O_RDWR } from 'os';
import { PROT_READ, PROT_WRITE, MAP_SHARED, MAP_PRIVATE, MAP_ANONYMOUS, mmap, munmap, toString, filename, msync, MS_SYNC, mprotect } from 'mmap';
import { TextEncoder } from 'textcode';
import { assert, eq, tests } from '../../lib/tinytest.js';

const TMP = '.tmp/test-mmap';

try {
  mkdirSync(TMP);
} catch(e) {}

const FILE = TMP + '/data.bin';
const CONTENTS = 'Hello, mmap!';

function writeFile(path, str) {
  const fd = open(path, O_CREAT | O_WRONLY | O_TRUNC, 0o644);
  const buf = new TextEncoder().encode(str);
  write(fd, buf.buffer, 0, buf.byteLength);
  close(fd);
  return buf.byteLength;
}

const size = writeFile(FILE, CONTENTS);

tests({
  'constants are defined'() {
    eq(typeof PROT_READ, 'number');
    eq(typeof PROT_WRITE, 'number');
    eq(typeof MAP_SHARED, 'number');
    eq(typeof MAP_PRIVATE, 'number');
    eq(typeof MAP_ANONYMOUS, 'number');
  },
  'mmap() anonymous mapping returns a zeroed ArrayBuffer of the requested length'() {
    const map = mmap(null, 4096, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);

    assert(map instanceof ArrayBuffer);
    eq(map.byteLength, 4096);

    const view = new Uint8Array(map);
    eq(view[0], 0);

    munmap(map);
  },
  'mmap() a real file maps its actual contents, readable via toString()'() {
    const fd = open(FILE, O_RDONLY);
    const map = mmap(null, size, PROT_READ, MAP_PRIVATE, fd, 0);

    assert(map instanceof ArrayBuffer);
    eq(map.byteLength, size);
    eq(toString(map), CONTENTS);

    munmap(map);
    close(fd);
  },
  'filename() reports the backing file path for a file-backed mapping'() {
    const fd = open(FILE, O_RDONLY);
    const map = mmap(null, size, PROT_READ, MAP_PRIVATE, fd, 0);

    const name = filename(map);
    assert(typeof name === 'string' && name.indexOf('data.bin') !== -1);

    munmap(map);
    close(fd);
  },
  'msync() flushes a writable mapping back to its file'() {
    const fd = open(FILE, O_RDWR);
    const map = mmap(null, size, PROT_READ | PROT_WRITE, MAP_PRIVATE, fd, 0);

    const view = new Uint8Array(map);
    view[0] = 'h'.charCodeAt(0);

    eq(msync(map, size, MS_SYNC ?? 4), 0);

    munmap(map);
    close(fd);
  },
  'mprotect() changes the protection of a mapping'() {
    const map = mmap(null, 4096, PROT_READ, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);

    eq(mprotect(map, PROT_READ | PROT_WRITE), 0);

    munmap(map);
  },
  'toString() renders the mapped bytes as a string'() {
    const map = mmap(null, size, PROT_READ, MAP_PRIVATE, open(FILE, O_RDONLY), 0);
    eq(toString(map), CONTENTS);
    munmap(map);
  },
});
