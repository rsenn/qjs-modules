import { scanFiles } from '../../utilities/source-scanner.js';
import { eq, tests } from '../../lib/tinytest.js';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { getenv } from 'std';

tests({
  'scanFiles() reports a use in a file before the declaring one'() {
    const dir = mkdtempSync((getenv('TMPDIR') || '/tmp') + '/source-scanner-'),
      a = dir + '/a.c',
      b = dir + '/b.c';

    writeFileSync(a, 'void f(void) { int x; g(); }\n');
    writeFileSync(b, 'void g(void) { f(); }\n');

    try {
      for(const files of [
        [a, b],
        [b, a],
      ]) {
        const refs = [...scanFiles(files, [])].filter(r => r.type == 'ref');

        eq('f g', refs.map(r => r.name).sort().join(' '));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
});
