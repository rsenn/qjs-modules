/* --help of utilities whose other behaviour has no test. */
import { readFileSync, unlinkSync } from 'fs';
import { getpid, open, O_WRONLY, O_CREAT, O_TRUNC, exec, close } from 'os';
import { resolve, dirname, join } from 'path';
import { getenv } from 'std';
import { assert, eq, tests } from '../../lib/tinytest.js';

const utilities = resolve(dirname(scriptArgs[0]), '../../utilities');
const log = join(getenv('TMPDIR') || '/tmp', `utility-help-${getpid()}.log`);

function help(script, arg) {
  const fd = open(log, O_WRONLY | O_CREAT | O_TRUNC, 0o644);
  const status = exec([process.execPath, join(utilities, script), arg], { stdout: fd, block: true });

  close(fd);
  return { status, text: readFileSync(log, 'utf-8') };
}

tests({
  '-h and --help print the help and succeed'() {
    for(const script of ['extract-structs.js', 'list-exports.js'])
      for(const arg of ['-h', '--help']) {
        const { status, text } = help(script, arg);

        eq(status, 0);
        assert(text.startsWith(`Usage: ${script} [OPTIONS] FILE`), text);
      }

    unlinkSync(log);
  },
});
