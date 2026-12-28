import { scanFiles } from '../../utilities/source-scanner.js';
import { eq, tests } from '../../lib/tinytest.js';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { getenv } from 'std';

tests({
  'scanFiles() reads #if conditions after astral characters'() {
    const dir = mkdtempSync((getenv('TMPDIR') || '/tmp') + '/source-scanner-'),
      a = dir + '/a.c';

    writeFileSync(a, '/* \u{1f600}\u{1f600}\u{1f600} */\n#ifdef A\nvoid f(void) {}\n#endif\n');

    try {
      const [decl] = [...scanFiles([a], [])].filter(r => r.type == 'decl');

      eq(decl.conditions.join(), '#ifdef A');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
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
