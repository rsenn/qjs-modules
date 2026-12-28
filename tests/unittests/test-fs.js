/*
 * Coverage for lib/fs.js (the synchronous + non-promise API). fs.watch()/
 * FSWatcher are deliberately NOT retested here - see tests/test_fs_watch.js,
 * which already covers watch() (and fsPromises.watch()) in depth.
 */
import { getenv, SEEK_SET } from 'std';
import { join } from 'path';
import { stat } from 'os';
import { lstatSync, readdirSync, unlinkSync, mkdirSync, buffer, bufferFrom, bufferToString, bufferSize, bufferArgument, bufferArguments, stringOrBufferArguments, throwIfNull, openSync, constants, writeSync, closeSync, readSync, writevSync, tell, readvSync, readFileSync, writeFileSync, openAsBlobSync, openAsBlob, fopenSync, fdopenSync, puts, gets, seek, sizeSync, nameSync, getcwd, chdir, realpathSync, fileno, isatty, existsSync, appendFileSync, linkSync, symlinkSync, readlinkSync, statSync, copyFileSync, cpSync, accessSync, Stats, mkdtempSync, walkSync, opendirSync, renameSync, rmdirSync, rmSync, chmodSync, chownSync, truncateSync, utimesSync, tmpfileSync, mkstempSync, tempnamSync, flushSync, pipe, readAllSync, readFullySync, waitRead, waitWrite, createWriteStream, createReadStream, inotify_event, writev, readv, fstatSync } from 'fs';
import { getuid, getgid } from 'misc';
import { Buffer } from 'node/buffer';
import { assert, eq, tests } from '../../lib/tinytest.js';

