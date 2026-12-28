/* utilities/parse-ast.js: the LINE:COLUMN prefix of parse errors, and the
 * { offset, line, column } shape of loc in the printed tree. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { open, O_WRONLY, O_CREAT, O_TRUNC, exec, close } from 'os';
import { resolve, dirname, join } from 'path';
import { getenv } from 'std';
import { assert, eq, tests } from '../../lib/tinytest.js';

const script = resolve(dirname(scriptArgs[0]), '../../utilities/parse-ast.js');
const dir = mkdtempSync(join(getenv('TMPDIR') || '/tmp', 'parse-ast-'));
const write = (name, text) => writeFileSync(join(dir, name), text);
const read = name => readFileSync(join(dir, name), 'utf-8');

/* runs from `dir`, so the relative paths in the arguments are relative to it;
 * os.exec rather than child_process: output goes to a log file */
function run(...args) {
  const log = join(dir, 'run.log');
  const fd = open(log, O_WRONLY | O_CREAT | O_TRUNC, 0o644);
  const status = exec([process.execPath, script, ...args], { cwd: dir, stdout: fd, stderr: fd, block: true });

  close(fd);

  return { status, output: read('run.log') };
}

tests({
  'setup'() {
    write('g.ebnf', 'S = L { L } ;\nL = "a" | "b" ;\n');
    write('ok.txt', 'a\nb\n');
    write('bad.txt', 'a\nbX\n');
  },

  'a syntax error on line 2 gets a 2:2 prefix in the message'() {
    const r = run('-w', 'g.ebnf', 'bad.txt');

    eq(r.status, 1);
    assert(/^bad\.txt:2:2: /.test(r.output), r.output);
  },

  'loc is { offset, line, column }, in that order'() {
    const r = run('-w', 'g.ebnf', 'ok.txt');

    eq(r.status, 0, r.output);
    const loc = JSON.parse(r.output).loc.start;

    eq(JSON.stringify(Object.keys(loc)), JSON.stringify(['offset', 'line', 'column']));
    eq(JSON.stringify(loc), JSON.stringify({ offset: 0, line: 1, column: 1 }));
  },

  '--no-loc leaves out loc'() {
    const r = run('-w', '--no-loc', 'g.ebnf', 'ok.txt');

    eq(r.status, 0, r.output);
    eq(JSON.parse(r.output).loc, undefined);
  },

  'teardown'() {
    rmSync(dir, { recursive: true, force: true });
  },
});
