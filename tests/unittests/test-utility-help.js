/* --help of utilities whose other behaviour has no test. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as std from 'std';
import { assert, eq, tests } from '../../lib/tinytest.js';

const utilities = path.resolve(path.dirname(scriptArgs[0]), '../../utilities');
const log = path.join(std.getenv('TMPDIR') || '/tmp', `utility-help-${os.getpid()}.log`);

function help(script, arg) {
  const fd = os.open(log, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644);
  const status = os.exec([process.execPath, path.join(utilities, script), arg], { stdout: fd, block: true });

  os.close(fd);
  return { status, text: fs.readFileSync(log, 'utf-8') };
}

tests({
  '-h and --help print the help and succeed'() {
    for(const script of ['extract-structs.js', 'list-exports.js'])
      for(const arg of ['-h', '--help']) {
        const { status, text } = help(script, arg);

        eq(status, 0);
        assert(text.startsWith(`Usage: ${script} [OPTIONS] FILE`), text);
      }

    fs.unlinkSync(log);
  },
});
