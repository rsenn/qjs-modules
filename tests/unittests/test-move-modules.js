/* utilities/move-modules.js: moving a module rewrites the specifiers of its importers,
 * and a missing source is an error. */
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, statSync, chmodSync } from 'fs';
import { resolve, dirname, join } from 'path';
import { exec } from 'os';
import { getenv } from 'std';
import { eq, tests } from '../../lib/tinytest.js';

const script = resolve(dirname(scriptArgs[0]), '../../utilities/move-modules.js');
const dir = mkdtempSync(join(getenv('TMPDIR') || '/tmp', 'move-modules-'));
const write = (name, text) => writeFileSync(join(dir, name), text);
const read = name => readFileSync(join(dir, name), 'utf8');

/* runs from `dir`, so the relative paths in the arguments are relative to it; output is discarded */
function run(...args) {
  return exec([process.execPath, script, ...args], { cwd: dir, block: true });
}

tests({
  'setup'() {
    write('a.js', 'export const a = 1;\n');
    write('main.js', "import { a } from './a.js';\nconsole.log(a);\n");
    chmodSync(join(dir, 'main.js'), 0o755);
  },
  'moving a module rewrites the specifiers of its importers'() {
    eq(run('-r', '.', 'a.js', 'sub.js'), 0);
    eq(existsSync(join(dir, 'sub.js')), true);
    eq(existsSync(join(dir, 'a.js')), false);
    eq(read('main.js'), "import { a } from './sub.js';\nconsole.log(a);\n");
    eq(statSync(join(dir, 'main.js')).mode & 0o7777, 0o755);
  },
  'a missing source exits non-zero'() {
    eq(run('-r', '.', 'nope.js', 'n.js'), 1);
  },
  'cleanup'() {
    rmSync(dir, { recursive: true, force: true });
  },
});