const TMPDIR = getenv('TMPDIR') ?? '/tmp';
const ROOT = join(TMPDIR, `qjs-fs-test-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);

function rmrf(p) {
  let st;
  try {
    st = lstatSync(p);
  } catch(e) {
    return;
  }
  if(st.isDirectory()) {
    for(const name of readdirSync(p)) rmrf(join(p, name));
  }
  unlinkSync(p);
}

mkdirSync(ROOT);

try {
  await tests({
    /* --- buffer helpers --- */

    'buffer() allocates an ArrayBuffer of the given length'() {
      const b = buffer(16);
      assert(b instanceof ArrayBuffer, 'expected an ArrayBuffer');
      eq(b.byteLength, 16);
    },

    'bufferFrom() converts a string to an ArrayBuffer'() {
      const b = bufferFrom('hi', 0, 2);
      eq(bufferToString(b, 0, 2), 'hi');
    },

    'bufferSize() returns byteLength'() {
      eq(bufferSize(new ArrayBuffer(5)), 5);
    },

    'bufferArgument() extracts [buffer, byteOffset, byteLength] from a TypedArray'() {
      const ab = new ArrayBuffer(8);
      const view = new Uint8Array(ab, 2, 4);
      const [buf, ofs, len] = bufferArgument(view);
      assert(buf === ab, 'expected the underlying ArrayBuffer');
      eq(ofs, 2);
      eq(len, 4);
    },

    'bufferArgument() returns null for a non-buffer value'() {
      eq(bufferArgument('nope'), null);
      eq(bufferArgument(42), null);
    },

    'bufferArguments() clamps offset/length'() {
      const ab = new ArrayBuffer(10);
      const [buf, ofs, len] = bufferArguments(ab, 3, 4);
      assert(buf === ab, 'expected the underlying ArrayBuffer');
      eq(ofs, 3);
      eq(len, 4);
    },

    'stringOrBufferArguments() accepts a plain string'() {
      const [buf, ofs, len] = stringOrBufferArguments('hello', 0, 5);
      eq(bufferToString(buf, ofs, len), 'hello');
    },

    'throwIfNull() throws the given error when fn() returns null, else returns its result'() {
      eq(
        throwIfNull(new Error('unused'), () => 42),
        42,
      );
      let threw = false;
      try {
        throwIfNull(new Error('boom'), () => null);
      } catch(e) {
        threw = true;
        eq(e.message, 'boom');
      }
      assert(threw, 'expected throwIfNull() to throw for a null result');
    },

    'bufferToString() round-trips a UTF-8 buffer'() {
      const b = bufferFrom('quick brown fox', 0, 15);
      eq(bufferToString(b, 0, 15), 'quick brown fox');
    },

    /* --- open/close/read/write on raw fds --- */

    'openSync()/writeSync()/readSync()/closeSync() round-trip bytes through a real fd'() {
      const file = join(ROOT, 'rw.bin');
      const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o644);
      const out = bufferFrom('abcdef', 0, 6);
      const written = writeSync(fd, out, 0, 6);
      eq(written, 6);
      closeSync(fd);

      const fd2 = openSync(file, constants.O_RDONLY, 0o644);
      const buf = new ArrayBuffer(6);
      const n = readSync(fd2, buf, 0, 6);
      eq(n, 6);
      eq(bufferToString(buf, 0, n), 'abcdef');
      closeSync(fd2);
    },

    'writevSync()/readvSync() move several buffers, a position leaves the offset alone'() {
      const file = join(ROOT, 'rwv.bin');
      const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_TRUNC, 0o644);
      eq(writevSync(fd, [new Uint8Array([0x61, 0x62]), new Uint8Array([0x63, 0x64, 0x65])]), 5);
      eq(writevSync(fd, [new Uint8Array([0x5a])], 0), 1);
      eq(tell(fd), 5);

      const a = new Uint8Array(2),
        b = new Uint8Array(3);
      eq(readvSync(fd, [a, b], 0), 5);
      eq(bufferToString(a.buffer, 0, 2) + bufferToString(b.buffer, 0, 3), 'Zbcde');
      eq(tell(fd), 5);
      eq(readvSync(fd, [a]), 0);
      closeSync(fd);
    },

    'writevSync() on a FILE from openSync(path, flags) writes after its buffered data'() {
      const file = join(ROOT, 'rwv-file.txt');
      const f = openSync(file, 'w+');
      f.puts('ab');
      eq(writevSync(f, [bufferFrom('cd', 0, 2)]), 2);
      closeSync(f);
      eq(readFileSync(file, 'utf-8'), 'abcd');
    },

    'openAsBlobSync() maps the file into a typed Blob, empty files too'() {
      const file = join(ROOT, 'blob.txt');
      writeFileSync(file, 'hello mapped world');
      const blob = openAsBlobSync(file, { type: 'text/plain' });
      eq(blob.size, 18);
      eq(blob.type, 'text/plain');
      eq(blob[Symbol.toStringTag], 'Blob');

      const empty = join(ROOT, 'blob-empty.txt');
      writeFileSync(empty, '');
      eq(openAsBlobSync(empty).size, 0);
    },

    async 'openAsBlob() resolves to a Blob, text() and slice() read the mapping'() {
      const file = join(ROOT, 'blob2.txt');
      writeFileSync(file, 'hello mapped world');
      const blob = await openAsBlob(file);
      eq(await blob.text(), 'hello mapped world');
      eq(await blob.slice(6, 12).text(), 'mapped');
    },

    'openAsBlob() throws synchronously for a missing file or a directory'() {
      for(const p of [join(ROOT, 'missing'), ROOT]) {
        let err;
        try {
          openAsBlob(p);
        } catch(e) {
          err = e;
        }
        assert(err instanceof Error, p);
      }
    },

    'fopenSync()/fdopenSync() open stdio FILE handles usable by FileHandle'() {
      const file = join(ROOT, 'fopen.txt');
      const f = fopenSync(file, 'w');
      f.puts('stdio');
      f.flush();
      closeSync(f);

      eq(readFileSync(file, 'utf-8'), 'stdio');

      const fd = openSync(file, constants.O_RDONLY);
      const f2 = fdopenSync(fd, 'r');
      eq(f2.readAsString(), 'stdio');
      f2.close();
    },

    'puts()/gets() write and read a line'() {
      const file = join(ROOT, 'putsgets.txt');
      const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o644);
      puts(fd, 'line one\n');
      closeSync(fd);

      const fd2 = openSync(file, constants.O_RDONLY);
      eq(gets(fd2), 'line one');
      closeSync(fd2);
    },

    'seek()/tell() move and report the file position'() {
      const file = join(ROOT, 'seek.bin');
      writeFileSync(file, '0123456789');

      const fd = openSync(file, constants.O_RDONLY);
      eq(tell(fd), 0);
      seek(fd, 4, SEEK_SET);
      eq(tell(fd), 4);
      const buf = new ArrayBuffer(2);
      readSync(fd, buf, 0, 2);
      eq(bufferToString(buf, 0, 2), '45');
      closeSync(fd);
    },

    'sizeSync() reports a file size without disturbing an externally-tracked fd'() {
      const file = join(ROOT, 'size.bin');
      writeFileSync(file, 'twelve chars');
      eq(sizeSync(file), 12);
    },

    'nameSync() resolves an open fd back to its path'() {
      const file = join(ROOT, 'name.txt');
      writeFileSync(file, 'x');
      const fd = openSync(file, constants.O_RDONLY);
      eq(nameSync(fd), file);
      closeSync(fd);
    },

    'getcwd()/chdir() report and change the process working directory'() {
      const before = getcwd();
      chdir(ROOT);
      eq(getcwd(), realpathSync(ROOT));
      chdir(before);
      eq(getcwd(), before);
    },

    'isatty()/fileno() report non-tty for a regular file'() {
      const file = join(ROOT, 'isatty.txt');
      writeFileSync(file, 'x');
      const fd = openSync(file, constants.O_RDONLY);
      eq(fileno(fd), fd);
      assert(!isatty(fd), 'a regular file should not be a tty');
      closeSync(fd);
    },

    /* --- whole-file read/write --- */

    'readFileSync() of a missing file throws ENOENT for every encoding spelling'() {
      const missing = join(ROOT, 'no-such-file');

      for(const encoding of [undefined, 'utf8', 'utf-8', { encoding: 'utf-8' }]) {
        let error;

        try {
          readFileSync(missing, encoding);
        } catch(e) {
          error = e;
        }

        assert(error !== undefined, `readFileSync(missing, ${JSON.stringify(encoding)}) did not throw`);
      }
    },
    'readFileSync() reads a /proc file to EOF, its stat size is 0'() {
      if(!existsSync('/proc/self/status')) return;

      const text = readFileSync('/proc/self/status', 'utf8');

      assert(text.length > 100 && text.includes('Name:'), `read ${text.length} characters`);
    },

    'readFileSync() of a directory throws EISDIR'() {
      let error;

      try {
        readFileSync(ROOT);
      } catch(e) {
        error = e;
      }

      assert(error !== undefined, 'did not throw');
      assert(!(error instanceof RangeError), String(error));
      eq(21, error.errno);
    },

    'readFileSync() of a file larger than one chunk gives every byte'() {
      const file = join(ROOT, 'big.bin'),
        bytes = new Uint8Array(200000).map((_, i) => i * 7);

      writeFileSync(file, bytes);

      const read = new Uint8Array(readFileSync(file));

      eq(bytes.length, read.length);
      assert(read.every((b, i) => b == bytes[i]), 'content differs');
    },

    'readFileSync()/writeFileSync() round-trip text'() {
      const file = join(ROOT, 'whole.txt');
      writeFileSync(file, 'hello whole file');
      eq(readFileSync(file, 'utf-8'), 'hello whole file');
      eq(readFileSync(file, { encoding: 'utf-8' }), 'hello whole file');
    },

    'readFileSync() without an encoding returns raw bytes'() {
      const file = join(ROOT, 'raw.bin');
      writeFileSync(file, 'raw');
      const data = readFileSync(file);
      assert(data instanceof Buffer, 'expected a Buffer');
      eq(data.toString(), 'raw');
    },

    'appendFileSync() appends to an existing file, creating it if needed'() {
      const file = join(ROOT, 'append.txt');
      appendFileSync(file, 'a');
      appendFileSync(file, 'b');
      appendFileSync(file, 'c');
      eq(readFileSync(file, 'utf-8'), 'abc');
    },

    /* --- links and copies --- */

    'linkSync() creates a hard link sharing the same content'() {
      const src = join(ROOT, 'hardlink-src.txt');
      const dst = join(ROOT, 'hardlink-dst.txt');
      writeFileSync(src, 'shared');
      linkSync(src, dst);
      eq(readFileSync(dst, 'utf-8'), 'shared');
      unlinkSync(dst);
    },

    'symlinkSync()/readlinkSync()/realpathSync()/lstatSync() work on a symlink'() {
      const target = join(ROOT, 'symlink-target.txt');
      const link = join(ROOT, 'symlink-link.txt');
      writeFileSync(target, 'target');
      symlinkSync(target, link);

      eq(readlinkSync(link), target);
      eq(realpathSync(link), realpathSync(target));
      assert(lstatSync(link).isSymbolicLink(), 'expected lstatSync() to report a symlink');
      assert(!statSync(link).isSymbolicLink(), 'expected statSync() to follow the symlink');
      eq(readFileSync(link, 'utf-8'), 'target');
    },

    'copyFileSync() duplicates file content'() {
      const src = join(ROOT, 'copy-src.txt');
      const dst = join(ROOT, 'copy-dst.txt');
      writeFileSync(src, 'copy me');
      copyFileSync(src, dst);
      eq(readFileSync(dst, 'utf-8'), 'copy me');
    },

    'cpSync() copies a single file'() {
      const src = join(ROOT, 'cp-src.txt');
      const dst = join(ROOT, 'cp-dst.txt');
      writeFileSync(src, 'cp me');
      cpSync(src, dst);
      eq(readFileSync(dst, 'utf-8'), 'cp me');
    },

    'cpSync() copies a directory tree recursively'() {
      const src = join(ROOT, 'cp-dir-src');
      const dst = join(ROOT, 'cp-dir-dst');
      mkdirSync(join(src, 'nested'), { recursive: true });
      writeFileSync(join(src, 'top.txt'), 'top');
      writeFileSync(join(src, 'nested', 'deep.txt'), 'deep');

      cpSync(src, dst, { recursive: true });

      eq(readFileSync(join(dst, 'top.txt'), 'utf-8'), 'top');
      eq(readFileSync(join(dst, 'nested', 'deep.txt'), 'utf-8'), 'deep');
    },

    'cpSync() without { recursive: true } refuses to copy a directory'() {
      const src = join(ROOT, 'cp-norecurse-src');
      mkdirSync(src);
      let threw = false;
      try {
        cpSync(src, join(ROOT, 'cp-norecurse-dst'));
      } catch(e) {
        threw = true;
      }
      assert(threw, 'expected cpSync() to throw for a directory without recursive: true');
    },

    /* --- existence, stat, mkdir, mkdtemp --- */

    'existsSync() reports true/false correctly'() {
      const file = join(ROOT, 'exists.txt');
      assert(!existsSync(file), 'should not exist yet');
      writeFileSync(file, 'x');
      assert(existsSync(file), 'should exist now');
    },

    'accessSync() succeeds for a readable/writable file and throws for a missing one'() {
      const file = join(ROOT, 'access.txt');
      writeFileSync(file, 'x');
      accessSync(file, constants.F_OK | constants.R_OK | constants.W_OK);

      let threw = false;
      try {
        accessSync(join(ROOT, 'no-such-file.txt'), constants.F_OK);
      } catch(e) {
        threw = true;
      }
      assert(threw, 'expected accessSync() to throw for a missing file');
    },

    'statSync() reports size, mode and type bits'() {
      const file = join(ROOT, 'stat.txt');
      writeFileSync(file, '0123456789');
      const st = new Stats(stat(file)[0]);
      assert(st.isFile(), 'expected isFile() to be true');
      assert(!st.isDirectory(), 'expected isDirectory() to be false');
      eq(st.size, 10);

      const real = statSync(file);
      eq(real.size, 10);
      assert(real.isFile(), 'expected statSync() result to report isFile()');
      assert(real.mtime instanceof Date, 'expected mtime to be a Date');
    },

    'mkdirSync() creates a single directory and rejects re-creating it'() {
      const dir = join(ROOT, 'mkdir-plain');
      mkdirSync(dir);
      assert(statSync(dir).isDirectory(), 'expected a directory');

      let threw = false;
      try {
        mkdirSync(dir);
      } catch(e) {
        threw = true;
      }
      assert(threw, 'expected re-creating an existing directory to throw');
    },

    'mkdirSync({ recursive: true }) creates intermediate directories and is idempotent'() {
      const dir = join(ROOT, 'mkdir-a', 'mkdir-b', 'mkdir-c');
      mkdirSync(dir, { recursive: true });
      assert(statSync(dir).isDirectory(), 'expected the deepest directory to exist');

      /* Idempotent: calling again must not throw. */
      mkdirSync(dir, { recursive: true });
    },

    'mkdtempSync() creates a fresh, existing, unique directory per call'() {
      const a = mkdtempSync(join(ROOT, 'tmp-'));
      const b = mkdtempSync(join(ROOT, 'tmp-'));
      assert(existsSync(a) && statSync(a).isDirectory(), 'expected a to be a directory');
      assert(existsSync(b) && statSync(b).isDirectory(), 'expected b to be a directory');
      assert(a !== b, 'expected two mkdtempSync() calls to produce distinct directories');
    },

    /* --- readdir / walk / opendir --- */

    'readdirSync() lists entries, excluding . and ..'() {
      const dir = join(ROOT, 'readdir-plain');
      mkdirSync(dir);
      writeFileSync(join(dir, 'one.txt'), '1');
      writeFileSync(join(dir, 'two.txt'), '2');

      const names = readdirSync(dir).slice().sort();
      eq(names.join(','), 'one.txt,two.txt');
    },

    'readdirSync({ withFileTypes: true }) yields Dirent objects'() {
      const dir = join(ROOT, 'readdir-dirent');
      mkdirSync(dir);
      mkdirSync(join(dir, 'sub'));
      writeFileSync(join(dir, 'file.txt'), 'x');

      const entries = readdirSync(dir, { withFileTypes: true });
      const file = entries.find(e => e.name === 'file.txt');
      const sub = entries.find(e => e.name === 'sub');
      assert(file.isFile(), 'expected file.txt to report isFile()');
      assert(sub.isDirectory(), 'expected sub to report isDirectory()');
    },

    'readdirSync({ recursive: true }) lists nested entries, excluding the root'() {
      const dir = join(ROOT, 'readdir-recursive');
      mkdirSync(join(dir, 'sub'), { recursive: true });
      writeFileSync(join(dir, 'top.txt'), 't');
      writeFileSync(join(dir, 'sub', 'deep.txt'), 'd');

      const names = readdirSync(dir, { recursive: true }).slice().sort();
      assert(names.includes('top.txt'), `expected top.txt in ${JSON.stringify(names)}`);
      assert(
        names.some(n => n.replace(/\\/g, '/') === 'sub/deep.txt'),
        `expected sub/deep.txt in ${JSON.stringify(names)}`,
      );
      assert(!names.includes('.'), 'recursive listing must exclude the root itself');
    },

    'walkSync() yields {path,name,isFile,isDirectory} for a tree'() {
      const dir = join(ROOT, 'walk');
      mkdirSync(join(dir, 'sub'), { recursive: true });
      writeFileSync(join(dir, 'a.txt'), 'a');
      writeFileSync(join(dir, 'sub', 'b.txt'), 'b');

      const entries = [...walkSync(dir)];
      const names = entries.map(e => e.name).sort();
      assert(names.includes('a.txt'), `expected a.txt in ${JSON.stringify(names)}`);
      assert(names.includes('b.txt'), `expected b.txt in ${JSON.stringify(names)}`);

      const fileEntry = entries.find(e => e.name === 'a.txt');
      assert(fileEntry.isFile, 'expected a.txt entry to report isFile');
      const dirEntry = entries.find(e => e.name === 'sub');
      assert(dirEntry.isDirectory, 'expected sub entry to report isDirectory');
    },

    'opendirSync()/Dir iterates entries and closeSync() ends it'() {
      const dir = join(ROOT, 'opendir');
      mkdirSync(dir);
      writeFileSync(join(dir, 'one.txt'), '1');
      writeFileSync(join(dir, 'two.txt'), '2');

      const d = opendirSync(dir);
      eq(d.path, dir);
      const names = [];
      for(const entry of d) names.push(entry.name);
      d.closeSync();

      eq(names.slice().sort().join(','), 'one.txt,two.txt');
    },

    /* --- rename / remove --- */

    'renameSync() moves a file'() {
      const src = join(ROOT, 'rename-src.txt');
      const dst = join(ROOT, 'rename-dst.txt');
      writeFileSync(src, 'move me');
      renameSync(src, dst);
      assert(!existsSync(src), 'source should be gone');
      eq(readFileSync(dst, 'utf-8'), 'move me');
    },

    'unlinkSync() removes a file'() {
      const file = join(ROOT, 'unlink.txt');
      writeFileSync(file, 'x');
      unlinkSync(file);
      assert(!existsSync(file), 'expected the file to be gone');
    },

    'rmdirSync() removes an empty directory and rejects a non-empty one'() {
      const empty = join(ROOT, 'rmdir-empty');
      mkdirSync(empty);
      rmdirSync(empty);
      assert(!existsSync(empty), 'expected the empty directory to be gone');

      const nonEmpty = join(ROOT, 'rmdir-nonempty');
      mkdirSync(nonEmpty);
      writeFileSync(join(nonEmpty, 'file.txt'), 'x');
      let threw = false;
      try {
        rmdirSync(nonEmpty);
      } catch(e) {
        threw = true;
      }
      assert(threw, 'expected rmdirSync() to throw for a non-empty directory');
    },

    'rmSync() removes a plain file'() {
      const file = join(ROOT, 'rm-file.txt');
      writeFileSync(file, 'x');
      rmSync(file);
      assert(!existsSync(file), 'expected the file to be gone');
    },

    'rmSync({ recursive: true }) removes a non-empty directory tree'() {
      const dir = join(ROOT, 'rm-tree');
      mkdirSync(join(dir, 'sub'), { recursive: true });
      writeFileSync(join(dir, 'top.txt'), 't');
      writeFileSync(join(dir, 'sub', 'deep.txt'), 'd');

      rmSync(dir, { recursive: true });
      assert(!existsSync(dir), 'expected the whole tree to be gone');
    },

    'rmSync({ force: true }) does not throw for a missing path'() {
      rmSync(join(ROOT, 'does-not-exist'), { force: true });
    },

    /* --- mode / ownership / timestamps / truncation --- */

    'chmodSync() changes the mode bits of a file'() {
      const file = join(ROOT, 'chmod.txt');
      writeFileSync(file, 'x');
      chmodSync(file, 0o640);
      eq(statSync(file).mode & 0o777, 0o640);
    },

    'chownSync() to the current uid/gid succeeds'() {
      const file = join(ROOT, 'chown.txt');
      writeFileSync(file, 'x');
      /* Only the current uid/gid is guaranteed permitted without root. */
      chownSync(file, getuid(), getgid());
    },

    'truncateSync() shrinks a file to the given length'() {
      const file = join(ROOT, 'truncate.txt');
      writeFileSync(file, '0123456789');
      truncateSync(file, 4);
      eq(readFileSync(file, 'utf-8'), '0123');
    },

    'utimesSync() updates mtime to the given Date'() {
      const file = join(ROOT, 'utimes.txt');
      writeFileSync(file, 'x');
      const when = new Date(Date.now() - 60_000);
      utimesSync(file, when, when);
      const st = statSync(file);
      assert(Math.abs(st.mtime.getTime() - when.getTime()) < 1000, `expected mtime near ${when}, got ${st.mtime}`);
    },

    /* --- temp files --- */

    'tmpfileSync() returns a usable, already-open temp file'() {
      const f = tmpfileSync();
      f.puts('temp');
      f.flush();
      f.seek(0, SEEK_SET);
      eq(f.readAsString(), 'temp');
      f.close();
    },

    'mkstempSync() creates and opens a real temp file, returning its fd'() {
      const template = join(ROOT, 'mkstemp-XXXXXX');
      const fd = mkstempSync(template);
      assert(typeof fd === 'number' && fd >= 0, `expected a valid fd, got ${fd}`);

      writeSync(fd, bufferFrom('x', 0, 1), 0, 1);
      const name = nameSync(fd);
      assert(existsSync(name), `expected ${name} to exist`);
      closeSync(fd);
    },

    'tempnamSync() returns a path in the requested directory'() {
      const name = tempnamSync(ROOT, 'pfx-');
      assert(name.startsWith(ROOT), `expected ${name} to start with ${ROOT}`);
    },

    /* --- flush --- */

    'flushSync() flushes a stdio handle and reports false for a plain fd'() {
      const file = join(ROOT, 'flush.txt');
      const f = fopenSync(file, 'w');
      f.puts('flushed');
      eq(flushSync(f), true);
      f.close();
      eq(readFileSync(file, 'utf-8'), 'flushed');

      eq(flushSync(42), undefined);
    },

    /* --- pipe-based async helpers: readerSync/readAllSync/readFullySync,
     * pipe/onRead/onWrite/waitRead/waitWrite --- */

    'pipe() returns a connected [read, write] fd pair'() {
      const [rd, wr] = pipe();
      writeSync(wr, bufferFrom('ping', 0, 4), 0, 4);
      closeSync(wr);

      const buf = new ArrayBuffer(4);
      const n = readSync(rd, buf, 0, 4);
      eq(n, 4);
      eq(bufferToString(buf, 0, n), 'ping');
      closeSync(rd);
    },

    'readerSync()/readAllSync() drain a pipe into chunks/a string'() {
      const [rd, wr] = pipe();
      writeSync(wr, bufferFrom('hello world', 0, 11), 0, 11);
      closeSync(wr);

      eq(readAllSync(rd, 4), 'hello world');
    },

    'readFullySync() reads exactly n bytes, even across short reads'() {
      const [rd, wr] = pipe();
      writeSync(wr, bufferFrom('abcdefgh', 0, 8), 0, 8);
      closeSync(wr);

      const buf = new ArrayBuffer(8);
      const result = readFullySync(rd, buf, 0, 8);
      eq(result, 8);
      eq(bufferToString(buf, 0, 8), 'abcdefgh');
      closeSync(rd);
    },

    async 'onRead()/waitRead() resolve once a pipe becomes readable'() {
      const [rd, wr] = pipe();

      const readable = waitRead(rd);
      writeSync(wr, bufferFrom('go', 0, 2), 0, 2);
      closeSync(wr);

      await readable;

      const buf = new ArrayBuffer(2);
      eq(readSync(rd, buf, 0, 2), 2);
      closeSync(rd);
    },

    async 'onWrite()/waitWrite() resolve once a pipe becomes writable'() {
      const [rd, wr] = pipe();

      await waitWrite(wr);
      const n = writeSync(wr, bufferFrom('ok', 0, 2), 0, 2);
      eq(n, 2);

      closeSync(wr);
      closeSync(rd);
    },

    /* --- createReadStream/createWriteStream --- */

    'createReadStream()/createWriteStream() open usable stdio handles'() {
      const file = join(ROOT, 'stream.txt');

      const w = createWriteStream(file);
      w.puts('streamed');
      w.flush();
      w.close();

      const r = createReadStream(file);
      eq(r.readAsString(), 'streamed');
      r.close();
    },

    /* --- inotify_event --- */

    'inotify_event can be constructed from a plain object'() {
      const ev = new inotify_event({ wd: 1, mask: 0, cookie: 0, len: 0 });
      assert(ev instanceof ArrayBuffer, 'expected inotify_event to extend ArrayBuffer');
    },

    async 'writev()/readv() call back with the count and the buffers'() {
      const file = join(ROOT, 'rwv-cb.bin');
      const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_TRUNC, 0o644);
      const views = [bufferFrom('ab', 0, 2), bufferFrom('cd', 0, 2)];

      const [err, n, bufs] = await new Promise(res => writev(fd, views, (...a) => res(a)));
      eq(err, null);
      eq(n, 4);
      assert(bufs === views);

      const a = new Uint8Array(3);
      const r = await new Promise(res => readv(fd, [a], 1, (...x) => res(x)));
      eq(r[1], 3);
      eq(bufferToString(a.buffer, 0, 3), 'bcd');

      const bad = await new Promise(res => writev(9999, views, e => res(e)));
      assert(bad instanceof Error);
      closeSync(fd);
    },

    'writevSync() writes more than IOV_MAX buffers, readvSync() fills the first IOV_MAX as node'() {
      const file = join(ROOT, 'rwv-many.bin');
      const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_TRUNC, 0o644);
      const views = Array.from({ length: 2500 }, (_, i) => new Uint8Array([i & 255, i >> 8]));
      eq(writevSync(fd, views), 5000);
      eq(fstatSync(fd).size, 5000);

      const back = Array.from({ length: 3000 }, () => new Uint8Array(2));
      eq(readvSync(fd, back, 0), 2048);
      eq(back[1023][0], 255);
      eq(back[1023][1], 3);
      closeSync(fd);
    },
  });
} finally {
  try {
    chdir(ROOT.slice(0, ROOT.lastIndexOf('/')) || '/');
  } catch(e) {}
  rmrf(ROOT);
}
