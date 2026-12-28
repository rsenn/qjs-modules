/* utilities/jsonpp.js: -w rewrites a file in place, atomically, keeping its mode;
 * a file that fails to parse is left untouched. */
import { mkdtempSync, rmSync, writeFileSync, readFileSync, statSync, readdirSync, chmodSync } from 'fs';
import { resolve, dirname, join } from 'path';
import { exec } from 'os';
import { getenv } from 'std';
import { eq, assert, tests } from '../../lib/tinytest.js';

const script = resolve(dirname(scriptArgs[0]), '../../utilities/jsonpp.js');
const dir = mkdtempSync(join(getenv('TMPDIR') || '/tmp', 'jsonpp-'));
const write = (name, text, mode) => {
  writeFileSync(join(dir, name), text);
  if(mode) chmodSync(join(dir, name), mode);
};
const read = name => readFileSync(join(dir, name), 'utf8');
const mode = name => statSync(join(dir, name)).mode;
const files = () => readdirSync(dir).sort();

/* runs from `dir`, so the relative paths in the arguments are relative to it */
function run(...args) {
  return exec([process.execPath, script, '-w', ...args], { cwd: dir, block: true });
}

tests({
  '-w rewrites the file, keeping its mode'() {
    write('in.json', '{"a":[1,2]}', 0o600);
    eq(run('in.json'), 0);
    eq(read('in.json'), '{\n  "a": [\n    1,\n    2\n  ]\n}\n');
    eq(mode('in.json') & 0o7777, 0o600);
    eq(files().join(' '), 'in.json');
  },
  'a file that fails to parse is left untouched'() {
    const bytes = Buffer.from('{"a": [1,}');
    write('bad.json', bytes);
    eq(run('bad.json'), 1);
    eq(readFileSync(join(dir, 'bad.json')).equals(bytes), true);
  },
  'cleanup'() {
    rmSync(dir, { recursive: true, force: true });
  },
});
