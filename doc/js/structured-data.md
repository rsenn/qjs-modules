# structured-data

Source: `lib/structured-data.js` — import as `structured-data`. It imports nothing, so it also loads in
browsers, node and bun; a `Blob` or `File` can only be encoded on qjsm, and text mode needs
`Uint8Array.prototype.toBase64` for binary data.

`encode()` turns a value into a flat list that `JSON`, `bjson` and `postMessage()` carry unchanged, `decode()` turns
it back. Cycles and shared objects survive.

```js
import { decode, encode } from 'structured-data';

const text = JSON.stringify(encode(new Map([[1n, /a/g]])));
decode(JSON.parse(text));                        // Map { 1n => /a/g }

worker.postMessage(encode(value, { binary: true }));   // ArrayBuffers stay ArrayBuffers
```

| Kept | |
| --- | --- |
| primitives | also `undefined`, `-0`, `NaN`, `±Infinity`, `BigInt`, `Symbol.for()` and well-known symbols |
| objects and arrays | holes, array properties, `null` prototype, `__proto__` keys |
| collections | `Map`, `Set` |
| binary | `ArrayBuffer` (also resizable), typed arrays, `DataView`, `SharedArrayBuffer` (only with `binary`) |
| others | `Date`, `RegExp`, boxed primitives, errors with `cause` and `errors`, `DOMException`, `URL`, `URLSearchParams`, `Blob`, `File` |

`DataCloneError`: functions, other symbols, `Promise`, `WeakMap`, `WeakSet`, `WeakRef`, iterators.

A class instance without the methods below becomes a plain object of its own enumerable string keys, as with
`structuredClone()`. Symbol keys, getters as getters, property flags and `RegExp.lastIndex` are not kept.

## Custom classes

```js
import { decode, deserializeSymbol, encode, register, serializeSymbol } from 'structured-data';

class Point {
  static [serializeSymbol](p) { return [p.x, p.y]; }          // any value encode() takes
  static [deserializeSymbol]([x, y]) { return new Point(x, y); }
}

register(Point);                                  // on the decoding side; register(Point, 'geo.Point') renames
```

The symbols are `Symbol.for('qjsm.serialize')` and `Symbol.for('qjsm.deserialize')`, so a class needs no import to
declare them. `decode()` throws `TypeError` for a name that is not registered, and for data that refers back to the
instance itself.

Decode only lists from a peer you trust as far as the registered classes go: the list chooses which of them is
built, and with what data.
