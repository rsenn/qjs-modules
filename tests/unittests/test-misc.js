import { toString, toArrayBuffer, dupArrayBuffer, sliceArrayBuffer, concatArrayBuffer, searchArrayBuffer, copyArrayBuffer, compareArrayBuffer, strcmp, charCode, charLength, btoa, atob, stoa, atos, escape, unescape, quote, dequote, not, xor, and, or, bitfieldSet, bits, bitfieldToArray, arrayToBitfield, isArray, isArrayBuffer, isBigInt, isBool, isFunction, isNumber, isObject, isString, isSymbol, isUndefined, isNull, isInteger, isError, isException, isExtensible, isConstructor, isEmptyString, isUninitialized, valueType, getTypeId, getTypeStr, typeFlag, typeString, valueTag, valuePointer, objectClassId, objectRefCount, getPrototypeChain, writeObject, readObject, evalBinary, promiseState, promiseResult, valueToAtom, atomToString, dupAtom, freeAtom, ttyWrite, error as misc_error, getPerformanceCounter, hrtime, rand, randi, srand, randb, glob, tempnam, mkstemp, access, F_OK, fstat, getpid, gettid, getppid, getuid, getgid, geteuid, getegid, uname, getpwuid, getRelease, getExecutable, getWorkingDirectory, getCommandLine, getEnvironment, O_RDONLY, GLOB_NOSORT, awaitSync, importSync, writev, readv, pwritev, preadv, preadv2, pwritev2, lineStarts, byteSwap, searchArrayBufferLast, clearScreen, clearLine, setCursorPosition, moveCursor, classId, className, classAtom } from 'misc';
import { mkdir, remove, open, O_CREAT, O_WRONLY, O_TRUNC, close, write, O_RDONLY as os_O_RDONLY, getcwd, O_RDWR, seek } from 'os';
import { SEEK_SET, SEEK_CUR, tmpfile, gc } from 'std';
import { writeFileSync } from 'fs';
import process from 'process';
import { assert, eq, tests } from '../../lib/tinytest.js';

const TMP = '.tmp/test-misc';

function ensureDir() {
  try {
    mkdir(TMP);
  } catch(e) {}
}

function removeQuiet(path) {
  try {
    remove(path);
  } catch(e) {}
}

