/* nm-symbols.js --dead-code finds a function the compiler dropped. */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { resolve, dirname, join } from 'path';
import { exec } from 'os';
import { getenv } from 'std';
import { eq, tests } from '../../lib/tinytest.js';

const script = join(resolve(dirname(scriptArgs[0])), '../../utilities/nm-symbols.js');

tests({
  'dead code report'() {
    const dir = mkdtempSync((getenv('TMPDIR') || '/tmp') + '/nm-');

    try {
      mkdirSync(join(dir, 'src'));
      writeFileSync(join(dir, 'src/a.c'), 'int used(void) { return 1; }\nstatic int unused_one(void) { return 2; }\nint keep(void) { return used(); }\n');
      eq(exec(['cc', '-O2', '-fno-inline', '-shared', '-fPIC', '-o', 'a.so', 'src/a.c'], { cwd: dir, block: true }), 0);
      eq(exec([process.execPath, script, '--dead-code', '--source', 'src', '-o', 'report.json', '.'], { cwd: dir, block: true }), 0);

      const names = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf-8')).deadFunctions.map(f => f.name);

      eq(names.join(), 'unused_one');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
});
