/* test-spinner.js: when utilities/lib/spinner.js draws, and who ticks it */
import { createSpinner } from '../../utilities/lib/spinner.js';
import { progress, setProgress } from 'lang/progress.js';
import { lex } from 'lang/c.js';
import { assert, eq, tests } from '../../lib/tinytest.js';

/* a spinner on a clock the test moves, with what it wrote */
function fake() {
  const written = [],
    clock = { t: 0 };
  const busy = createSpinner({ write: s => written.push(s), now: () => clock.t });

  return { busy, written, clock };
}

const at = (clock, t) => {
  clock.t = t;
  progress();
};

await tests({
  'the step progress() names follows the label and stays'() {
    const { busy, written, clock } = fake();

    busy('opening f', () => {
      clock.t = 500;
      progress(false, 0.4, 'indexing a.c');
      at(clock, 600);
    });

    eq(written.join('|'), '\r⠋ opening f: indexing a.c 40%\x1b[K|\r⠙ opening f: indexing a.c 40%\x1b[K|\r\x1b[K');
  },
  'a line wider than the terminal is cut'() {
    const written = [],
      clock = { t: 0 };
    const busy = createSpinner({ write: s => written.push(s), now: () => clock.t, columns: () => 10 });

    busy('opening', () => at(clock, 500));

    eq(written[0], '\r⠋ opening\x1b[K');
  },
  'the lexer names the file it is in'() {
    const steps = [],
      before = setProgress((now, done, what) => steps.push(what));

    lex('int x;', 'a.c');
    setProgress(before);

    eq(steps[0], 'lexing a.c');
  },
  'work under 500 ms writes nothing'() {
    const { busy, written, clock } = fake();

    eq(
      busy('x', () => {
        at(clock, 499);
        return 7;
      }),
      7,
    );
    eq(written.length, 0);
  },
  'frames start at 500 ms, 100 ms apart, and the line is cleared'() {
    const { busy, written, clock } = fake();

    busy('reading', () => {
      for(const t of [500, 550, 600]) at(clock, t);
    });

    eq(written.join('|'), '\r⠋ reading\x1b[K|\r⠙ reading\x1b[K|\r\x1b[K');
  },
  'a label that is a function is asked for every frame'() {
    const { busy, written, clock } = fake();
    let n = 0;

    busy(
      () => `file ${++n}`,
      () => {
        for(const t of [500, 600]) at(clock, t);
      },
    );

    eq(written.join('|'), '\r⠋ file 1\x1b[K|\r⠙ file 2\x1b[K|\r\x1b[K');
  },
  'the label function gets the fraction progress() was given'() {
    const { busy, written, clock } = fake();

    busy(
      done => `at ${done}`,
      () => {
        clock.t = 500;
        progress(false, 0.25);
      },
    );

    eq(written[0], '\r⠋ at 0.25\x1b[K');
  },
  'a row is drawn with the cursor saved'() {
    const { busy, written, clock } = fake();

    busy('x', () => at(clock, 900), { row: 24 });

    eq(written[0], '\x1b7\x1b[24;1H⠋ x\x1b[K\x1b8');
    eq(written[1], '\x1b7\x1b[24;1H\x1b[K\x1b8');
  },
  'an inner busy() keeps the label and the time of the outer one'() {
    const { busy, written, clock } = fake();

    busy('outer', () => {
      at(clock, 400);
      busy('inner', () => at(clock, 500));
    });

    eq(written.length, 2);
    assert(written[0].includes('outer'));
  },
  'a throw removes the hook and the line'() {
    const { busy, written, clock } = fake();
    let caught = false;

    try {
      busy('x', () => {
        at(clock, 600);
        throw new Error('no');
      });
    } catch(e) {
      caught = true;
    }

    progress();
    assert(caught);
    eq(written.length, 2);
  },
  'progress(true) draws before the delay'() {
    const { busy, written } = fake();

    busy('clang', () => progress(true));

    eq(written.length, 2);
  },
  'lex() calls the hook while it reads'() {
    let calls = 0;

    setProgress(() => calls++);

    try {
      lex('int a;\n'.repeat(3000), 'a.c');
    } finally {
      setProgress(null);
    }

    assert(calls > 2);
  },
});
