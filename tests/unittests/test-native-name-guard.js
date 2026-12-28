/* a bare import of a name that is a native module of this tree is never
 * served by the lib/<name>.js polyfill of the same name */
import { getenv, getenviron, loadFile } from 'std';
import { getpid, open, O_WRONLY, O_CREAT, O_TRUNC, exec, close, remove } from 'os';
import { eq, tests } from '../../lib/tinytest.js';

const lib = new URL('../../lib', import.meta.url).pathname;
const native = f => String(f).includes('[native code]');

/* runs code in a child qjsm whose module path is only dir, prints its output */
function run(dir, code) {
  const file = `${getenv('TMPDIR') ?? '/tmp'}/native-guard-${getpid()}.txt`;
  const fd = open(file, O_WRONLY | O_CREAT | O_TRUNC, 0o644);
  const env = getenviron();

  env.QUICKJS_MODULE_PATH = dir;
  exec([process.execPath, '-e', code], { stdout: fd, stderr: fd, env, block: true });
  close(fd);

  const out = loadFile(file);

  remove(file);
  return out.trim();
}

const probe = name => `import('${name}').then(m => console.log('OK'), e => console.log('FAIL'))`;

tests({
  'list resolves to the native module'() {
    return import('list').then(({ List }) => eq(native(List), true));
  },

  'tree_walker resolves to the native module'() {
    return import('tree_walker').then(({ TreeWalker }) => eq(native(TreeWalker), true));
  },

  'the polyfill alone is refused for a native name'() {
    eq(run(lib, probe('list')), 'FAIL');
  },

  'a JS-only module still loads from lib'() {
    eq(run(lib, probe('tinytest')), 'OK');
  },
});
