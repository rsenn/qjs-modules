/* utilities/doc-api.js: --help. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as std from 'std';
import { assert, eq, tests } from '../../lib/tinytest.js';

const script = path.resolve(path.dirname(scriptArgs[0]), '../../utilities/doc-api.js');
const log = path.join(std.getenv('TMPDIR') || '/tmp', `doc-api-${os.getpid()}.log`);

tests({
  '-h and --help print the help and succeed'() {
    for(const arg of ['-h', '--help']) {
      const fd = os.open(log, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644);

      eq(os.exec([process.execPath, script, arg], { stdout: fd, block: true }), 0);
      os.close(fd);
      assert(/^Usage: doc-api\.js \[-n\] SURFACE_DIR/.test(fs.readFileSync(log, 'utf-8')));
    }

    fs.unlinkSync(log);
  },
});
