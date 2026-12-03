/* terminal/sgr.js: sgrCells(), sgrLines(): a styled string back into cells.
 * depends on: terminal/core (cells).
 * rule: inverse of style(), state carries across the string until reset. */

import { cells } from 'terminal/core';

const NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
const ATTRS = { 1: 'bold', 2: 'dim', 3: 'italic', 4: 'underline', 7: 'inverse', 9: 'strike' };
const OFF = { 23: 'italic', 24: 'underline', 27: 'inverse', 29: 'strike' };
const SGR_SEQ = /^\x1b\[([\d;]*)m$/;
const hex = n => n.toString(16).padStart(2, '0');

const initial = () => ({ fg: null, bg: null, bold: false, dim: false, italic: false, underline: false, inverse: false, strike: false });

/* applies the parameters of one SGR sequence to state */
function apply(state, params) {
  const p = params === '' ? [0] : params.split(';').map(n => (n === '' ? 0 : +n));

  for(let i = 0; i < p.length; i++) {
    const c = p[i];

    if(c == 0) Object.assign(state, initial());
    else if(c in ATTRS) state[ATTRS[c]] = true;
    else if(c == 22) state.bold = state.dim = false;
    else if(c in OFF) state[OFF[c]] = false;
    else if(c >= 30 && c <= 37) state.fg = NAMES[c - 30];
    else if(c >= 40 && c <= 47) state.bg = NAMES[c - 40];
    else if(c == 90) state.fg = 'gray';
    else if(c >= 91 && c <= 97) state.fg = c - 82;
    else if(c >= 100 && c <= 107) state.bg = c - 92;
    else if(c == 39) state.fg = null;
    else if(c == 49) state.bg = null;
    else if(c == 38 || c == 48) {
      const key = c == 38 ? 'fg' : 'bg';

      if(p[i + 1] == 5) {
        state[key] = p[i + 2] ?? 0;
        i += 2;
      } else if(p[i + 1] == 2) {
        state[key] = '#' + [p[i + 2], p[i + 3], p[i + 4]].map(n => hex((n ?? 0) & 255)).join('');
        i += 4;
      }
    }
  }
}

/* sgrLines(text): the cells of text per line, SGR state tracked
 *
 *   sgrLines(style('ok', { fg: '#00ff00', bold: true }))
 *   // [[{ ch: 'o', w: 1, fg: '#00ff00', bold: true, ... }, { ch: 'k', ... }]]
 *
 * a cell is { ch, w, fg, bg, bold, dim, italic, underline, inverse, strike }:
 * ch one character, w its width as cells() reports it (0 for a combining
 * mark, 2 for wide). fg and bg are '#rrggbb', a palette number, a color name
 * (30-37, 90 gray) or null. 91-97 and 101-107 give palette numbers 9-15 and
 * 8-15. other sequences and OSC give no cell, a newline starts a new line. */
export function sgrLines(text) {
  const state = initial();
  const lines = [[]];

  for(const [ch, w] of cells(String(text))) {
    if(w < 0) {
      const m = SGR_SEQ.exec(ch);

      if(m) apply(state, m[1]);
    } else if(ch == '\n') lines.push([]);
    else lines[lines.length - 1].push({ ch, w, ...state });
  }

  return lines;
}

/* sgrCells(text): the cells of text as one flat array, newlines dropped */
export const sgrCells = text => sgrLines(text).flat();
