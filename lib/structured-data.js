/* structured-data.js: encode() and decode(), any value as a flat list that
 * JSON, bjson and postMessage() carry unchanged.
 * rule: an object is one entry, referred to by index, so cycles and shared
 * objects survive a transport that knows neither.
 *
 *   import { decode, encode } from 'structured-data';
 *   const text = JSON.stringify(encode(new Map([[1n, /a/g]])));
 *   decode(JSON.parse(text))
 *
 * ```
 * entry                              | stands for
 * 'x', true, null, 1.5               | itself
 * ['u']                              | undefined
 * ['n', 'NaN']                       | NaN, -0, Infinity, -Infinity
 * ['i', '12']                        | a BigInt
 * ['y', key]  ['Y', name]            | Symbol.for(key), Symbol[name]
 * ['O', k, i, ...]  ['o', ...]       | an object, o: without prototype
 * ['a', i, ...]                      | an array without holes
 * ['A', length, k, i, ...]           | an array with holes or properties
 * ['Class', name, i]                 | a custom class, i is its data
 * [builtin name, ...]                | Map, Set, Date, RegExp, Error, ...
 * ```
 */
export const serializeSymbol = Symbol.for('qjsm.serialize');
export const deserializeSymbol = Symbol.for('qjsm.deserialize');

const classes = new Map(),
  names = new Map();

const ERRORS = { Error, EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError };
const ERROR_KEYS = ['message', 'stack', 'cause', 'errors'];

/* the parts of a qjsm Blob, the one way to read a Blob synchronously */
const SEGMENTS = Symbol.for('qjs.blob.segments');

/* the only constructors decode() takes by name from its input */
const VIEWS = new Map(
  ['DataView', 'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'BigInt64Array', 'BigUint64Array', 'Float16Array', 'Float32Array', 'Float64Array']
    .filter(n => typeof globalThis[n] == 'function')
    .map(n => [n, globalThis[n]]),
);

const typedArrayName = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag).get;

const uncloneable = what => Object.assign(new Error(`${what} could not be cloned.`), { name: 'DataCloneError', code: 25 });

const is = (value, name) => typeof globalThis[name] == 'function' && value instanceof globalThis[name];

/* an own property, also for the key __proto__ */
const set = (o, key, value) => Object.defineProperty(o, key, { value, writable: true, enumerable: true, configurable: true });

/* register: lets decode() rebuild a custom class, and names it for encode()
 *
 * ```js
 * class Point {
 *   static [serializeSymbol](p) { return [p.x, p.y]; }
 *   static [deserializeSymbol]([x, y]) { return new Point(x, y); }
 * }
 * register(Point);
 * ```
 *
 *   function  ctor  class with both static methods
 *   string    name  what goes over the wire, default ctor.name
 */
export function register(ctor, name = ctor.name) {
  classes.set(name, ctor);
  names.set(ctor, name);
}

/* encode: value as a list, entry 0 is the value itself
 *
 *   any      value
 *   boolean  binary  keep ArrayBuffers as they are, for bjson and
 *                    postMessage(), instead of base64 text
 *
 * returns an Array. throws DataCloneError for what cannot be rebuilt:
 * functions, unregistered symbols, Promise, WeakMap, WeakSet, WeakRef,
 * iterators, SharedArrayBuffer unless binary is set, and a Blob outside qjsm
 */
