import { tests, assert } from '../../lib/tinytest.js';
import * as os from 'os';
import * as std from 'std';
import * as qos from 'quickjs:os';
import * as qstd from 'quickjs:std';
import * as util from 'util';
import * as qutil from 'quickjs:util';
import * as qfs from 'quickjs:fs';
import * as fs from 'fs';

tests({
  'quickjs:os is the engine os'() {
    assert(qos.getcwd === os.getcwd, 'same getcwd');
  },
  'quickjs:std is the engine std'() {
    assert(qstd.getenv === std.getenv, 'same getenv');
  },
  'any builtin name works with the prefix'() {
    assert(qutil.inspect === util.inspect, 'util');
    assert(qfs.readFileSync === fs.readFileSync, 'fs');
  },
  async 'dynamic import of quickjs:os'() {
    const m = await import('quickjs:os');

    assert(m.getcwd === os.getcwd, 'same getcwd');
  },
});
