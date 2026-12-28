/* lib/bun.js and lib/node.js: the network globals from qjs-lws, only when it is installed, qjsm only */
import { getpid, open, O_WRONLY, O_CREAT, O_TRUNC, exec, close, remove } from 'os';
import { getenv, getenviron, loadFile } from 'std';
import { eq, tests } from '../../lib/tinytest.js';

/* only qjs-lws has these, URL and AbortController come from lib/node.js too */
const NAMES = ['fetch', 'Request', 'Response', 'Headers', 'FormData'];

/* stdout of qjsm -e code, run with the default module path */
function child(code) {
  const file = `${getenv('TMPDIR') ?? '/tmp'}/bun-network-${getpid()}.txt`;
  const fd = open(file, O_WRONLY | O_CREAT | O_TRUNC, 0o644);
  const env = getenviron();

  delete env.QUICKJS_MODULE_PATH;
  exec([process.execPath, '-e', code], { stdout: fd, env, block: true });
  close(fd);

  const out = loadFile(file);

  remove(file);
  return out.trim();
}

tests({
  'no global when qjs-lws is not in the module path'() {
    if(locateModule('fetch')) return;

    for(const name of NAMES) eq(false, name in globalThis, name);
    eq(undefined, Bun.serve);
    eq(undefined, Bun.fetch);
  },

  /* skipped when qjs-lws is not installed in the default module path */
  'qjs-lws globals load on first use, not at startup'() {
    const out = child(`
      if(locateModule('fetch')) {
        const before = moduleList.some(m => m.name.endsWith('serve.js'));
        const r = new Request(new URL('http://x/y?q=1'), { headers: new Headers({ a: '1' }) });

        console.log(before, r.url, r.headers.get('a'), Bun.fetch === fetch, typeof Bun.serve, 'path' in globalThis);
      }
    `);

    if(out) eq('false http://x/y?q=1 1 true function false', out);
  },

  'URL and URLSearchParams are not enumerable, as in Bun'() {
    const out = child(`
      if(locateModule('lws/url'))
        console.log(Object.keys(globalThis).filter(k => /^(URL|URLSearchParams|fetch)$/.test(k)).join());
    `);

    if(out) eq('fetch', out);
  },
});
