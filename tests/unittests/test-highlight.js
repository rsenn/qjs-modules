/* highlight.js: the tokens cover the input once. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { resolve, dirname, join } from 'path';
import { exec } from 'os';
import { getenv } from 'std';
import { eq, tests } from '../../lib/tinytest.js';

const script = join(resolve(dirname(scriptArgs[0]), '../../utilities'), 'highlight.js');

tests({
  'the text after astral characters is not repeated'() {
    const dir = mkdtempSync((getenv('TMPDIR') || '/tmp') + '/highlight-'),
      src = '/* ' + '\u{1f600}'.repeat(6) + ' */\nint f(void) { return 1; }\n';

    try {
      writeFileSync(dir + '/a.c', src);
      eq(exec([process.execPath, script, '-f', 'json', '-o', dir + '/a.json', dir + '/a.c'], { block: true }), 0);

      const [{ tokens }] = JSON.parse(readFileSync(dir + '/a.json', 'utf-8'));

      eq(tokens.map(t => t.text).join(''), src);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },

  'html output escapes quotes'() {
    const dir = mkdtempSync((getenv('TMPDIR') || '/tmp') + '/highlight-');

    try {
      writeFileSync(dir + '/a.c', 'char* s = "<a&b>";\nchar c = \'c\';\n');
      eq(exec([process.execPath, script, '-f', 'html', '-F', '-o', dir + '/a.html', dir + '/a.c'], { block: true }), 0);

      const html = readFileSync(dir + '/a.html', 'utf-8');

      eq(html.includes('&quot;&lt;a&amp;b&gt;&quot;'), true);
      eq(html.includes('&#x27;c&#x27;'), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
});
