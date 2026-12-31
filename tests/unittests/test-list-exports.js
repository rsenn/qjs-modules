/* utilities/list-exports.js: the names it lists for a module. */
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { open, O_WRONLY, O_CREAT, O_TRUNC, exec, close } from 'os';
import { resolve, dirname, join } from 'path';
import { getenv } from 'std';
import { assert, eq, tests } from '../../lib/tinytest.js';

const here = dirname(scriptArgs[0]);
const script = resolve(here, '../../utilities/list-exports.js');
const fixtures = resolve(here, '../fixtures/list-exports');
const dir = mkdtempSync(join(getenv('TMPDIR') || '/tmp', 'list-exports-'));
const log = join(dir, 'run.log');

/* runs in the fixture directory, stdout only */
function run(...args) {
  const fd = open(log, O_WRONLY | O_CREAT | O_TRUNC, 0o644);
  const status = exec([process.execPath, script, '-q', ...args], { cwd: fixtures, stdout: fd, block: true });

  close(fd);
  eq(status, 0);
  return readFileSync(log, 'utf-8').trim();
}

const names = (...args) => run('-R', ...args).split('\n').join(' ');

tests({
  'declarations, default and export lists'() {
    eq(run('all.js'), "import { default as all, alpha, Gamma, beta, delta, x, z } from './all.js'");
  },
  '-e writes an export statement, -s sorts'() {
    eq(run('-e', '-s', 'all.js'), "export { alpha, beta, default as all, delta, Gamma, x, z } from './all.js'");
  },
  '-I and -X select names'() {
    eq(names('-I', '^a', '-I', '^g', 'all.js'), 'alpha Gamma');
    eq(names('-X', 'ta$', 'all.js'), 'default as all alpha Gamma x z');
  },
  'every name of a declaration list and a destructuring'() {
    eq(names('multi.js'), 'a b e g h i j');
  },
  'export * from adds the names of that file'() {
    eq(names('re.js'), 'one two ns first');
  },
  '-f keeps the names used as identifiers in a file'() {
    eq(names('-f', 'leaf.js', 're.js'), 'one two');
  },
  '-r writes the path relative to a directory or a file'() {
    eq(run('-r', '..', 'leaf.js'), "import { one, two } from './list-exports/leaf.js'");
    eq(run('-r', 'all.js', 'leaf.js'), "import { one, two } from './leaf.js'");
  },
  'a module name lists the exports of that module'() {
    assert(/^import \{ .*default as path.*dirname.* \} from 'path'$/.test(run('path')));
  },
  cleanup() {
    rmSync(dir, { recursive: true, force: true });
  },
});
