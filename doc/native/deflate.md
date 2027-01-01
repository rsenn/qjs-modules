# deflate module

Native zlib deflate/inflate bindings for QuickJS.

## Exports

### `inflateRawSync(bytes[, { maxOutputLength }])`

Decompresses a raw deflate stream (RFC 1951, no zlib/gzip wrapper).

Uses `inflateInit2` with `windowBits = -15`.

**Parameters:**
- `bytes` - `ArrayBuffer`, `Uint8Array`, `DataView` or any typed array. Offset and length are honored.
- `options` (optional) - Object with:
  - `maxOutputLength` (number) - Maximum allowed output size in bytes.

**Returns:** `ArrayBuffer` with decompressed data.

**Throws:**
- `TypeError` with `code: 'ERR_INVALID_ARG_TYPE'` - Argument is not an ArrayBuffer, typed array, or DataView.
- `Error` with `code: 'Z_DATA_ERROR'` - Corrupt or invalid deflate data.
- `Error` with `code: 'Z_BUF_ERROR'` - Truncated/unexpected end of stream (also thrown for empty input).
- `RangeError` with `code: 'ERR_BUFFER_TOO_LARGE'` - Output would exceed `maxOutputLength`.

### `crc32(bytes[, value = 0])`

Computes CRC-32 checksum using zlib's `crc32()` function.

**Parameters:**
- `bytes` - Input data as `ArrayBuffer`, typed array, or `DataView`.
- `value` (optional) - Initial CRC value (default 0). Allows streaming.

**Returns:** Unsigned 32-bit number (JavaScript `number`).

**Throws:**
- `TypeError` with `code: 'ERR_INVALID_ARG_TYPE'` - Argument is not an ArrayBuffer, typed array, or DataView.

## Example

```js
import * as deflate from 'deflate';

// Decompress raw deflate data
const compressed = new Uint8Array([0xcb, 0x48, 0xcd, 0xc9, 0xc9, 0x57, 0x28, 0xcf, 0x2f, 0xca, 0x49, 0x51, 0xe4, 0x02, 0x00]);
const decompressed = deflate.inflateRawSync(compressed);
console.log(new TextDecoder().decode(decompressed)); // "Hello, world!"

// CRC32
const crc = deflate.crc32(new TextEncoder().encode('hello'));
console.log(crc.toString(16)); // "3610a686"

// Streaming CRC
let crc = 0;
for (const chunk of chunks) {
  crc = deflate.crc32(chunk, crc);
}
```

## Building

Enable with `-DMODULE_DEFLATE=ON` (default). Requires system zlib development headers.