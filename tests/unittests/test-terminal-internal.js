/* lib/terminal/internal.js: the qjsm backend is picked without scriptArgs too */
import { exec } from 'os';
import { eq, tests } from '../../lib/tinytest.js';

tests({
  'terminal/pty loads under qjsm -e'() {
    const code = `import('terminal/pty').then(() => 0, () => import('std').then(std => std.exit(1)))`;

    eq(exec([process.execPath, '-e', code], { block: true }), 0);
  },
});
