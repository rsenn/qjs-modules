import { tests, assert } from '../../lib/tinytest.js';
import { getcwd } from 'os';
import { getenv } from 'std';
import { getcwd as qos_getcwd } from 'quickjs:os';
import { getenv as qstd_getenv } from 'quickjs:std';
import { inspect } from 'util';
import { inspect as qutil_inspect } from 'quickjs:util';
import { readFileSync } from 'quickjs:fs';
import { readFileSync as fs_readFileSync } from 'fs';

tests({
  'quickjs:os is the engine os'() {
    assert(qos_getcwd === getcwd, 'same getcwd');
  },
  'quickjs:std is the engine std'() {
    assert(qstd_getenv === getenv, 'same getenv');
  },
  'any builtin name works with the prefix'() {
    assert(qutil_inspect === inspect, 'util');
    assert(readFileSync === fs_readFileSync, 'fs');
  },
  async 'dynamic import of quickjs:os'() {
    const m = await import('quickjs:os');

    assert(m.getcwd === getcwd, 'same getcwd');
  },
});