export function encode(value, { binary = false } = {}) {
  const table = [],
    seen = new Map();

  function add(v) {
    if(v === null || typeof v == 'string' || typeof v == 'boolean' || (typeof v == 'number' && Number.isFinite(v) && !Object.is(v, -0))) return table.push(v) - 1;
    if(seen.has(v)) return seen.get(v);
    if(typeof v == 'function') throw uncloneable(String(v).slice(0, 40));

    const entry = [],
      index = table.push(entry) - 1;

    seen.set(v, index);

    for(const item of describe(v)) entry.push(item);

    return index;
  }

  const pairs = (object, keys) => keys.flatMap(k => [k, add(object[k])]);

  function describe(v) {
    switch (typeof v) {
      case 'undefined':
        return ['u'];
      case 'number':
        return ['n', Object.is(v, -0) ? '-0' : String(v)];
      case 'bigint':
        return ['i', String(v)];
      case 'symbol': {
        const key = Symbol.keyFor(v);

        if(key !== undefined) return ['y', key];

        const name = Object.getOwnPropertyNames(Symbol).find(n => Symbol[n] === v);

        if(name === undefined) throw uncloneable(String(v));

        return ['Y', name];
      }
    }

    const ctor = Object.getPrototypeOf(v)?.constructor;

    if(typeof ctor?.[serializeSymbol] == 'function') return ['Class', names.get(ctor) ?? ctor.name, add(ctor[serializeSymbol](v))];

    if(Array.isArray(v)) {
      const keys = Object.keys(v);

      if(keys.length == v.length && (!v.length || keys[v.length - 1] == v.length - 1)) return ['a', ...v.map(add)];

      return ['A', v.length, ...pairs(v, keys)];
    }

    if(v instanceof Map) return ['Map', ...[...v].flatMap(([k, x]) => [add(k), add(x)])];
    if(v instanceof Set) return ['Set', ...[...v].map(add)];
    if(v instanceof Date) return ['Date', add(v.getTime())];
    if(v instanceof RegExp) return ['RegExp', v.source, v.flags];
    if([Boolean, Number, String, BigInt, Symbol].some(C => v instanceof C)) return ['Box', add(v.valueOf())];

    if(v instanceof ArrayBuffer) {
      const max = v.resizable ? [v.maxByteLength] : [];

      return ['ArrayBuffer', binary ? v : new Uint8Array(v).toBase64(), ...max];
    }

    if(is(v, 'SharedArrayBuffer')) {
      if(!binary) throw uncloneable('SharedArrayBuffer');

      return ['SharedArrayBuffer', v];
    }

    if(v instanceof DataView) return ['DataView', add(v.buffer), v.byteOffset, v.byteLength];
    if(ArrayBuffer.isView(v)) return [typedArrayName.call(v), add(v.buffer), v.byteOffset, v.length];
    if(is(v, 'DOMException')) return ['DOMException', v.message, v.name];

    if(v instanceof Error)
      return [
        'Error',
        v.name,
        ...pairs(
          v,
          ERROR_KEYS.filter(k => Object.hasOwn(v, k)),
        ),
      ];

    if(is(v, 'Blob')) {
      if(typeof v[SEGMENTS] != 'function') throw uncloneable('Blob');

      const parts = v[SEGMENTS](),
        bytes = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));

      parts.reduce((at, p) => (bytes.set(new Uint8Array(p.buffer ?? p, p.byteOffset ?? 0, p.byteLength), at), at + p.byteLength), 0);

      return is(v, 'File') ? ['File', add(bytes.buffer), v.name, v.type, v.lastModified] : ['Blob', add(bytes.buffer), v.type];
    }

    if(is(v, 'URL')) return ['URL', v.href];
    if(is(v, 'URLSearchParams')) return ['URLSearchParams', String(v)];

    const tag = Object.prototype.toString.call(v).slice(8, -1);

    if(['Promise', 'WeakMap', 'WeakSet', 'WeakRef'].some(n => is(v, n)) || (tag != 'Object' && !Object.keys(v).length)) throw uncloneable(`#<${tag}>`);

    return [Object.getPrototypeOf(v) === null ? 'o' : 'O', ...pairs(v, Object.keys(v))];
  }

  add(value);

  return table;
}

/* decode: the value encode() described
 *
 *   Array  table  what encode() returned, possibly after a transport
 *
 * returns a new value. throws TypeError for a malformed list, a class that
 * is not registered, or one whose data refers back to itself
 */
