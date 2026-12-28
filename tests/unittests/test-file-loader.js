/* lib/loaders/file.js: `with { type: 'file' }` imports, qjsm only */
import installFileLoader from '../../lib/loaders/file.js';
import { getpid, mkdir, exec } from 'os';
import { open } from 'std';
import { assert, eq, tests } from '../../lib/tinytest.js';

const dir = `/tmp/qjsm-test-file-loader-${getpid()}`;
let hooks;

tests({
  'setup'() {
    mkdir(dir);
    const f = open(`${dir}/hello.c`, 'w');

    f.puts('int main(void) { return +; }\n');
    f.close();
    hooks = installFileLoader();
  },

  async 'default export is the absolute path, the file is not parsed'() {
    const m = await import(`${dir}/hello.c`, { with: { type: 'file' } });

    eq(`${dir}/hello.c`, m.default);
  },

  async 'a percent-encoded path (space) is decoded'() {
    mkdir(`${dir}/a b`);
    open(`${dir}/a b/x.txt`, 'w').close();

    const m = await import(`${dir}/a b/x.txt`, { with: { type: 'file' } });

    eq(`${dir}/a b/x.txt`, m.default);
  },

  async 'without the attribute the hook passes through'() {
    const f = open(`${dir}/plain.js`, 'w');

    f.puts('export const v = 7;\n');
    f.close();

    eq(7, (await import(`${dir}/plain.js`)).v);
  },

  'teardown'() {
    hooks.deregister();
    exec(['rm', '-rf', dir]);
  },
});
