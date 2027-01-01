/* spinner.js: a progress indicator for work that blocks the JS thread.
 * depends on: lang/progress.js, whose hook draws the next frame.
 * rule: nothing is written before the work has taken delay milliseconds. */
import { ttyGetWinSize } from 'os';
import { out } from 'std';
import { setProgress } from 'lang/progress.js';

export const FRAMES = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';

const toTerminal = s => {
  out.puts(s);
  out.flush();
};

const terminalColumns = () => ttyGetWinSize(1)?.[0] ?? 80;

/* returns busy(label, fn, opts), which runs fn and returns its result.
 *
 *   string    label     or a function, asked for every frame with the fraction
 *                       done that progress() was given, if it was
 *   number    opts.row  screen row to draw in, 0 for the current line
 *
 * What progress() says is being done follows the label, cut to the width.
 * The outermost busy() owns the indicator, inner ones only run fn. */
export function createSpinner({ write = toTerminal, now = Date.now, delay = 500, every = 100, columns = terminalColumns } = {}) {
  let active = false;

  return function busy(label, fn, { row = 0 } = {}) {
    if(active) return fn();

    const start = now();
    let frame = 0,
      last = null,
      step = '';

    const draw = (force, done, what) => {
      const t = now();

      if(what) step = done === undefined ? what : `${what} ${Math.floor(done * 100)}%`;

      if(!force && (last === null ? t - start < delay : t - last < every)) return;

      const line = [typeof label == 'function' ? label(done) : label, step].filter(Boolean).join(': ');
      /* a line that wraps would scroll the bottom row away */
      const text = `${FRAMES[frame++ % FRAMES.length]} ${line.slice(0, columns() - 3)}\x1b[K`;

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
