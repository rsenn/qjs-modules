/* utilities/doc-api.js: --help. */
import { readFileSync, unlinkSync } from 'fs';
import { getpid, open, O_WRONLY, O_CREAT, O_TRUNC, exec, close } from 'os';
import { resolve, dirname, join } from 'path';
import { getenv } from 'std';
import { assert, eq, tests } from '../../lib/tinytest.js';

const script = resolve(dirname(scriptArgs[0]), '../../utilities/doc-api.js');
const log = join(getenv('TMPDIR') || '/tmp', `doc-api-${getpid()}.log`);

tests({
  '-h and --help print the help and succeed'() {
    for(const arg of ['-h', '--help']) {
      const fd = open(log, O_WRONLY | O_CREAT | O_TRUNC, 0o644);

      eq(exec([process.execPath, script, arg], { stdout: fd, block: true }), 0);
      close(fd);
      assert(/^Usage: doc-api\.js \[-n\] SURFACE_DIR/.test(readFileSync(log, 'utf-8')));
    }

    unlinkSync(log);
  },
});
