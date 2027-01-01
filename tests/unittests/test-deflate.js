#!/usr/bin/env qjsm
// test-deflate.js - tests for the native deflate module
"use strict";

import { tests, assertEquals as assertEq, assert, fail } from '../../lib/tinytest.js';
import * as deflate from 'deflate';

const original = new Uint8Array([0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x2c, 0x20, 0x77, 0x6f, 0x72, 0x6c, 0x64, 0x21]); // "Hello, world!"

// Pre-computed raw deflate stream of "Hello, world!" from node's zlib.deflateRawSync
// node -e "const zlib = require('zlib'); console.log(Buffer.from(zlib.deflateRawSync(Buffer.from('Hello, world!'))).toString('hex'))"
const deflateStream = new Uint8Array([
  0xf3, 0x48, 0xcd, 0xc9, 0xc9, 0xd7, 0x51, 0x28, 0xcf, 0x2f, 0xca, 0x49, 0x51, 0x04, 0x00
]);

tests({
  'inflateRawSync basic'() {
    const result = deflate.inflateRawSync(deflateStream);
    assertEq(result.byteLength, original.length);
    const resultView = new Uint8Array(result);
    for (let i = 0; i < original.length; i++) {
      assertEq(resultView[i], original[i]);
    }
  },

  'inflateRawSync empty input'() {
    const empty = new Uint8Array([]);
    try {
      deflate.inflateRawSync(empty);
      fail('should have thrown');
    } catch (e) {
      assertEq(e.code, 'Z_BUF_ERROR');
      assert(e.message.includes('unexpected end of file'));
    }
  },

  'inflateRawSync typed array with offset'() {
    // Create a larger buffer with the deflate stream at an offset
    const larger = new Uint8Array(deflateStream.length + 10);
    larger.set(deflateStream, 5);
    const sliced = new Uint8Array(larger.buffer, 5, deflateStream.length);
    const result = deflate.inflateRawSync(sliced);
    assertEq(result.byteLength, original.length);
    const resultView = new Uint8Array(result);
    for (let i = 0; i < original.length; i++) {
      assertEq(resultView[i], original[i]);
    }
  },

  'inflateRawSync DataView'() {
    const dv = new DataView(deflateStream.buffer, deflateStream.byteOffset, deflateStream.byteLength);
    const result = deflate.inflateRawSync(dv);
    assertEq(result.byteLength, original.length);
    const resultView = new Uint8Array(result);
    for (let i = 0; i < original.length; i++) {
      assertEq(resultView[i], original[i]);
    }
  },

  'inflateRawSync corrupt input throws Z_DATA_ERROR'() {
    const corrupt = new Uint8Array([0xff, 0xff, 0xff, 0xff]);
    try {
      deflate.inflateRawSync(corrupt);
      fail('should have thrown');
    } catch (e) {
      assert(e.code === 'Z_DATA_ERROR' || e.message.includes('corrupt') || e.message.includes('truncated'));
    }
  },

  'inflateRawSync truncated input throws Z_BUF_ERROR or Z_DATA_ERROR'() {
    const truncated = new Uint8Array([0xcb, 0x48]); // incomplete stream
    try {
      deflate.inflateRawSync(truncated);
      fail('should have thrown');
    } catch (e) {
      assert(e.code === 'Z_BUF_ERROR' || e.code === 'Z_DATA_ERROR' || e.message.includes('buffer') || e.message.includes('truncated'));
    }
  },

  'inflateRawSync maxOutputLength'() {
    // Output is 13 bytes, limit to 10 should throw
    try {
      deflate.inflateRawSync(deflateStream, { maxOutputLength: 10 });
      fail('should have thrown');
    } catch (e) {
      assertEq(e.code, 'ERR_BUFFER_TOO_LARGE');
    }
    
    // Limit to exact size should work
    const result = deflate.inflateRawSync(deflateStream, { maxOutputLength: 13 });
    assertEq(result.byteLength, 13);
    
    // Limit larger than output should work
    const result2 = deflate.inflateRawSync(deflateStream, { maxOutputLength: 100 });
    assertEq(result2.byteLength, 13);
  },

  'inflateRawSync maxOutputLength exact and below'() {
    // Create a simple deflate stream that decompresses to 3 bytes
    // node: zlib.deflateRawSync(Buffer.alloc(3)) => 63 60 60 00 00
    const smallStream = new Uint8Array([0x63, 0x60, 0x60, 0x00, 0x00]);
    const decompressed = deflate.inflateRawSync(smallStream);
    assertEq(decompressed.byteLength, 3);
    
    // Limit exactly at output size should work
    const exact = deflate.inflateRawSync(smallStream, { maxOutputLength: 3 });
    assertEq(exact.byteLength, 3);
    
    // Limit one less should throw
    try {
      deflate.inflateRawSync(smallStream, { maxOutputLength: 2 });
      fail('should have thrown');
    } catch (e) {
      assertEq(e.code, 'ERR_BUFFER_TOO_LARGE');
    }
  },

  'crc32 basic'() {
    const result = deflate.crc32(new Uint8Array([0x68, 0x65, 0x6c, 0x6c, 0x6f])); // "hello"
    assertEq(result, 0x3610a686);
  },

  'crc32 with initial value'() {
    // crc32("hello") with initial 0 = 0x3610a686
    // crc32("world", 0x3610a686) should equal crc32("helloworld")
    const hello = new Uint8Array([0x68, 0x65, 0x6c, 0x6c, 0x6f]);
    const world = new Uint8Array([0x77, 0x6f, 0x72, 0x6c, 0x64]);
    const hw = new Uint8Array([0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x77, 0x6f, 0x72, 0x6c, 0x64]);
    
    const crc1 = deflate.crc32(hello);
    const crc2 = deflate.crc32(world, crc1);
    const crcFull = deflate.crc32(hw);
    assertEq(crc2, crcFull);
  },

  'crc32 empty'() {
    const result = deflate.crc32(new Uint8Array([]));
    assertEq(result, 0);
  },

  'inflateRawSync non-buffer argument'() {
    try {
      deflate.inflateRawSync("not a buffer");
      fail('should have thrown');
    } catch (e) {
      assertEq(e.code, 'ERR_INVALID_ARG_TYPE');
    }
  },

  'crc32 non-buffer argument'() {
    try {
      deflate.crc32("not a buffer");
      fail('should have thrown');
    } catch (e) {
      assertEq(e.code, 'ERR_INVALID_ARG_TYPE');
    }
  },
});