import password, { hash, hashSync, verify, verifySync } from 'password';
import { assert, eq, tests } from '../../lib/tinytest.js';

/* argon2id comes from the lws module, without it the default is bcrypt */
const argon = (() => {
  try {
    return !!hashSync('x', 'argon2id');
  } catch(e) {
    return false;
  }
})();

await tests({
  async 'hashSync() then verifySync() round-trips'() {
    const h = hashSync('hunter2', { algorithm: 'bcrypt', cost: 4 });
    assert(verifySync('hunter2', h), 'expected the same password to verify');
    assert(!verifySync('wrong', h), 'expected a different password to fail verification');
  },

  async 'hash()/verify() (async) round-trip'() {
    const h = await hash('hunter2', { algorithm: 'bcrypt', cost: 4 });
    assert(await verify('hunter2', h), 'expected the same password to verify');
    assert(!(await verify('wrong', h)), 'expected a different password to fail verification');
  },

  'default export bundles the same four functions'() {
    eq(password.hash, hash);
    eq(password.hashSync, hashSync);
    eq(password.verify, verify);
    eq(password.verifySync, verifySync);
  },

  'defaults to argon2id, to bcrypt without lws'() {
    const h = hashSync('hunter2');

    assert(argon ? h.startsWith('$argon2id$') : h.startsWith('$2b$'), `unexpected default hash: ${h}`);
  },

  'rejects an unknown algorithm'() {
    let threw = false;
    try {
      hashSync('x', { algorithm: 'md5' });
    } catch(e) {
      threw = true;
    }
    assert(threw, 'expected hashSync() to throw for algorithm: "md5"');
  },

  'options need an algorithm, null is no options'() {
    const message = options => {
      try {
        hashSync('x', options);
      } catch(e) {
        return e.constructor.name + ': ' + e.message;
      }
      return 'no error';
    };

    eq("TypeError: Expected options.algorithm to be a string for 'hash'.", message({ cost: 4 }));
    eq("TypeError: Expected options.algorithm to be a string for 'hash'.", message({}));
    eq("TypeError: Expected algorithm to be a string for 'hash'.", message({ algorithm: 5 }));
    eq("TypeError: Expected algorithm to be a string for 'hash'.", message(5));
    eq('no error', message(null));
  },

  'rejects an out-of-range cost'() {
    let threw = false;
    try {
      hashSync('x', { algorithm: 'bcrypt', cost: 2 });
    } catch(e) {
      threw = true;
    }
    assert(threw, 'expected hashSync() to throw for cost: 2 (below the 4-31 range)');
  },
});
