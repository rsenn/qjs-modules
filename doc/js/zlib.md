# zlib module

Node.js compatible zlib module with `ZipBuffer` class for reading zip archives.

## Exports

### `ZipBuffer`

Class for reading zip archives. Parses the end-of-central-directory record and central directory to build an entry index. Does not scan local headers for the entry list.

**Constructor:**
```js
new ZipBuffer(bytes)
```
- `bytes` - `Uint8Array` or `ArrayBuffer` containing the zip data.

**Properties:**
- `writable` - Always `false` (read-only).
- `[Symbol.toStringTag]` - Returns `'ZipBuffer'`.

**Methods:**
- `has(name)` - Returns `true` if an entry with the given name exists in the central directory.
- `get(name)` - Returns a `ZipEntry` object, or `undefined` if not found.
- `keys()` - Returns an array of entry names in central directory order.

### `ZipEntry`

Object representing a zip entry, returned by `ZipBuffer.get()`.

**Properties:**
- `name` - Entry name (string).
- `mode` - Unix file mode bits from external attributes (external attributes >>> 16), `0` if not created on Unix.
- `size` - Uncompressed size in bytes (number).
- `modified` - Last modification date as `Date`: the 0x5455 extended timestamp extra field (central directory) when the entry has one, else the DOS date/time read as local time.
- `isFile` - `true` if name does not end with `/`.
- `isDirectory` - `true` if name ends with `/`.

**Methods:**
- `contentSync()` - Returns `Uint8Array` with decompressed entry data. Supports method 0 (stored) and method 8 (deflate). Verifies CRC-32.

### `inflateRawSync(bytes[, { maxOutputLength }])`

Re-exported from the native `deflate` module. Decompresses raw deflate data (RFC 1951).

### `crc32(bytes[, value = 0])`

Re-exported from the native `deflate` module. Computes CRC-32 checksum.

## Errors

All errors are `Error` objects with a `code` property:

- `ERR_ZIP_INVALID_ARCHIVE` - Not a zip, truncated, damaged central directory, ZIP64.
- `ERR_ZIP_ENTRY_CORRUPT` - Bad local header, CRC mismatch, wrong declared size, damaged deflate data.
- `ERR_ZIP_UNSUPPORTED_FEATURE` - Encrypted entries, compression method other than 0 or 8.
- `ERR_ZIP_ENTRY_NOT_FOUND` - For lookups that must find an entry (not thrown by `get()`, which returns `undefined`).
- `ERR_INVALID_ARG_TYPE` - Non-buffer argument passed to `inflateRawSync` or `crc32`.
- `Z_DATA_ERROR` - Corrupt deflate data.
- `Z_BUF_ERROR` - Truncated/unexpected end of deflate stream.
- `ERR_BUFFER_TOO_LARGE` - Output exceeds `maxOutputLength`.

## Example

```js
import { ZipBuffer } from 'zlib';
import { readFileSync } from 'fs';

const data = readFileSync('archive.zip');
const zip = new ZipBuffer(data);

for (const name of zip.keys()) {
  const entry = zip.get(name);
  if (entry.isFile) {
    const content = entry.contentSync();
    console.log(`${name}: ${new TextDecoder().decode(content)}`);
  }
}
```

## Node.js compatibility

- Available as `node:zlib` via the `node:` loader hook.
- Default export: `{ ZipBuffer, inflateRawSync, crc32 }`.
- Named exports: `ZipBuffer`, `inflateRawSync`, `crc32`.
- Implements `ZipBuffer` shape from Node.js 26 (read-only subset).
- No `ZipFile`, no streams, no writing.

## Building

Requires the native `deflate` module (`-DMODULE_DEFLATE=ON`).