/* spinner.js: a progress indicator for work that blocks the JS thread.
 * depends on: lang/progress.js, whose hook draws the next frame.
 * rule: nothing is written before the work has taken delay milliseconds. */
import { out } from 'std';
import { setProgress } from 'lang/progress.js';

export const FRAMES = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';

const toTerminal = s => {
  out.puts(s);
  out.flush();
};

/* returns busy(label, fn, opts), which runs fn and returns its result.
 *
 *   string    label     or a function, asked for every frame with the fraction
 *                       done that progress() was given, if it was
 *   number    opts.row  screen row to draw in, 0 for the current line
 *
 * The outermost busy() owns the indicator, inner ones only run fn. */
export function createSpinner({ write = toTerminal, now = Date.now, delay = 500, every = 100 } = {}) {
  let active = false;

  return function busy(label, fn, { row = 0 } = {}) {
    if(active) return fn();

    const start = now();
    let frame = 0,
      last = null;

    const draw = (force, done) => {
      const t = now();

      if(!force && (last === null ? t - start < delay : t - last < every)) return;

      const text = `${FRAMES[frame++ % FRAMES.length]} ${typeof label == 'function' ? label(done) : label}\x1b[K`;

      write(row ? `\x1b7\x1b[${row};1H${text}\x1b8` : `\r${text}`);
      last = t;
    };
    const before = setProgress(draw);

    active = true;

    try {
      return fn();
    } finally {
      setProgress(before);
      active = false;
      if(last !== null) write(row ? `\x1b7\x1b[${row};1H\x1b[K\x1b8` : '\r\x1b[K');
    }
  };
}
