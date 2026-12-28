/* what the WASI build has to keep: these modules load and answer, natively too.
 *   wasmer run --volume .:/w qjsm.wasm -- /w/tests/unittests/test-wasi-build.js */
import * as os from 'os';
import { getcwd, gethome } from 'path';
import { getpid, getuid } from 'misc';
import { assert, eq, tests } from '../../lib/tinytest.js';

tests({
  async 'the runtime modules link'() {
    for(const name of ['globals', 'fs', 'process', 'util', 'console', 'events', 'worker']) assert(await import(name));
  },
  'misc answers what process.js asks for'() {
    eq(typeof getpid(), 'number');
    eq(typeof getuid(), 'number');
    eq(typeof getcwd(), 'string');
    eq(typeof gethome, 'function');
  },
  async 'Worker without os.Worker loads, the constructor throws'() {
    const { Worker } = await import('worker');

    if(os.Worker) return;

    let error;

    try {
      new Worker(scriptArgs[0]);
    } catch(e) {
      error = e;
    }

    assert(error instanceof TypeError);
  },
});
