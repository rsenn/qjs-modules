/* node/v8.js: serialize() and deserialize() of Node's v8 for node:v8.
 * depends on: structured-data (the values), bjson (the bytes), node/buffer.
 * rule: the bytes are qjsm's own, Node cannot read them and the reverse.
 *
 *   import { serialize, deserialize } from 'node:v8';
 *   deserialize(serialize(new Map([[1, /a/g]])))
 *
 * limits:
 *   the other members of Node's v8     not provided
 *   WeakMap, Promise and the like      DataCloneError
 */
import * as bjson from 'bjson';
import { Buffer } from 'node/buffer';
import { decode, encode } from 'structured-data';

/* serialize: value as bytes for deserialize(), as Node's v8.serialize()
 *
 *   any      value    structured cloneable, cycles and shared objects kept
 *
 * returns a Buffer. throws DataCloneError for what cannot be rebuilt
 */
export function serialize(value) {
  return Buffer.from(bjson.write(encode(value, { binary: true }), 0));
}

/* deserialize: the value serialize() wrote, as Node's v8.deserialize()
 *
 *   TypedArray|DataView  buffer    the bytes
 *
 * returns a new value. throws TypeError for any other argument
 */
export function deserialize(buffer) {
  if(!ArrayBuffer.isView(buffer)) throw new TypeError('buffer must be a TypedArray or a DataView');

  const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength).slice();

  return decode(bjson.read(bytes.buffer, 0, bytes.byteLength, 0));
}

export default { serialize, deserialize };
