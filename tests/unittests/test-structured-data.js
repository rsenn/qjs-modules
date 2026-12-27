/* lib/structured-data.js: encode(), decode(), register() */
import * as bjson from 'bjson';
import { Blob } from 'blob';
import { File } from 'file';
import { promiseResult } from 'misc';
import { decode, deserializeSymbol, encode, register, serializeSymbol } from '../../lib/structured-data.js';
import { assert, eq, tests } from '../../lib/tinytest.js';

const viaJSON = v => decode(JSON.parse(JSON.stringify(encode(v))));
const viaBjson = v => {
  const bytes = bjson.write(encode(v, { binary: true }));

  return decode(bjson.read(bytes, 0, bytes.byteLength));
};

const throws = fn => {
  try {
    fn();
  } catch(e) {
    return true;
  }

  return false;
};

class Point {
  #x;

  constructor(x, peer) {
    this.#x = x;
    this.peer = peer;
  }

  get x() {
    return this.#x;
  }

  static [serializeSymbol](p) {
    return [p.#x, p.peer];
  }

  static [deserializeSymbol]([x, peer]) {
    return new Point(x, peer);
  }
}

register(Point);

for(const [name, copy] of [
  ['JSON', viaJSON],
  ['bjson', viaBjson],
])
  tests({
    [`${name}: primitives and symbols`]() {
      const list = [undefined, null, -0, NaN, -Infinity, 2n ** 70n, 'x', true, Symbol.for('k'), Symbol.iterator];

      copy(list).forEach((v, i) => assert(Object.is(v, list[i]), String(list[i])));
    },
    [`${name}: collections, dates, regexps and boxed values`]() {
      const v = copy([new Map([[{ k: 1 }, new Set([2])]]), new Date(0), /a+/gi, Object(1n), new String('s'), Object.create(null)]);
      const [[k, s]] = v[0];

      assert(s.has(2) && k.k == 1);
      eq(v[1].getTime(), 0);
      eq(String(v[2]), '/a+/gi');
      assert(typeof v[3] == 'object' && v[3].valueOf() === 1n && v[4] instanceof String);
      eq(Object.getPrototypeOf(v[5]), null);
    },
    [`${name}: buffers and views share their memory`]() {
      const ab = new Uint8Array([1, 2, 3, 4]).buffer;
      const [a, b, d, r] = copy([new Uint8Array(ab, 1, 2), new Uint16Array(ab), new DataView(ab, 3), new ArrayBuffer(2, { maxByteLength: 8 })]);

      assert(a.buffer === b.buffer && d.buffer === a.buffer);
      eq(String(a), '2,3');
      eq(d.getUint8(0), 4);
      assert(r.resizable && r.maxByteLength == 8);
    },
    [`${name}: URL, URLSearchParams, Blob and File`]() {
      const [u, q, b, f] = copy([new URL('http://x/y?a=1'), new URLSearchParams('a=1&a=2'), new Blob(['h\u00e9'], { type: 'text/plain' }), new File(['z'], 'z.txt', { lastModified: 5 })]);
      const bytes = blob => String(new Uint8Array(promiseResult(blob.arrayBuffer())));

      assert(u instanceof URL && u.href == 'http://x/y?a=1' && String(q.getAll('a')) == '1,2');
      assert(b instanceof Blob && !(b instanceof File) && b.type == 'text/plain');
      eq(bytes(b), '104,195,169');
      assert(f instanceof File && f.name == 'z.txt' && f.lastModified == 5);
      eq(bytes(f), '122');
    },
    [`${name}: errors`]() {
      const [e, a, d] = copy([new RangeError('r', { cause: new Set() }), new AggregateError([new TypeError('t')], 'many'), new DOMException('m', 'AbortError')]);

      assert(e instanceof RangeError && e.cause instanceof Set && typeof e.stack == 'string');
      assert(a instanceof AggregateError && a.errors[0] instanceof TypeError);
      assert(d instanceof DOMException && d.name == 'AbortError');
    },
    [`${name}: cycles, shared objects, holes and __proto__ keys`]() {
      const m = new Map(),
        o = {};

      m.set('self', m);

      const v = copy({ m, a: o, b: o, h: Object.assign([, 1], { p: 2 }), p: JSON.parse('{"__proto__":1}') });

      assert(v.m.get('self') === v.m && v.a === v.b);
      assert(!(0 in v.h) && v.h.p == 2);
      assert(Object.hasOwn(v.p, '__proto__'));
    },
    [`${name}: a registered class`]() {
      const p = new Point(5, new Map());
      const [a, b] = copy([p, p]);

      assert(a instanceof Point && a === b && a.x == 5 && a.peer instanceof Map);
    },
  });

tests({
  'decode takes no constructor or index from its input'() {
    for(const table of [
      [['Function', 1, 'a', 'return 1'], 'b'],
      [['Nope']],
      [['Y', 'constructor']],
      [['a', 'constructor']],
      [['Uint8Array', 1], 1000],
    ])
      assert(throws(() => decode(table)), JSON.stringify(table));
  },
  'what cannot be rebuilt throws'() {
    for(const v of [() => 1, Symbol('s'), new WeakMap(), new WeakSet(), Promise.resolve(), new Map().keys(), new SharedArrayBuffer(1)]) assert(throws(() => encode(v)), String(typeof v));
  },
  'an unregistered class and a self-referring one throw on decode'() {
    class Q {
      static [serializeSymbol](q) {
        return q.self;
      }

      static [deserializeSymbol]() {
        return new Q();
      }
    }

    const q = new Q();

    q.self = q;
    assert(throws(() => decode(encode(q))));
    register(Q);
    assert(throws(() => decode(encode(q))));
  },
});
