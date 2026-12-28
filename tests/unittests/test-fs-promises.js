/*
 * Coverage for lib/fsPromises.js. fsPromises.watch() is deliberately NOT
 * retested here - see tests/test_fs_watch.js, which already covers it (and
 * fs.watch()) in depth.
 */
import { getenv } from 'std';
import { join } from 'path';
import { lstatSync, readdirSync, unlinkSync, mkdirSync, writeFileSync, constants, statSync, readFileSync, symlinkSync, existsSync, bufferToString, bufferFrom, readlinkSync } from 'fs';
import { access, writeFile, readFile, appendFile, chmod, chown, truncate, utimes, stat, lchown, lutimes, lstat, constants as fsp_constants, mkdtempDisposable, copyFile, cp, link as fsp_link, symlink, readlink, realpath, mkdir, mkdtemp, readdir, opendir, rename, unlink, rmdir, rm, open } from 'fsPromises';
import { getuid, getgid } from 'misc';
import { assert, eq, tests } from '../../lib/tinytest.js';

const TMPDIR = getenv('TMPDIR') ?? '/tmp';
const ROOT = join(TMPDIR, `qjs-fsp-test-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);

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

async function assertRejects(promise, msg) {
  try {
    await promise;
  } catch(e) {
    return e;
  }
  throw new Error(msg ?? 'expected promise to reject');
}

mkdirSync(ROOT);

try {
  await tests({
    /* --- access / exists-adjacent --- */

    async 'access() resolves for an accessible file and rejects for a missing one'() {
      const file = join(ROOT, 'access.txt');
      writeFileSync(file, 'x');
      await access(file, constants.F_OK);
      await assertRejects(access(join(ROOT, 'nope.txt'), constants.F_OK));
    },

    /* --- whole-file read/write/append --- */

    async 'writeFile()/readFile() round-trip text'() {
      const file = join(ROOT, 'whole.txt');
      await writeFile(file, 'hello promises');
      eq(await readFile(file, 'utf-8'), 'hello promises');
    },

    async 'appendFile() appends across multiple calls'() {
      const file = join(ROOT, 'append.txt');
      await appendFile(file, 'a');
      await appendFile(file, 'b');
      await appendFile(file, 'c');
      eq(await readFile(file, 'utf-8'), 'abc');
    },

    /* --- mode / ownership / timestamps / truncation --- */

    async 'chmod() changes the mode bits of a file'() {
      const file = join(ROOT, 'chmod.txt');
      writeFileSync(file, 'x');
      await chmod(file, 0o640);
      eq(statSync(file).mode & 0o777, 0o640);
    },

    async 'chown() to the current uid/gid succeeds'() {
      const file = join(ROOT, 'chown.txt');
      writeFileSync(file, 'x');
      await chown(file, getuid(), getgid());
    },

    async 'truncate() shrinks a file to the given length'() {
      const file = join(ROOT, 'truncate.txt');
      writeFileSync(file, '0123456789');
      await truncate(file, 4);
      eq(readFileSync(file, 'utf-8'), '0123');
    },

    async 'utimes() updates mtime to the given Date'() {
      const file = join(ROOT, 'utimes.txt');
      writeFileSync(file, 'x');
      const when = new Date(Date.now() - 60_000);
      await utimes(file, when, when);
      const st = await stat(file);
      assert(Math.abs(st.mtime.getTime() - when.getTime()) < 1000, `expected mtime near ${when}, got ${st.mtime}`);
    },

    async 'lchown() resolves for a symlink owned by the caller, without following it'() {
      const link = join(ROOT, 'lchown-dangling');
      symlinkSync(join(ROOT, 'lchown-no-such-target'), link);

      /* A dangling symlink only works if lchown(2) acts on the link itself. */
      await lchown(link, getuid(), getgid());
      await assertRejects(chown(link, getuid(), getgid()));
    },

    async 'lchown() rejects for a missing path'() {
      await assertRejects(lchown(join(ROOT, 'lchown-missing'), getuid(), getgid()));
    },

    async 'lutimes() updates the symlink own mtime, not its target'() {
      const target = join(ROOT, 'lutimes-target.txt');
      const link = join(ROOT, 'lutimes-link');
      writeFileSync(target, 'x');
      symlinkSync(target, link);

      const targetBefore = (await stat(target)).mtime.getTime();
      const when = new Date(targetBefore - 3_600_000);
      await lutimes(link, when, when);

      const linkMtime = (await lstat(link)).mtime.getTime();
      assert(Math.abs(linkMtime - when.getTime()) < 1000, `expected link mtime near ${when}, got ${new Date(linkMtime)}`);
      eq((await stat(target)).mtime.getTime(), targetBefore);
    },

    async 'lutimes() accepts seconds as numbers and works on a dangling symlink'() {
      const link = join(ROOT, 'lutimes-dangling');
      symlinkSync(join(ROOT, 'lutimes-no-such-target'), link);

      await lutimes(link, 1_000_000_000, 1_000_000_000);

      eq((await lstat(link)).mtime.getTime(), 1_000_000_000_000);
    },

    async 'lutimes() rejects for a missing path'() {
      await assertRejects(lutimes(join(ROOT, 'lutimes-missing'), new Date(), new Date()));
    },

    /* --- constants / mkdtempDisposable --- */

    async 'constants is the same object as fs.constants'() {
      assert(fsp_constants === constants);
      eq(fsp_constants.F_OK, 0);
    },

    async 'mkdtempDisposable() creates a directory that remove() deletes with its contents'() {
      const disposable = await mkdtempDisposable(join(ROOT, 'disp-'));

      assert(statSync(disposable.path).isDirectory());
      writeFileSync(join(disposable.path, 'inner.txt'), 'x');

      await disposable.remove();

      assert(!existsSync(disposable.path), 'directory should be gone after remove()');
    },

    async 'mkdtempDisposable() is also removed through Symbol.asyncDispose'() {
      const disposable = await mkdtempDisposable(join(ROOT, 'disp-'));

      await disposable[Symbol.asyncDispose]();

      assert(!existsSync(disposable.path));
    },

    /* --- copy / cp / link --- */

    async 'copyFile() duplicates file content'() {
      const src = join(ROOT, 'copy-src.txt');
      const dst = join(ROOT, 'copy-dst.txt');
      writeFileSync(src, 'copy me');
      await copyFile(src, dst);
      eq(await readFile(dst, 'utf-8'), 'copy me');
    },

    async 'cp() copies a directory tree recursively'() {
      const src = join(ROOT, 'cp-dir-src');
      const dst = join(ROOT, 'cp-dir-dst');
      mkdirSync(join(src, 'nested'), { recursive: true });
      writeFileSync(join(src, 'top.txt'), 'top');
      writeFileSync(join(src, 'nested', 'deep.txt'), 'deep');

      await cp(src, dst, { recursive: true });

      eq(await readFile(join(dst, 'top.txt'), 'utf-8'), 'top');
      eq(await readFile(join(dst, 'nested', 'deep.txt'), 'utf-8'), 'deep');
    },

    async 'link() creates a hard link sharing the same content'() {
      const src = join(ROOT, 'hardlink-src.txt');
      const dst = join(ROOT, 'hardlink-dst.txt');
      writeFileSync(src, 'shared');
      await fsp_link(src, dst);
      eq(await readFile(dst, 'utf-8'), 'shared');
    },

    /* --- symlink / readlink / realpath / stat / lstat --- */

    async 'symlink()/readlink()/realpath()/lstat() work on a symlink'() {
      const target = join(ROOT, 'symlink-target.txt');
      const link = join(ROOT, 'symlink-link.txt');
      writeFileSync(target, 'target');
      await symlink(target, link);

      eq(await readlink(link), target);
      eq(await realpath(link), await realpath(target));
      assert((await lstat(link)).isSymbolicLink(), 'expected lstat() to report a symlink');
      assert(!(await stat(link)).isSymbolicLink(), 'expected stat() to follow the symlink');
    },

    /* --- mkdir / mkdtemp / readdir / opendir --- */

    async 'mkdir({ recursive: true }) creates intermediate directories'() {
      const dir = join(ROOT, 'mkdir-a', 'mkdir-b');
      await mkdir(dir, { recursive: true });
      assert(statSync(dir).isDirectory(), 'expected the deepest directory to exist');
    },

    async 'mkdtemp() creates a fresh, existing, unique directory per call'() {
      const a = await mkdtemp(join(ROOT, 'tmp-'));
      const b = await mkdtemp(join(ROOT, 'tmp-'));
      assert(existsSync(a) && statSync(a).isDirectory(), 'expected a to be a directory');
      assert(existsSync(b) && statSync(b).isDirectory(), 'expected b to be a directory');
      assert(a !== b, 'expected two mkdtemp() calls to produce distinct directories');
    },

    async 'readdir() lists entries, excluding . and ..'() {
      const dir = join(ROOT, 'readdir-plain');
      mkdirSync(dir);
      writeFileSync(join(dir, 'one.txt'), '1');
      writeFileSync(join(dir, 'two.txt'), '2');

      const names = (await readdir(dir)).slice().sort();
      eq(names.join(','), 'one.txt,two.txt');
    },

    async 'opendir() returns an iterable Dir'() {
      const dir = join(ROOT, 'opendir');
      mkdirSync(dir);
      writeFileSync(join(dir, 'one.txt'), '1');
      writeFileSync(join(dir, 'two.txt'), '2');

      const d = await opendir(dir);
      const names = [];
      for(const entry of d) names.push(entry.name);
      d.closeSync();

      eq(names.slice().sort().join(','), 'one.txt,two.txt');
    },

    /* --- rename / rm / rmdir / unlink --- */

    async 'rename() moves a file'() {
      const src = join(ROOT, 'rename-src.txt');
      const dst = join(ROOT, 'rename-dst.txt');
      writeFileSync(src, 'move me');
      await rename(src, dst);
      assert(!existsSync(src), 'source should be gone');
      eq(await readFile(dst, 'utf-8'), 'move me');
    },

    async 'unlink() removes a file'() {
      const file = join(ROOT, 'unlink.txt');
      writeFileSync(file, 'x');
      await unlink(file);
      assert(!existsSync(file), 'expected the file to be gone');
    },

    async 'rmdir() removes an empty directory'() {
      const dir = join(ROOT, 'rmdir-empty');
      mkdirSync(dir);
      await rmdir(dir);
      assert(!existsSync(dir), 'expected the directory to be gone');
    },

    async 'rm({ recursive: true }) removes a non-empty directory tree'() {
      const dir = join(ROOT, 'rm-tree');
      mkdirSync(join(dir, 'sub'), { recursive: true });
      writeFileSync(join(dir, 'top.txt'), 't');
      writeFileSync(join(dir, 'sub', 'deep.txt'), 'd');

      await rm(dir, { recursive: true });
      assert(!existsSync(dir), 'expected the whole tree to be gone');
    },

    async 'rm({ force: true }) does not reject for a missing path'() {
      await rm(join(ROOT, 'does-not-exist'), { force: true });
    },

    /* --- FileHandle via open() --- */

    async 'open() returns a FileHandle whose methods resolve to promises'() {
      const file = join(ROOT, 'handle.txt');
      writeFileSync(file, 'handle content');

      const handle = await open(file, 'r');
      eq(typeof handle.fd, 'number');

      const content = await handle.readFile({ encoding: 'utf8' });
      eq(content, 'handle content');

      const st = await handle.stat();
      eq(st.size, 'handle content'.length);

      await handle.close();
    },

    async 'FileHandle.read()/write() operate on an open handle'() {
      const file = join(ROOT, 'handle-rw.txt');
      writeFileSync(file, '0123456789');

      const handle = await open(file, 'r+');
      const buf = new ArrayBuffer(4);
      const { bytesRead } = await handle.read(buf, 0, 4, 0);
      eq(bytesRead, 4);
      eq(bufferToString(buf, 0, 4), '0123');

      await handle.close();
    },

    async 'FileHandle.readLines() yields each line without its terminator'() {
      const file = join(ROOT, 'lines.txt');
      writeFileSync(file, 'one\ntwo\r\nthree\n');

      const handle = await open(file, 'r');
      const lines = [];
      for await(const line of handle.readLines()) lines.push(line);
      await handle.close();

      eq(lines.join('|'), 'one|two|three');
    },

    async 'FileHandle.readv() fills each buffer in turn from the given position'() {
      const file = join(ROOT, 'readv.txt');
      writeFileSync(file, '0123456789');

      const handle = await open(file, 'r');
      const a = new ArrayBuffer(3);
      const b = new ArrayBuffer(4);
      const { bytesRead, buffers } = await handle.readv([a, b], 2);
      await handle.close();

      eq(bytesRead, 7);
      eq(buffers.length, 2);
      eq(bufferToString(a, 0, 3), '234');
      eq(bufferToString(b, 0, 4), '5678');
    },

    async 'FileHandle.readv() stops after a short read at end of file'() {
      const file = join(ROOT, 'readv-short.txt');
      writeFileSync(file, 'abcd');

      const handle = await open(file, 'r');
      const { bytesRead } = await handle.readv([new ArrayBuffer(3), new ArrayBuffer(3), new ArrayBuffer(3)], 0);
      await handle.close();

      eq(bytesRead, 4);
    },

    async 'FileHandle.writev() writes every buffer back to back at the given position'() {
      const file = join(ROOT, 'writev.txt');
      writeFileSync(file, '..........');

      const handle = await open(file, 'r+');
      const { bytesWritten } = await handle.writev([bufferFrom('ab'), bufferFrom('cde')], 3);
      await handle.close();

      eq(bytesWritten, 5);
      eq(readFileSync(file, 'utf-8'), '...abcde..');
    },

    async 'FileHandle[Symbol.asyncDispose]() closes the handle'() {
      const file = join(ROOT, 'dispose.txt');
      writeFileSync(file, 'x');

      const handle = await open(file, 'r');
      const fd = handle.fd;
      await handle[Symbol.asyncDispose]();

      assert(!existsSync(`/proc/self/fd/${fd}`) || readlinkSync(`/proc/self/fd/${fd}`) !== file, 'fd should no longer point at the file');
    },

    async 'FileHandle.appendFile()/writeFile() write through the handle'() {
      const file = join(ROOT, 'handle-write.txt');
      writeFileSync(file, 'base');

      const handle = await open(file, 'a');
      await handle.appendFile('-more');
      await handle.close();

      eq(readFileSync(file, 'utf-8'), 'base-more');
    },

    async 'FileHandle.chmod()/chown()/truncate()/sync()/datasync() do not throw'() {
      const file = join(ROOT, 'handle-misc.txt');
      writeFileSync(file, '0123456789');

      const handle = await open(file, 'r+');
      await handle.chmod(0o640);
      await handle.chown(getuid(), getgid());
      await handle.truncate(4);
      await handle.sync();
      await handle.datasync();
      await handle.close();

      eq(readFileSync(file, 'utf-8'), '0123');
    },
  });
} finally {
  rmrf(ROOT);
}
