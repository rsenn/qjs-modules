/* test-zip-provider.js: ZipBuffer and vfs.ZipProvider over archives built
 * here. node 26 is the reference, the same file runs there:
 *   node --experimental-vfs tests/unittests/test-zip-provider.js
 * the mtime tests only tell local time from UTC when TZ is not UTC. */
import { assert, eq, tests } from '../../lib/tinytest.js';

const node = !globalThis.scriptArgs;
const { ZipBuffer } = await import(node ? 'node:zlib' : '../../lib/zlib.js');
const { default: vfs } = await import(node ? 'node:vfs' : '../../lib/vfs.js');

const utf8 = s => new TextEncoder().encode(s);
const text = u => new TextDecoder().decode(u);
const json = x => JSON.stringify(x);

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  for(let i = 0; i < 8; i++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});

function crc32(u) {
  let c = 0xffffffff;
  for(let i = 0; i < u.length; i++) c = CRC_TABLE[(c ^ u[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for(const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/* deflate stream of stored blocks, valid input for any inflate */
function deflateStored(u) {
  const parts = [];
  let at = 0;
  do {
    const n = Math.min(0xffff, u.length - at);
    const last = at + n == u.length ? 1 : 0;
    parts.push(new Uint8Array([last, n & 0xff, n >> 8, ~n & 0xff, (~n >> 8) & 0xff]), u.subarray(at, at + n));
    at += n;
  } while(at < u.length);
  return concat(parts);
}

/* little-endian: fields is a list of [width, value] */
function record(...fields) {
  const out = new Uint8Array(fields.reduce((n, [w]) => n + w, 0));
  const view = new DataView(out.buffer);
  let at = 0;
  for(const [w, v] of fields) {
    if(w == 2) view.setUint16(at, v, true);
    else view.setUint32(at, v, true);
    at += w;
  }
  return out;
}

const dosTime = (h, mi, s) => (h << 11) | (mi << 5) | (s >> 1);
const dosDate = (y, mo, d) => ((y - 1980) << 9) | (mo << 5) | d;

/* members: { name, data, method, mode, date, time, flags, packed, crc,
 * localExtra }, everything but name is optional */
function makeZip(members, { comment = '' } = {}) {
  const locals = [],
    central = [];
  let offset = 0;

  for(const m of members) {
    const name = utf8(m.name),
      data = typeof m.data == 'string' ? utf8(m.data) : (m.data ?? new Uint8Array(0)),
      method = m.method ?? 0,
      packed = m.packed ?? (method == 8 ? deflateStored(data) : data),
      crc = m.crc ?? crc32(data),
      flags = (m.flags ?? 0) | 0x800,
      time = m.time ?? dosTime(12, 0, 0),
      date = m.date ?? dosDate(2025, 1, 15),
      mode = m.mode ?? (m.name.endsWith('/') ? 0o40755 : 0o100644),
      extra = m.localExtra ?? new Uint8Array(0),
      streamed = flags & 8;
    const centralExtra = m.centralExtra ?? new Uint8Array(0);
    const local = concat([
      record([4, 0x04034b50], [2, 20], [2, flags], [2, method], [2, time], [2, date], [4, streamed ? 0 : crc], [4, streamed ? 0 : packed.length], [4, streamed ? 0 : data.length], [2, name.length], [2, extra.length]),
      name,
      extra,
      packed,
      streamed ? record([4, 0x08074b50], [4, crc], [4, packed.length], [4, data.length]) : new Uint8Array(0),
    ]);
    central.push(
      concat([
        record([4, 0x02014b50], [2, 0x0314], [2, 20], [2, flags], [2, method], [2, time], [2, date], [4, crc], [4, packed.length], [4, data.length], [2, name.length], [2, centralExtra.length], [2, 0], [2, 0], [2, 0], [4, (mode << 16) >>> 0], [4, offset]),
        name,
        centralExtra,
      ]),
    );
    locals.push(local);
    offset += local.length;
  }

  const dir = concat(central),
    note = utf8(comment);
  return concat([...locals, dir, record([4, 0x06054b50], [2, 0], [2, 0], [2, members.length], [2, members.length], [4, dir.length], [4, offset], [2, note.length]), note]);
}

const open = bytes => new ZipBuffer(node ? Buffer.from(bytes) : bytes);
const mount = (members, options) => vfs.create(new vfs.ZipProvider(open(makeZip(members, options))));
const bytesOf = (v, path) => new Uint8Array(v.readFileSync(path));
const readText = (v, path) => text(bytesOf(v, path));
const list = (v, path) => json([...v.readdirSync(path)].sort());

function same(a, b) {
  if(a.length != b.length) return false;
  for(let i = 0; i < a.length; i++) if(a[i] !== b[i]) return false;
  return true;
}

/* the error code fn throws, or 'no error' */
function codeOf(fn) {
  try {
    fn();
  } catch(e) {
    return String(e.code);
  }
  return 'no error';
}

/* the code of the first failure while opening and reading every member */
const readAll = bytes =>
  codeOf(() => {
    const zip = open(bytes);
    for(const name of zip.keys()) if(!name.endsWith('/')) zip.get(name).contentSync();
  });

function noise(n) {
  const u = new Uint8Array(n);
  let x = 0x2545f491;
  for(let i = 0; i < n; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    u[i] = x;
  }
  return u;
}

const ALL_BYTES = Uint8Array.from({ length: 256 }, (_, i) => i);

/* 930000 bytes of one line repeated, deflate level 9 */
const LINE = '0123456789 the quick brown fox\n';
const PACKED_LINES = '7cnJDUBAAADAvyq2hHXTDiFEYkMI5WvDY+Y7MS/Kqm7arg/XMoXjXsctDGd69jCnN4taa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa6211lprrbXWWmuttdZaa/2X/gA=';
const fromBase64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

/* 'a' has the crc e8b7be43, 'abc' 352441c2 */
const BASIC = [
  { name: 'stored.txt', data: 'stored content' },
  { name: 'deflated.txt', data: 'deflated content', method: 8 },
  { name: 'empty.txt' },
  { name: 'empty-deflated.txt', method: 8 },
  { name: 'emptydir/' },
  { name: 'explicit/' },
  { name: 'explicit/sub/' },
  { name: 'explicit/sub/f.txt', data: 'in explicit' },
  { name: 'implied/a/b/c.txt', data: 'deep' },
];

tests({
  'stored and deflated members'() {
    const v = mount(BASIC);

    eq('stored content', readText(v, '/stored.txt'));
    eq('deflated content', readText(v, '/deflated.txt'));
    eq(14, v.statSync('/stored.txt').size);
    eq(16, v.statSync('/deflated.txt').size);
  },

  'empty files'() {
    const v = mount(BASIC);

    for(const path of ['/empty.txt', '/empty-deflated.txt']) {
      eq(0, bytesOf(v, path).length);
      eq(0, v.statSync(path).size);
      assert(v.statSync(path).isFile(), path);
    }
  },

  'explicit, empty and implied directories'() {
    const v = mount(BASIC);

    eq(json(['deflated.txt', 'empty-deflated.txt', 'empty.txt', 'emptydir', 'explicit', 'implied', 'stored.txt']), list(v, '/'));
    eq('[]', list(v, '/emptydir'));
    eq('["sub"]', list(v, '/explicit'));
    eq('["f.txt"]', list(v, '/explicit/sub'));
    eq('["a"]', list(v, '/implied'));
    eq('["c.txt"]', list(v, '/implied/a/b'));

    for(const path of ['/', '/emptydir', '/explicit/sub', '/implied', '/implied/a/b']) {
      const st = v.statSync(path);

      assert(st.isDirectory() && !st.isFile(), path);
    }

    eq('deep', readText(v, '/implied/a/b/c.txt'));
  },

  'ZipBuffer keys are the central directory names'() {
    const zip = open(makeZip(BASIC));

    eq(json(BASIC.map(m => m.name)), json([...zip.keys()]));
    assert(zip.has('emptydir/'), 'emptydir/');
    assert(!zip.has('emptydir'), 'emptydir');
    assert(!zip.has('implied/'), 'implied/');
    assert(!zip.has('nope'), 'nope');
  },

  'crc with the high bit set, stored and deflated'() {
    assert(crc32(utf8('a')) >= 0x80000000, 'fixture');
    const v = mount([
      { name: 'stored', data: 'a' },
      { name: 'deflated', data: 'a', method: 8 },
      { name: 'low', data: 'abc' },
    ]);

    eq('a', readText(v, '/stored'));
    eq('a', readText(v, '/deflated'));
    eq('abc', readText(v, '/low'));
  },

  'crc of many different members'() {
    const members = Array.from({ length: 64 }, (_, i) => ({ name: 'f' + i, data: 'member number ' + i, method: i & 1 ? 8 : 0 }));
    const high = members.filter(m => crc32(utf8(m.data)) >= 0x80000000).length;
    assert(high > 16 && high < 48, 'fixture: ' + high);
    const v = mount(members);

    for(let i = 0; i < 64; i++) eq('member number ' + i, readText(v, '/f' + i));
  },

  'mtime is the DOS time read as local time'() {
    const v = mount([
      { name: 'summer', date: dosDate(2025, 7, 1), time: dosTime(13, 45, 58) },
      { name: 'winter', date: dosDate(2024, 12, 31), time: dosTime(23, 59, 58) },
    ]);

    eq(new Date(2025, 6, 1, 13, 45, 58).getTime(), v.statSync('/summer').mtime.getTime());
    eq(new Date(2024, 11, 31, 23, 59, 58).getTime(), v.statSync('/winter').mtime.getTime());
  },

  'mtime uses 0x5455 extended timestamp from central directory extra'() {
    const v = mount([{ name: 'x', date: dosDate(2025, 1, 1), time: dosTime(0, 0, 0), centralExtra: new Uint8Array([0x55, 0x54, 5, 0, 1, 0x92, 0x5b, 0x35, 0x6b]) }]);

    /* the four bytes after the flags, little endian, unix seconds */
    eq(0x6b355b92 * 1000, v.statSync('/x').mtime.getTime());
  },

  'UTF-8 names'() {
    const v = mount([
      { name: 'Ünïcödé/héllo wörld.txt', data: 'one' },
      { name: '日本語/ファイル.txt', data: 'two', method: 8 },
      { name: '😀.txt', data: 'three' },
    ]);

    eq(json(['Ünïcödé', '日本語', '😀.txt'].sort()), list(v, '/'));
    eq('one', readText(v, '/Ünïcödé/héllo wörld.txt'));
    eq('two', readText(v, '/日本語/ファイル.txt'));
    eq('three', readText(v, '/😀.txt'));
  },

  'unix modes'() {
    const v = mount([
      { name: 'run.sh', mode: 0o100755 },
      { name: 'secret', mode: 0o100600 },
      { name: 'private/', mode: 0o40700 },
      { name: 'nomode', mode: 0 },
      { name: 'nomodedir/', mode: 0 },
      { name: 'implied/x' },
    ]);
    const mode = path => v.statSync(path).mode.toString(8);

    eq('100755', mode('/run.sh'));
    eq('100600', mode('/secret'));
    eq('40700', mode('/private'));
    eq('100644', mode('/nomode'));
    eq('40755', mode('/nomodedir'));
    eq('40755', mode('/implied'));
  },

  'symlink entry is a file holding its target'() {
    const v = mount([
      { name: 'target', data: 'x' },
      { name: 'link', data: 'target', mode: 0o120777 },
    ]);

    assert(v.lstatSync('/link').isFile(), 'lstat isFile');
    assert(!v.lstatSync('/link').isSymbolicLink(), 'lstat isSymbolicLink');
    eq('target', readText(v, '/link'));
    assert(codeOf(() => v.readlinkSync('/link')) != 'no error', 'readlink');
  },

  'binary content'() {
    const v = mount([
      { name: 'stored', data: ALL_BYTES },
      { name: 'deflated', data: ALL_BYTES, method: 8 },
    ]);

    assert(same(ALL_BYTES, bytesOf(v, '/stored')), 'stored');
    assert(same(ALL_BYTES, bytesOf(v, '/deflated')), 'deflated');
  },

  'large members'() {
    const big = noise(3 * 1024 * 1024),
      lines = utf8(LINE.repeat(30000));
    const v = mount([
      { name: 'noise', data: big, method: 8 },
      { name: 'lines', data: lines, method: 8, packed: fromBase64(PACKED_LINES) },
      { name: 'after', data: 'still readable' },
    ]);

    eq(big.length, v.statSync('/noise').size);
    assert(same(big, bytesOf(v, '/noise')), 'noise');
    assert(same(lines, bytesOf(v, '/lines')), 'lines');
    eq('still readable', readText(v, '/after'));
  },

  'a read does not alias the archive'() {
    const v = mount([{ name: 'f', data: 'abc' }]);
    bytesOf(v, '/f').fill(0);
    v.readFileSync('/f').fill(0);

    eq('abc', readText(v, '/f'));
  },

  'data descriptor and a local extra field'() {
    const v = mount([
      { name: 'streamed', data: 'sizes follow the data', method: 8, flags: 8 },
      { name: 'padded', data: 'after the extra field', localExtra: new Uint8Array([0xfe, 0xca, 2, 0, 1, 2]) },
    ]);

    eq('sizes follow the data', readText(v, '/streamed'));
    eq('after the extra field', readText(v, '/padded'));
  },

  'archive comment'() {
    for(const comment of ['4e5a9c0f2b1d', 'x'.repeat(0xffff)]) eq('c', readText(mount([{ name: 'f', data: 'c' }], { comment }), '/f'));
  },

  'archive comment holding an end of directory signature'() {
    const v = mount([{ name: 'f', data: 'c' }], { comment: 'before PK\x05\x06 and enough text after the signature' });

    eq('c', readText(v, '/f'));
  },

  'empty archive'() {
    eq(0, [...open(makeZip([])).keys()].length);
  },

  'not a zip or cut off'() {
    const zip = makeZip(BASIC);

    for(const bytes of [new Uint8Array(0), new Uint8Array(21), utf8('plain text, long enough to hold a record'), zip.subarray(0, zip.length - 1), zip.subarray(0, zip.length >> 1), zip.subarray(40)])
      eq('ERR_ZIP_INVALID_ARCHIVE', readAll(bytes));
  },

  'damaged central directory'() {
    const zip = makeZip([{ name: 'f', data: 'data' }]);
    const bad = zip.slice();
    bad[30 + 1 + 4] ^= 0xff;

    eq('ERR_ZIP_INVALID_ARCHIVE', readAll(bad));
  },

  'damaged content'() {
    const stored = makeZip([{ name: 'f', data: 'data' }]);
    stored[30 + 1] ^= 1;

    eq('ERR_ZIP_ENTRY_CORRUPT', readAll(stored));
    eq('ERR_ZIP_ENTRY_CORRUPT', readAll(makeZip([{ name: 'f', data: 'data', crc: 1 }])));
    eq('ERR_ZIP_ENTRY_CORRUPT', readAll(makeZip([{ name: 'f', data: 'data', method: 8, packed: new Uint8Array([7, 7, 7]) }])));
    eq('ERR_ZIP_ENTRY_CORRUPT', readAll(makeZip([{ name: 'f', data: 'data', method: 8, packed: deflateStored(utf8('data longer than declared')) }])));
  },

  'encrypted and unknown methods'() {
    eq('ERR_ZIP_UNSUPPORTED_FEATURE', readAll(makeZip([{ name: 'f', data: 'data', flags: 1 }])));
    eq('ERR_ZIP_UNSUPPORTED_FEATURE', readAll(makeZip([{ name: 'f', data: 'data', method: 12 }])));
  },

  'missing paths'() {
    const v = mount(BASIC);

    for(const path of ['/nope', '/explicit/nope', '/stored', '/emptydi']) {
      eq('ENOENT', codeOf(() => v.statSync(path)));
      eq('ENOENT', codeOf(() => v.lstatSync(path)));
      eq('ENOENT', codeOf(() => v.readFileSync(path)));
      eq('ENOENT', codeOf(() => v.readdirSync(path)));
      eq('ENOENT', codeOf(() => v.openSync(path, 'r')));
      assert(!v.existsSync(path), path);
    }
  },

  'wrong kind of path'() {
    const v = mount(BASIC);

    eq('ENOTDIR', codeOf(() => v.readdirSync('/stored.txt')));
    eq('EISDIR', codeOf(() => v.readFileSync('/explicit')));
    eq('EISDIR', codeOf(() => v.readFileSync('/implied')));
    assert(!v.existsSync('/stored.txt/x'), 'below a file');
  },

  'paths are normalized'() {
    const v = mount(BASIC);

    eq('in explicit', readText(v, '//explicit/./sub//f.txt'));
    eq('in explicit', readText(v, '/implied/../explicit/sub/f.txt'));
    assert(v.statSync('/explicit/').isDirectory(), 'trailing slash');
  },

  'open and read at offsets'() {
    const v = mount([{ name: 'f', data: '0123456789', method: 8 }]);
    const fd = v.openSync('/f', 'r'),
      buf = new Uint8Array(8).fill(46);
    const read = (...args) => v.readSync(fd, node ? Buffer.from(buf.buffer) : buf, ...args);

    eq(10, v.fstatSync(fd).size);
    eq(4, read(0, 4, null));
    eq('0123....', text(buf));
    eq(2, read(4, 2, null));
    eq('012345..', text(buf));
    eq(3, read(5, 3, 7));
    eq('01234789', text(buf));
    eq(2, read(0, 2, null));
    eq('67234789', text(buf));
    eq(2, read(0, 8, null));
    eq(0, read(0, 8, null));
    eq(0, read(0, 8, 100));
    v.closeSync(fd);
    eq('EBADF', codeOf(() => v.readSync(fd, buf, 0, 1, 0)));
  },

  'ZipProvider wants a ZipBuffer'() {
    for(const source of [undefined, {}, makeZip([])]) assert(codeOf(() => new vfs.ZipProvider(source)) != 'no error', 'accepted ' + source);
  },
});
