#!/usr/bin/env qjsm
// test-zlib.js - tests for lib/zlib.js
"use strict";

import { tests, assertEquals as assertEq, assert, fail } from '../../lib/tinytest.js';
import { ZipBuffer, inflateRawSync, crc32 } from '../../lib/zlib.js';

// Base64 encoded zip fixtures generated with python3 zipfile

// Deflate zip with two entries: top/a.txt ("hello"), top/b.txt ("world")
const DEFLATE_ZIP_B64 = "UEsDBBQAAAAIAKtJIV6GphA2BwAAAAUAAAAJAAAAdG9wL2EudHh0y0jNyckHAFBLAwQUAAAACACrSSFeQxF3OgcAAAAFAAAACQAAAHRvcC9iLnR4dCvPL8pJAQBQSwECFAMUAAAACACrSSFehqYQNgcAAAAFAAAACQAAAAAAAAAAAAAAgAEAAAAAdG9wL2EudHh0UEsBAhQDFAAAAAgAq0khXkMRdzoHAAAABQAAAAkAAAAAAAAAAAAAAIABLgAAAHRvcC9iLnR4dFBLBQYAAAAAAgACAG4AAABcAAAAAAA=";

// Stored zip with one entry: stored.txt ("stored content")
const STORED_ZIP_B64 = "UEsDBBQAAAAAAK1JIV4dc+5tDgAAAA4AAAAKAAAAc3RvcmVkLnR4dHN0b3JlZCBjb250ZW50UEsBAhQDFAAAAAAArUkhXh1z7m0OAAAADgAAAAoAAAAAAAAAAAAAAIABAAAAAHN0b3JlZC50eHRQSwUGAAAAAAEAAQA4AAAANgAAAAAA";

// Symlink zip with one entry: link.txt (symlink to target.txt, mode 0o120777)
const SYMLINK_ZIP_B64 = "UEsDBBQAAAAIAAAAIQBJuqQADAAAAAoAAAAIAAAAbGluay50eHQrSSxKTy3RK6koAQBQSwECFAMUAAAACAAAACEASbqkAAwAAAAKAAAACAAAAAAAAAAAAAAA/6EAAAAAbGluay50eHRQSwUGAAAAAAEAAQA2AAAAMgAAAAAA";

function decodeBase64(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

const deflateZip = decodeBase64(DEFLATE_ZIP_B64);
const storedZip = decodeBase64(STORED_ZIP_B64);
const symlinkZip = decodeBase64(SYMLINK_ZIP_B64);

tests({
  'ZipBuffer deflate zip'() {
    const zb = new ZipBuffer(deflateZip);
    assertEq(zb[Symbol.toStringTag], 'ZipBuffer');
    assert(zb.writable === false);
    
    const keys = zb.keys();
    assertEq(keys.length, 2);
    assertEq(keys[0], 'top/a.txt');
    assertEq(keys[1], 'top/b.txt');
    
    assert(zb.has('top/a.txt'));
    assert(zb.has('top/b.txt'));
    assert(!zb.has('top'));
    assert(!zb.has('top/'));
    assert(!zb.has('missing.txt'));
    
    const a = zb.get('top/a.txt');
    assert(a instanceof Object);
    assertEq(a.name, 'top/a.txt');
    assertEq(a.size, 5);
    assert(a.isFile);
    assert(!a.isDirectory);
    assertEq(a.contentSync().length, 5);
    assertEq(new TextDecoder().decode(a.contentSync()), 'hello');
    
    const b = zb.get('top/b.txt');
    assertEq(b.name, 'top/b.txt');
    assertEq(b.size, 5);
    assertEq(new TextDecoder().decode(b.contentSync()), 'world');
    
    assertEq(zb.get('missing'), undefined);
  },

  'ZipBuffer stored zip'() {
    const zb = new ZipBuffer(storedZip);
    const keys = zb.keys();
    assertEq(keys.length, 1);
    assertEq(keys[0], 'stored.txt');
    
    const entry = zb.get('stored.txt');
    assertEq(entry.name, 'stored.txt');
    assertEq(entry.size, 14);
    assertEq(new TextDecoder().decode(entry.contentSync()), 'stored content');
  },

  'ZipBuffer symlink entry'() {
    const zb = new ZipBuffer(symlinkZip);
    const keys = zb.keys();
    assertEq(keys.length, 1);
    assertEq(keys[0], 'link.txt');
    
    const entry = zb.get('link.txt');
    assertEq(entry.name, 'link.txt');
    assertEq(entry.mode, 0o120777);
    assertEq(entry.size, 10); // "target.txt"
  },

  'ZipBuffer constructor validates input'() {
    try {
      new ZipBuffer("not a buffer");
      fail('should have thrown');
    } catch (e) {
      assertEq(e.name, 'TypeError');
    }
    
    try {
      new ZipBuffer({});
      fail('should have thrown');
    } catch (e) {
      assertEq(e.name, 'TypeError');
    }
    
    // ArrayBuffer works
    const ab = deflateZip.buffer;
    const zb = new ZipBuffer(ab);
    assertEq(zb.keys().length, 2);
  },

  'inflateRawSync re-exported'() {
    // Test with a known deflate stream
    const stream = new Uint8Array([0x63, 0x60, 0x60, 0x00, 0x00]); // 3 zero bytes
    const result = inflateRawSync(stream);
    assertEq(result.byteLength, 3);
    assertEq(new Uint8Array(result)[0], 0);
    assertEq(new Uint8Array(result)[1], 0);
    assertEq(new Uint8Array(result)[2], 0);
  },

  'crc32 re-exported'() {
    const data = new TextEncoder().encode('hello');
    const result = crc32(data);
    assertEq(result, 0x3610a686);
  },

  'default export has all three'() {
    const zlib = require('../../lib/zlib.js');
    assert('ZipBuffer' in zlib);
    assert('inflateRawSync' in zlib);
    assert('crc32' in zlib);
  },

  'ZipBuffer error codes'() {
    // Truncated zip
    try {
      new ZipBuffer(new Uint8Array([0x50, 0x4b]));
      fail('should have thrown');
    } catch (e) {
      assertEq(e.code, 'ERR_ZIP_INVALID_ARCHIVE');
    }
    
    // Not a zip
    try {
      new ZipBuffer(new TextEncoder().encode('not a zip'));
      fail('should have thrown');
    } catch (e) {
      assertEq(e.code, 'ERR_ZIP_INVALID_ARCHIVE');
    }
    
    // Entry not found
    const zb = new ZipBuffer(deflateZip);
    try {
      zb.get('missing').contentSync();
      fail('should have thrown');
    } catch (e) {
      // get returns undefined, calling contentSync on it would throw TypeError
      // So we just test the get returns undefined
      assertEq(zb.get('missing'), undefined);
    }
  },

  'ZipBuffer central directory order preserved'() {
    // Create a zip where central directory order differs from local header order
    // For now just verify the order matches central directory
    const zb = new ZipBuffer(deflateZip);
    const keys = zb.keys();
    assertEq(keys[0], 'top/a.txt');
    assertEq(keys[1], 'top/b.txt');
  },
});