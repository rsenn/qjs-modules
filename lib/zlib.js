/*
 * zlib.js - Node.js compatible zlib module with ZipBuffer
 * 
 * Re-exports inflateRawSync and crc32 from the native deflate module,
 * and provides ZipBuffer class for reading zip archives.
 */

import * as deflate from 'deflate';

export const inflateRawSync = deflate.inflateRawSync;
export const crc32 = deflate.crc32;

function readUint16LE(view, offset) {
  return view[offset] | (view[offset + 1] << 8);
}

function readUint32LE(view, offset) {
  return view[offset] |
    (view[offset + 1] << 8) |
    (view[offset + 2] << 16) |
    (view[offset + 3] << 24);
}

function readDOSTime(dosDate, dosTime) {
  const year = ((dosDate >> 9) & 0x7f) + 1980;
  const month = ((dosDate >> 5) & 0xf) - 1;
  const day = dosDate & 0x1f;
  const hour = (dosTime >> 11) & 0x1f;
  const minute = (dosTime >> 5) & 0x3f;
  const second = (dosTime & 0x1f) * 2;
  return new Date(Date.UTC(year, month, day, hour, minute, second));
}

function readCentralDirectory(view) {
  const endSig = 0x06054b50;
  let offset = view.byteLength - 22;
  while (offset >= 0) {
    if (readUint32LE(view, offset) === endSig) break;
    offset--;
  }
  if (offset < 0) throwZipError('not a zip');

  const commentLength = readUint16LE(view, offset + 20);
  const endOffset = offset + 22 + commentLength;
  if (endOffset !== view.byteLength) throwZipError('truncated');

  const diskNumber = readUint16LE(view, offset + 4);
  const diskStart = readUint16LE(view, offset + 6);
  const entriesOnDisk = readUint16LE(view, offset + 8);
  const totalEntries = readUint16LE(view, offset + 10);
  const centralDirSize = readUint32LE(view, offset + 12);
  const centralDirOffset = readUint32LE(view, offset + 16);

  if (diskNumber !== 0 || diskStart !== 0 || entriesOnDisk !== totalEntries) {
    throwZipError('ZIP64');
  }

  const entries = [];
  let cdOffset = centralDirOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (cdOffset + 46 > view.byteLength) throwZipError('truncated');
    const sig = readUint32LE(view, cdOffset);
    if (sig !== 0x02014b50) throwZipError('bad central directory');

    const versionMadeBy = readUint16LE(view, cdOffset + 4);
    const versionNeeded = readUint16LE(view, cdOffset + 6);
    const flags = readUint16LE(view, cdOffset + 8);
    const method = readUint16LE(view, cdOffset + 10);
    const dosTime = readUint16LE(view, cdOffset + 12);
    const dosDate = readUint16LE(view, cdOffset + 14);
    const crc32Val = readUint32LE(view, cdOffset + 16);
    const compressedSize = readUint32LE(view, cdOffset + 20);
    const uncompressedSize = readUint32LE(view, cdOffset + 24);
    const nameLength = readUint16LE(view, cdOffset + 28);
    const extraLength = readUint16LE(view, cdOffset + 30);
    const commentLength = readUint16LE(view, cdOffset + 32);
    const diskNumberStart = readUint16LE(view, cdOffset + 34);
    const internalAttr = readUint16LE(view, cdOffset + 36);
    const externalAttr = readUint32LE(view, cdOffset + 38);
    const localHeaderOffset = readUint32LE(view, cdOffset + 42);

    if (cdOffset + 46 + nameLength + extraLength + commentLength > view.byteLength) {
      throwZipError('truncated');
    }
    const name = new TextDecoder().decode(view.subarray(cdOffset + 46, cdOffset + 46 + nameLength));

    if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      throwZipError('ZIP64');
    }

    if ((flags & 0x1) !== 0) throwZipError('encrypted');
    if (method !== 0 && method !== 8) throwZipError('unsupported method');

    entries.push({
      name,
      mode: externalAttr >>> 16,
      size: uncompressedSize,
      modified: readDOSTime(dosDate, dosTime),
      crc32: crc32Val,
      compressedSize,
      method,
      localHeaderOffset,
      flags,
    });

    cdOffset += 46 + nameLength + extraLength + commentLength;
  }

  return entries;
}

function throwZipError(code) {
  const messages = {
    'not a zip': 'not a zip',
    'truncated': 'truncated archive',
    'ZIP64': 'ZIP64 not supported',
    'bad central directory': 'bad central directory',
    'encrypted': 'encrypted entries not supported',
    'unsupported method': 'unsupported compression method',
    'bad crc': 'bad crc',
    'bad local header': 'bad local header',
  };
  const error = new Error(messages[code] || code);
  error.code = 'ERR_ZIP_INVALID_ARCHIVE';
  throw error;
}

function throwEntryError(code, name) {
  const messages = {
    'not found': `entry ${name} not found`,
  };
  const error = new Error(messages[code] || code);
  error.code = 'ERR_ZIP_ENTRY_NOT_FOUND';
  throw error;
}

class ZipBuffer {
  constructor(bytes) {
    if (!(bytes instanceof Uint8Array) && !(bytes instanceof ArrayBuffer)) {
      throw new TypeError('bytes must be Uint8Array or ArrayBuffer');
    }
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this._view = view;
    this._entries = readCentralDirectory(view);
    this._map = new Map();
    for (const entry of this._entries) {
      this._map.set(entry.name, entry);
    }
    this.writable = false;
  }

  has(name) {
    return this._map.has(name);
  }

  get(name) {
    const entry = this._map.get(name);
    if (!entry) return undefined;
    return new ZipEntry(entry, this._view);
  }

  keys() {
    return this._entries.map(e => e.name);
  }

  get [Symbol.toStringTag]() {
    return 'ZipBuffer';
  }
}

class ZipEntry {
  constructor(entry, view) {
    this.name = entry.name;
    this.mode = entry.mode;
    this.size = entry.size;
    this.modified = entry.modified;
    this._crc32 = entry.crc32;
    this._compressedSize = entry.compressedSize;
    this._method = entry.method;
    this._localHeaderOffset = entry.localHeaderOffset;
    this._view = view;
    this.isFile = !entry.name.endsWith('/');
    this.isDirectory = entry.name.endsWith('/');
  }

  contentSync() {
    const offset = this._localHeaderOffset;
    const view = this._view;
    if (offset + 30 > view.byteLength) throwZipError('truncated');
    const sig = readUint32LE(view, offset);
    if (sig !== 0x04034b50) throwZipError('bad local header');

    const nameLength = readUint16LE(view, offset + 26);
    const extraLength = readUint16LE(view, offset + 28);
    const dataOffset = offset + 30 + nameLength + extraLength;

    if (this._method === 0) {
      if (dataOffset + this.size > view.byteLength) throwZipError('truncated');
      const data = view.subarray(dataOffset, dataOffset + this.size);
      const crc = crc32(data);
      if (crc !== this._crc32) throwZipError('bad crc');
      return new Uint8Array(data);
    }

    if (this._method === 8) {
      if (dataOffset + this._compressedSize > view.byteLength) throwZipError('truncated');
      const compressed = view.subarray(dataOffset, dataOffset + this._compressedSize);
      const data = inflateRawSync(compressed);
      const dataView = new Uint8Array(data);
      if (dataView.length !== this.size) throwZipError('bad crc');
      const crc = crc32(dataView);
      if (crc !== this._crc32) throwZipError('bad crc');
      return dataView;
    }

    throwZipError('unsupported method');
  }
}

export { ZipBuffer };
export default { ZipBuffer, inflateRawSync, crc32 };