export function decode(table) {
  const made = new Map(),
    pending = new Set();

  function get(index) {
    if(!(Number.isInteger(index) && index >= 0 && index < table.length)) throw new TypeError(`no entry ${String(index)}`);

    const entry = table[index];

    if(!Array.isArray(entry)) return entry;
    if(made.has(index)) return made.get(index);

    const [type, ...args] = entry;
    const keep = v => (made.set(index, v), v);
    const fill = (out, at = 0) => {
      for(let i = at; i < args.length; i += 2) set(out, args[i], get(args[i + 1]));

      return out;
    };

    switch (type) {
      case 'u':
        return undefined;
      case 'n':
        return Number(args[0]);
      case 'i':
        return BigInt(args[0]);
      case 'y':
        return Symbol.for(args[0]);
      case 'Y':
        if(!Object.hasOwn(Symbol, args[0]) || typeof Symbol[args[0]] != 'symbol') throw new TypeError(`no symbol Symbol.${String(args[0])}`);

        return Symbol[args[0]];
      case 'O':
        return fill(keep({}));
      case 'o':
        return fill(keep(Object.create(null)));
      case 'A':
        return fill(keep(new Array(args[0])), 1);
      case 'a': {
        const out = keep(new Array(args.length));

        args.forEach((i, k) => (out[k] = get(i)));
        return out;
      }
      case 'Map': {
        const out = keep(new Map());

        for(let i = 0; i < args.length; i += 2) out.set(get(args[i]), get(args[i + 1]));
        return out;
      }
      case 'Set': {
        const out = keep(new Set());

        for(const i of args) out.add(get(i));
        return out;
      }
      case 'Error': {
        const [name, ...pairs] = args;
        const C = name == 'AggregateError' ? AggregateError : Object.hasOwn(ERRORS, name) ? ERRORS[name] : Error;
        const out = keep(C == Error || Object.hasOwn(ERRORS, name) ? new C() : new C([]));

        for(let i = 0; i < pairs.length; i += 2) Object.defineProperty(out, pairs[i], { value: get(pairs[i + 1]), writable: true, configurable: true });

        return out;
      }
      case 'Class': {
        const [name, data] = args;
        const ctor = classes.get(name);

        if(!ctor) throw new TypeError(`no class registered for '${name}'`);
        if(pending.has(index)) throw new TypeError(`the data of '${name}' refers back to itself`);

        pending.add(index);

        return keep(ctor[deserializeSymbol](get(data)));
      }
      case 'Date':
        return keep(new Date(get(args[0])));
      case 'RegExp':
        return keep(new RegExp(args[0], args[1]));
      case 'Box':
        return keep(Object(get(args[0])));
      case 'ArrayBuffer': {
        const [data, max] = args;
        const source = typeof data == 'string' ? Uint8Array.fromBase64(data).buffer : data;

        if(max === undefined) return keep(source);

        const out = new ArrayBuffer(source.byteLength, { maxByteLength: max });

        new Uint8Array(out).set(new Uint8Array(source));
        return keep(out);
      }
      case 'SharedArrayBuffer':
        return keep(args[0]);
      case 'DOMException':
        return keep(new DOMException(args[0], args[1]));
      case 'URL':
        return keep(new URL(args[0]));
      case 'URLSearchParams':
        return keep(new URLSearchParams(args[0]));
      case 'Blob':
        return keep(new Blob([get(args[0])], { type: args[1] }));
      case 'File':
        return keep(new File([get(args[0])], args[1], { type: args[2], lastModified: args[3] }));
      default: {
        // DataView and the typed arrays
        const [at, offset, length] = args;
        const C = VIEWS.get(type);

        if(!C) throw new TypeError(`unknown type '${String(type)}'`);

        const buffer = get(at);

        if(!(buffer instanceof ArrayBuffer || is(buffer, 'SharedArrayBuffer'))) throw new TypeError(`'${type}' needs a buffer`);

        return keep(new C(buffer, offset, length));
      }
    }
  }

  return get(0);
}

export default { encode, decode, register, serializeSymbol, deserializeSymbol };