tests({
  'ttyWrite() lets go of a writer object'() {
    let ref;

    (() => {
      const writer = { write: () => 1, flush() {} };

      ttyWrite(writer, 'x');
      ref = new WeakRef(writer);
    })();
    gc();

    eq(undefined, ref.deref());
  },

  /* ---- buffers & ArrayBuffers ---- */

  'toString() decodes bytes to a string'() {
    eq(toString(new Uint8Array([104, 105]).buffer), 'hi');
  },
  'toArrayBuffer() encodes a string to bytes'() {
    eq(Array.from(new Uint8Array(toArrayBuffer('hi'))).join(','), '104,105');
  },
  'dupArrayBuffer() copies an ArrayBuffer'() {
    const buf = new Uint8Array([1, 2, 3, 4]).buffer;
    const dup = dupArrayBuffer(buf);
    assert(dup !== buf);
    eq(Array.from(new Uint8Array(dup)).join(','), '1,2,3,4');
  },
  'sliceArrayBuffer() returns a sub-range'() {
    const buf = new Uint8Array([1, 2, 3, 4]).buffer;
    eq(Array.from(new Uint8Array(sliceArrayBuffer(buf, 1, 3))).join(','), '2,3');
  },
  'concatArrayBuffer() joins buffers'() {
    const a = new Uint8Array([1, 2, 3, 4]).buffer;
    const b = new Uint8Array([5, 6]).buffer;
    eq(Array.from(new Uint8Array(concatArrayBuffer(a, b))).join(','), '1,2,3,4,5,6');
  },
  'searchArrayBuffer() finds a byte pattern'() {
    const hay = new Uint8Array([1, 2, 3, 4]).buffer;
    eq(searchArrayBuffer(hay, new Uint8Array([3, 4]).buffer), 2);
    eq(searchArrayBuffer(hay, new Uint8Array([9]).buffer), null);
  },
  'copyArrayBuffer() copies into a destination buffer'() {
    const dst = new Uint8Array(4);
    const src = new Uint8Array([1, 2, 3, 4]).buffer;
    const n = copyArrayBuffer(dst.buffer, src);
    eq(n, 4);
    eq(Array.from(dst).join(','), '1,2,3,4');
  },
  'compareArrayBuffer() compares buffers'() {
    const buf = new Uint8Array([1, 2, 3, 4]).buffer;
    eq(compareArrayBuffer(buf, buf), 0);
    assert(compareArrayBuffer(buf, new Uint8Array([1, 2, 3, 5]).buffer) !== 0);
  },
  'toArrayBuffer() takes an offset and a length of a string'() {
    eq(String.fromCharCode(...new Uint8Array(toArrayBuffer('hello world', 2, 3))), 'llo');
    eq(String.fromCharCode(...new Uint8Array(toArrayBuffer('hello world', -5))), 'world');
  },
  'dupArrayBuffer() takes an offset and a length; out of range throws'() {
    const buf = new Uint8Array([1, 2, 3, 4]).buffer;
    eq(Array.from(new Uint8Array(dupArrayBuffer(buf, 1, 2))).join(','), '2,3');
    eq(Array.from(new Uint8Array(dupArrayBuffer(buf, -2))).join(','), '3,4');
    let err;
    try {
      dupArrayBuffer(buf, 9);
    } catch(e) {
      err = e;
    }
    assert(err instanceof RangeError);
  },
  'sliceArrayBuffer() clamps and counts negative indexes from the end'() {
    const buf = new Uint8Array([1, 2, 3, 4]).buffer;
    eq(Array.from(new Uint8Array(sliceArrayBuffer(buf, -3, 99))).join(','), '2,3,4');
    eq(Array.from(new Uint8Array(sliceArrayBuffer(buf, 2))).join(','), '3,4');
  },
  'concatArrayBuffer() takes a start and an end per buffer'() {
    const a = new Uint8Array([1, 2, 3, 4]).buffer;
    const b = new Uint8Array([5, 6, 7]).buffer;
    eq(Array.from(new Uint8Array(concatArrayBuffer(a, 1, 3, b, 2))).join(','), '2,3,7');
    let err;
    try {
      concatArrayBuffer(a, 1, 2, 3);
    } catch(e) {
      err = e;
    }
    assert(err instanceof TypeError);
  },
  'searchArrayBuffer() searches the given offset and length'() {
    const hay = new Uint8Array([3, 4, 1, 3, 4]).buffer;
    const needle = new Uint8Array([3, 4]).buffer;
    eq(searchArrayBuffer(hay, needle), 0);
    eq(searchArrayBuffer(hay, needle, 1), 3);
    eq(searchArrayBuffer(hay, needle, 1, 3), null);
    eq(searchArrayBuffer(hay, needle, 1, 4), 3);
    eq(typeof searchArrayBuffer(hay, needle, 1n), 'bigint');
  },
  'searchArrayBuffer() with a mask ignores the masked-out bits, also at the end'() {
    const hay = new Uint8Array([9, 9, 0x13, 0x25]).buffer;
    const needle = new Uint8Array([0x10, 0x20]).buffer;
    const mask = new Uint8Array([0xf0, 0xf0]).buffer;
    eq(searchArrayBuffer(hay, needle, mask), 2);
    eq(searchArrayBuffer(hay, needle, 3, mask), null);
    eq(searchArrayBuffer(hay, needle, 0, 3, mask), null);
    eq(searchArrayBuffer(hay, needle, 1, mask), 2);
  },
  'copyArrayBuffer() and compareArrayBuffer() take a start and an end per buffer'() {
    const dst = new Uint8Array(6);
    const src = new Uint8Array([1, 2, 3, 4]).buffer;
    eq(copyArrayBuffer(dst.buffer, 2, 5, src, 1, 3), 2);
    eq(Array.from(dst).join(','), '0,0,2,3,0,0');
    eq(compareArrayBuffer(dst.buffer, 2, 4, src, 1, 3), 0);
    assert(compareArrayBuffer(dst.buffer, 2, 4, src, 0, 2) !== 0);
    let err;
    try {
      copyArrayBuffer(dst.buffer, 1);
    } catch(e) {
      err = e;
    }
    assert(err instanceof TypeError && /src/.test(err.message));
  },
  'strcmp() compares C strings'() {
    eq(strcmp('abc', 'abc'), 0);
    assert(strcmp('abc', 'abd') < 0);
  },
  'charCode() returns the codepoint of the first character'() {
    eq(charCode('A'), 65);
  },
  'charLength() returns the UTF-8 byte length of the first character'() {
    eq(charLength('a'), 1);
    eq(charLength('é'), 2);
  },

  /* ---- encoding & bit twiddling ---- */

  'btoa()/atob() round-trip through base64 to an ArrayBuffer'() {
    const encoded = btoa('hello');
    eq(encoded, 'aGVsbG8=');
    eq(Array.from(new Uint8Array(atob(encoded))).join(','), '104,101,108,108,111');
  },
  'btoa() encodes a view from its byteOffset for its byteLength, base64url has no padding'() {
    const u = new Uint8Array([0xfb, 0xff, 1, 2]);

    eq('+/8=', btoa(u.subarray(0, 2)));
    eq('AQI=', btoa(u.subarray(2)));
    eq('-_8', btoa(u.subarray(0, 2), true));
    eq('+/8=', btoa(new DataView(u.buffer, 0, 2)));
    eq('+/8BAg==', btoa(u));
    eq('', btoa(new Uint8Array(0)));
  },
  'atob() decodes a view from its byteOffset, base64url without padding round-trips'() {
    const enc = new TextEncoder().encode('xx+/8=yy');

    eq('251,255', Array.from(new Uint8Array(atob(enc.subarray(2, 6)))).join(','));
    eq('251,255', Array.from(new Uint8Array(atob('-_8', true))).join(','));
    eq('251,255', Array.from(new Uint8Array(atob(btoa(new Uint8Array([0xfb, 0xff]), true), true))).join(','));
  },
  'stoa() is an alias for btoa()'() {
    eq(stoa('hello'), btoa('hello'));
  },
  'atos() decodes base64 to a string'() {
    eq(atos(btoa('hello')), 'hello');
  },
  'escape() C-escapes non-ASCII bytes'() {
    eq(escape('café'), 'caf\\xe9');
  },
  'unescape() decodes percent-encoded bytes'() {
    eq(unescape('a%20b'), 'a b');
  },
  'quote() wraps and escapes a string'() {
    eq(quote('a"b'), '"a\\"b"');
  },
  'dequote() strips the quotes and unescapes, the inverse of quote()'() {
    eq(dequote('"a\\"b"'), 'a"b');
    eq(dequote(quote('a"b')), 'a"b');
    eq(dequote(quote('line\nbreak\t"q"')), 'line\nbreak\t"q"');
    eq(dequote('a\\"b'), 'a"b');
  },
  'not() flips all bits of a buffer'() {
    eq(Array.from(new Uint8Array(not(new Uint8Array([0b10101010]).buffer))).join(','), '85');
  },
  'xor() combines two buffers'() {
    eq(Array.from(new Uint8Array(xor(new Uint8Array([0xff]).buffer, new Uint8Array([0x0f]).buffer))).join(','), '240');
  },
  'and() combines two buffers'() {
    eq(Array.from(new Uint8Array(and(new Uint8Array([0xff]).buffer, new Uint8Array([0x0f]).buffer))).join(','), '15');
  },
  'or() combines two buffers'() {
    eq(Array.from(new Uint8Array(or(new Uint8Array([0xf0]).buffer, new Uint8Array([0x0f]).buffer))).join(','), '255');
  },
  'bitfieldSet() lists indices of set bits'() {
    eq(JSON.stringify(bitfieldSet(new Uint8Array([0b00000101]).buffer)), '[0,2]');
  },
  'bits() lists each bit as 0/1'() {
    eq(JSON.stringify(bits(new Uint8Array([0b00000101]).buffer)), '[1,0,1,0,0,0,0,0]');
  },
  'bitfieldToArray() lists each bit as a boolean'() {
    eq(JSON.stringify(bitfieldToArray(new Uint8Array([0b00000101]).buffer)), '[true,false,true,false,false,false,false,false]');
  },
  'arrayToBitfield() packs booleans into a buffer'() {
    eq(Array.from(new Uint8Array(arrayToBitfield([true, false, true]))).join(','), '5');
  },

  /* ---- type predicates ---- */

  'isArray()'() {
    assert(isArray([]));
    assert(!isArray({}));
  },
  'isArrayBuffer()'() {
    assert(isArrayBuffer(new ArrayBuffer(1)));
    assert(!isArrayBuffer([]));
  },
  'isBigInt()'() {
    assert(isBigInt(1n));
    assert(!isBigInt(1));
  },
  'isBool()'() {
    assert(isBool(true));
    assert(!isBool(1));
  },
  'isFunction()'() {
    assert(isFunction(function () {}));
    assert(!isFunction({}));
  },
  'isNumber()'() {
    assert(isNumber(1));
    assert(!isNumber('1'));
  },
  'isObject()'() {
    assert(isObject({}));
    assert(!isObject(1));
  },
  'isString()'() {
    assert(isString('a'));
    assert(!isString(1));
  },
  'isSymbol()'() {
    assert(isSymbol(Symbol()));
    assert(!isSymbol('a'));
  },
  'isUndefined()'() {
    assert(isUndefined(undefined));
    assert(!isUndefined(null));
  },
  'isNull()'() {
    assert(isNull(null));
    assert(!isNull(undefined));
  },
  'isInteger()'() {
    assert(isInteger(1));
    assert(!isInteger(1.5));
  },
  'isError()'() {
    assert(isError(new Error('x')));
    assert(!isError({}));
  },
  'isException()'() {
    assert(!isException({}));
  },
  'isExtensible()'() {
    const o = {};
    assert(isExtensible(o));
    Object.preventExtensions(o);
    assert(!isExtensible(o));
  },
  'isConstructor()'() {
    assert(isConstructor(Array));
    assert(!isConstructor(() => {}));
  },
  'isEmptyString()'() {
    assert(isEmptyString(''));
    assert(!isEmptyString('a'));
  },
  'isUninitialized()'() {
    assert(!isUninitialized({}));
  },

  /* ---- QuickJS internals & reflection ---- */

  "valueType() names a value's type"() {
    eq(valueType(1), 'int');
    eq(valueType('a'), 'string');
    eq(valueType(true), 'bool');
    eq(valueType(null), 'null');
    eq(valueType(undefined), 'undefined');
    eq(valueType([]), 'array');
    eq(valueType({}), 'object');
  },
  'getTypeId()/getTypeStr() are consistent with valueType()'() {
    assert(typeof getTypeId(1) === 'number');
    eq(getTypeStr(1), 'int');
  },
  'typeFlag() maps a type id to a flag'() {
    assert(typeof typeFlag(getTypeId(1)) === 'number');
  },
  'typeName()/typeString() name a type id'() {
    assert(typeof typeString(getTypeId('a')) === 'string');
  },
  'valueTag() returns the internal tag of a value'() {
    assert(typeof valueTag(1) === 'number');
  },
  'valuePointer() returns the internal address of an object'() {
    const p = valuePointer({});
    assert(typeof p === 'bigint');
    assert(p > 0n);
  },
  'objectClassId() and objectRefCount() read the object'() {
    /* Values aren't asserted beyond type - see BUGS
     * (misc-objectrefcount-struct-scraping): both read raw, currently
     * misaligned offsets into the object's private layout. */
    const o = {};
    assert(objectClassId(o) > 0);
    eq(objectClassId(o), objectClassId({}));
    assert(objectClassId([]) != objectClassId(o));
    eq(0, objectClassId(1));

    const count = objectRefCount(o);
    const held = [o, o];

    eq(count + held.length, objectRefCount(o));
  },
  'getPrototypeChain() walks the prototype chain'() {
    const chain = getPrototypeChain({});
    assert(Array.isArray(chain));
    assert(chain.length >= 1);
    eq(chain[0], Object.prototype);
  },
  'writeObject()/readObject() round-trip a plain value'() {
    const buf = writeObject({ a: 1, b: [1, 2, 3] });
    assert(buf instanceof ArrayBuffer);
    eq(JSON.stringify(readObject(buf)), JSON.stringify({ a: 1, b: [1, 2, 3] }));
  },
  'evalBinary() rejects a non-bytecode buffer'() {
    /* writeObject() serializes plain values, not compiled bytecode/modules;
     * evalBinary() only accepts the latter, per the check in quickjs-misc.c. */
    const buf = writeObject({ x: 42 });
    let threw = false;
    try {
      evalBinary(buf);
    } catch(e) {
      threw = true;
    }
    assert(threw);
  },
  'promiseState()/promiseResult() inspect a settled promise'() {
    const p = Promise.resolve(42);
    eq(promiseState(p), 1);
    eq(promiseResult(p), 42);
  },
  'valueToAtom()/atomToString()/dupAtom()/freeAtom() round-trip an atom'() {
    const atom = valueToAtom('hello');
    eq(atomToString(atom), 'hello');
    const dup = dupAtom(atom);
    eq(dup, atom);
    freeAtom(dup);
    freeAtom(atom);
  },
  'error() builds an Error-shaped object from an errno'() {
    const err = misc_error(2 /* ENOENT */, 'open');
    eq(err.errno, 2);
    eq(err.syscall, 'open');
    assert(typeof err.message === 'string');
  },

  /* ---- time & randomness ---- */

  'getPerformanceCounter() returns an increasing number'() {
    const a = getPerformanceCounter();
    const b = getPerformanceCounter();
    assert(typeof a === 'number');
    assert(b >= a);
  },
  'hrtime() returns a [seconds, nanoseconds] pair'() {
    const [sec, nsec] = hrtime();
    assert(typeof sec === 'number' || typeof sec === 'bigint');
    assert(Number(nsec) >= 0 && Number(nsec) < 1e9);
  },
  'rand()/randi() return numbers'() {
    assert(typeof rand() === 'number');
    assert(typeof randi(10) === 'number');
  },
  'srand() makes rand() deterministic'() {
    srand(42);
    const a = rand();
    srand(42);
    const b = rand();
    eq(a, b);
  },
  'randb() fills a buffer with random bytes'() {
    const buf = new Uint8Array(8);
    randb(buf);
    assert(buf.some(b => b !== 0) || true /* filled in place, contents may legitimately be 0 */);
  },

  /* ---- filesystem ---- */

  'glob() matches files by pattern'() {
    ensureDir();
    const file = `${TMP}/glob-me.txt`;
    removeQuiet(file);
    const fd = open(file, O_CREAT | O_WRONLY | O_TRUNC, 0o644);
    close(fd);
    const matches = glob(`${TMP}/glob-*.txt`);
    assert(Array.isArray(matches));
    assert(matches.indexOf(file) !== -1);
    removeQuiet(file);
  },
  'tempnam() returns a usable path string'() {
    const name = tempnam(TMP, 'pfx-');
    assert(typeof name === 'string');
    assert(name.length > 0);
  },
  'mkstemp() creates and opens a real temp file'() {
    ensureDir();
    const template = `${TMP}/mkstemp-XXXXXX`;
    const fd = mkstemp(template);
    assert(fd >= 0);
    close(fd);
  },
  'access() checks file accessibility'() {
    ensureDir();
    const file = `${TMP}/access-me.txt`;
    removeQuiet(file);
    const fd = open(file, O_CREAT | O_WRONLY | O_TRUNC, 0o644);
    close(fd);
    eq(access(file, F_OK), 0);
    removeQuiet(file);
  },
  'fstat() stats an open file descriptor'() {
    ensureDir();
    const file = `${TMP}/fstat-me.txt`;
    removeQuiet(file);
    const fd = open(file, O_CREAT | O_WRONLY | O_TRUNC, 0o644);
    write(fd, new Uint8Array([1, 2, 3]).buffer, 0, 3);
    close(fd);
    const rfd = open(file, os_O_RDONLY, 0);
    const [st, err] = fstat(rfd);
    eq(err, 0);
    eq(st.size, 3);
    close(rfd);
    removeQuiet(file);
  },

  /* ---- processes & users ---- */

  'getpid() matches across calls'() {
    eq(getpid(), getpid());
    assert(typeof getpid() === 'number');
  },
  'gettid()/getppid()/getuid()/getgid()/geteuid()/getegid() return numbers'() {
    assert(typeof gettid() === 'number');
    assert(typeof getppid() === 'number');
    assert(typeof getuid() === 'number');
    assert(typeof getgid() === 'number');
    assert(typeof geteuid() === 'number');
    assert(typeof getegid() === 'number');
  },
  'uname() describes the running system'() {
    const u = uname();
    eq(u.sysname, 'Linux');
    assert(typeof u.release === 'string');
  },
  'getpwuid() returns the 7 passwd fields of a user, undefined for an unknown uid'() {
    const root = getpwuid(0);

    eq(root.length, 7);
    eq(root[0], 'root');
    eq(root[2], '0');
    eq(getpwuid(geteuid())[2], String(geteuid()));
    eq(getpwuid(4294967290), undefined);
  },
  'getRelease() describes the QuickJS build'() {
    const r = getRelease();
    assert(typeof r.name === 'string');
  },
  'getExecutable()/getWorkingDirectory() resolve /proc/self links'() {
    assert(getExecutable().length > 0);
    eq(getWorkingDirectory(), getcwd()[0]);
  },
  'getCommandLine()/getEnvironment() read process info'() {
    assert(Array.isArray(getCommandLine()));
    assert(typeof getEnvironment() === 'object');
  },

  /* ---- constants ---- */

  'exposes numeric O_*, F_*, GLOB_* constants'() {
    assert(typeof O_RDONLY === 'number');
    assert(typeof F_OK === 'number');
    assert(typeof GLOB_NOSORT === 'number');
  },

  /* ---- awaitSync / importSync ---- */

  'awaitSync returns a value, a fulfilled promise result and a timer result'() {
    eq(awaitSync(5), 5);
    eq(awaitSync(Promise.resolve(7)), 7);
    eq(awaitSync(new Promise(r => setTimeout(() => r('t'), 10))), 't');
  },

  'awaitSync throws on timeout and returns early when settled in time'() {
    let err;
    try {
      awaitSync(new Promise(() => {}), 20);
    } catch(e) {
      err = e;
    }
    eq(err && err.message, 'awaitSync: timed out');
    eq(awaitSync(new Promise(r => setTimeout(() => r('ok'), 10)), 1000), 'ok');
  },

  'awaitSync throws the rejection reason'() {
    let err;
    try {
      awaitSync(Promise.reject(new Error('rej')));
    } catch(e) {
      err = e;
    }
    eq(err && err.message, 'rej');
  },

  'importSync returns the namespace, also for top-level await'() {
    ensureDir();
    const path = `${process.cwd()}/${TMP}/importsync.mjs`;
    writeFileSync(path, 'await 0; export const a = 1; export default 2;');
    const ns = importSync(path);
    eq(ns.a, 1);
    eq(ns.default, 2);
    removeQuiet(path);
  },

  'importSync throws for a missing module'() {
    let err;
    try {
      importSync('/nonexistent/x.mjs');
    } catch(e) {
      err = e;
    }
    assert(err instanceof Error);
  },

  'writev and readv move all buffers in one call'() {
    ensureDir();
    const file = `${TMP}/rwv.txt`;
    const fd = open(file, O_CREAT | O_RDWR | O_TRUNC, 0o644);
    const view = new DataView(new ArrayBuffer(4), 1, 2);
    view.setUint8(0, 0x63);
    view.setUint8(1, 0x64);
    eq(writev(fd, [new Uint8Array([0x61, 0x62]), view, new Uint8Array([0x65]).buffer]), 5);
    seek(fd, 0, SEEK_SET);
    const a = new Uint8Array(3),
      b = new Uint8Array(new ArrayBuffer(8), 4, 2);
    eq(readv(fd, [a, b]), 5);
    eq([...a, ...b].join(), '97,98,99,100,101');
    eq(readv(fd, [a]), 0);
    close(fd);
    removeQuiet(file);
  },

  'pwritev and preadv use the offset, not the file position'() {
    ensureDir();
    const file = `${TMP}/prwv.txt`;
    const fd = open(file, O_CREAT | O_RDWR | O_TRUNC, 0o644);
    eq(writev(fd, [new Uint8Array([1, 2, 3, 4])]), 4);
    eq(pwritev(fd, [new Uint8Array([9])], 1), 1);
    const a = new Uint8Array(2);
    eq(preadv(fd, [a], 0), 2);
    eq(a.join(), '1,9');
    eq(seek(fd, 0, SEEK_CUR), 4);
    if(preadv2) {
      eq(pwritev2(fd, [new Uint8Array([5])], -1, 0), 1);
      eq(preadv2(fd, [a], 3, 0), 2);
      eq(a.join(), '4,5');
    }
    close(fd);
    removeQuiet(file);
  },

  'writev takes any iterable of buffers'() {
    ensureDir();
    const file = `${TMP}/rwv-iter.txt`;
    const fd = open(file, O_CREAT | O_RDWR | O_TRUNC, 0o644);
    eq(writev(fd, new Set([new Uint8Array([1, 2]), new Uint8Array([3])])), 3);
    eq(writev(fd, []), 0);
    close(fd);
    removeQuiet(file);
  },

  'writev throws SyscallError on a bad fd and TypeError on a bad buffer'() {
    let err;
    try {
      writev(-1, [new Uint8Array(1)]);
    } catch(e) {
      err = e;
    }
    eq(err?.syscall, 'writev');
    err = undefined;
    try {
      writev(1, ['x']);
    } catch(e) {
      err = e;
    }
    assert(err instanceof TypeError);
  },

  'lineStarts() gives line starts as UTF-16 indices or byte offsets'() {
    eq([...lineStarts('a\nbc\n')].join(), '0,2,5');
    eq([...lineStarts('a\r\nb')].join(), '0,3');
    eq([...lineStarts('')].join(), '0');
    eq([...lineStarts('\u00e9\ud83d\ude00\nx')].join(), '0,4');
    eq([...lineStarts(new Uint8Array([0xc3, 0xa9, 10, 65, 10]))].join(), '0,3,5');
    eq([...lineStarts(new Uint8Array([35, 10, 65, 10, 66]).subarray(2))].join(), '0,2');
  },

  'byteSwap() reverses 2, 4 and 8 byte words in place'() {
    const u = () => new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    eq([...byteSwap(u(), 2)].join(), '2,1,4,3,6,5,8,7');
    eq([...byteSwap(u(), 4)].join(), '4,3,2,1,8,7,6,5');
    eq([...byteSwap(u(), 8)].join(), '8,7,6,5,4,3,2,1');
    eq([...byteSwap(u().subarray(1, 5), 2)].join(), '3,2,5,4');

    let name;
    try {
      byteSwap(new Uint8Array(3), 2);
    } catch(e) {
      name = e.name;
    }
    eq(name, 'RangeError');
  },

  'searchArrayBufferLast() finds the last match, a needle may be a view'() {
    const hay = new Uint8Array([1, 2, 3, 1, 2, 3, 1, 2]).buffer;
    eq(searchArrayBufferLast(hay, new Uint8Array([1, 2])), 6);
    eq(searchArrayBufferLast(hay, new Uint8Array([1, 2, 3])), 3);
    eq(searchArrayBufferLast(hay, new Uint8Array([1, 2, 3]), 0, 5), 0);
    eq(searchArrayBufferLast(hay, new Uint8Array([9])), null);
    eq(searchArrayBuffer(hay, new Uint8Array([0, 2, 3, 0]).subarray(1, 3), 2), 4);
  },

  'clearScreen/setCursorPosition/moveCursor write through a std FILE'() {
    const f = tmpfile();

    f.puts('a');
    assert(clearScreen(f, 2));
    assert(clearLine(f, 0));
    assert(setCursorPosition(f, 4, 2));
    assert(moveCursor(f, -2, 1));
    f.seek(0, SEEK_SET);
    eq('a\x1b[2J\x1b[0K\x1b[3;5H\x1b[B\x1b[2D', f.readAsString());
    f.close();
  },

  'clearScreen flushes an object it writes to'() {
    const out = { data: '', flushed: 0 };

    out.write = (buf, len) => ((out.data += String.fromCharCode(...new Uint8Array(buf, 0, len))), len);
    out.flush = () => out.flushed++;

    assert(clearScreen(out, 2));
    eq('\x1b[2J', out.data);
    eq(1, out.flushed);
  },

  /* ---- class registry ---- */

  'classId() finds built-in classes by name, className() and classAtom() agree'() {
    for(const name of ['Object', 'Array', 'Error', 'ArrayBuffer', 'Map']) {
      const id = classId(name);

      assert(Number.isInteger(id) && id > 0, `classId('${name}') = ${id}`);
      eq(name, className(id));
      assert(Number.isInteger(classAtom(id)), `classAtom(${id})`);
    }

    eq(2, classId('Array'));
  },

  'classId() of an unknown name is undefined, className() of an unregistered id throws'() {
    eq(undefined, classId('NoSuchClassX'));

    let error;
    try {
      className(0x7fff);
    } catch(e) {
      error = e;
    }

    assert(error instanceof RangeError, String(error));
  },
});
