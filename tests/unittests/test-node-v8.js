/* lib/node/v8.js: serialize(), deserialize() */
import { deserialize, serialize } from '../../lib/node/v8.js';
import { assert, eq, tests } from '../../lib/tinytest.js';

const copy = v => deserialize(serialize(v));

const throws = fn => {
  try {
    fn();
  } catch(e) {
    return true;
  }

  return false;
};

tests({
  'primitives, Date, BigInt and typed arrays'() {
    const v = copy({ u: undefined, z: -0, n: NaN, big: 2n ** 70n, d: new Date(5), a: new Uint8Array([1, 2]) });

    assert('u' in v && v.u === undefined);
    assert(Object.is(v.z, -0) && Number.isNaN(v.n));
    eq(v.big, 2n ** 70n);
    eq(+v.d, 5);
    eq(String(v.a), '1,2');
  },
  'Map, Set, RegExp and DataView'() {
    const v = copy([new Map([[{ k: 1 }, new Set([2])]]), /a+/gi, new DataView(new Uint8Array([9, 8, 7]).buffer, 1)]);
    const [[k, s]] = v[0];

    assert(v[0] instanceof Map && s instanceof Set && s.has(2));
    eq(k.k, 1);
    eq(String(v[1]), '/a+/gi');
    eq(v[2].byteLength, 2);
    eq(v[2].getUint8(0), 8);
  },
  'errors keep class, message, stack and cause'() {
    class Own extends RangeError {}

    const e = copy(new Own('r', { cause: new Map() }));

    assert(e instanceof RangeError && e.cause instanceof Map);
    eq(e.message, 'r');
    eq(typeof e.stack, 'string');
    eq(Object.keys(e).length, 0);
  },
  'cycles and shared objects'() {
    const m = new Map(),
      shared = {};

    m.set('self', m);

    const v = copy({ m, a: shared, b: shared, list: [m] });

    assert(v.m.get('self') === v.m && v.list[0] === v.m && v.a === v.b);
  },
  'holes, array properties, getters, __proto__ keys and class instances'() {
    class A {
      x = 1;
    }

    const v = copy([Object.assign([, 1], { p: 2 }), { get g() { return 7; } }, JSON.parse('{"__proto__":{"a":1}}'), new A()]);

    assert(!(0 in v[0]) && v[0].length == 2 && v[0].p == 2);
    eq(v[1].g, 7);
    assert(Object.hasOwn(v[2], '__proto__') && Object.getPrototypeOf(v[2]) === Object.prototype);
    assert(Object.getPrototypeOf(v[3]) === Object.prototype && v[3].x == 1);
  },
  'data that looks like a record stays data'() {
    const v = copy([{}, 'Map', [[1, 2]]]);

    assert(Array.isArray(v) && v[1] == 'Map');
  },
  'what cannot be cloned throws'() {
    for(const v of [() => 1, Symbol('s'), new WeakMap(), Promise.resolve(), { f() {} }]) assert(throws(() => serialize(v)));

    assert(throws(() => deserialize('x')));
  },
});
