/* terminal/style.js: colors and SGR styling of strings: style(), gradient(), parseColor().
 * depends on: terminal.js (stringWidth, cells), terminal/internal.js (CSI, RESET).
 * rule: a styled string always ends with a reset, so it can be placed anywhere. */

import { cells, stringWidth } from 'terminal/core';
import { CSI, RESET } from 'terminal/internal';

const NAMED = { black: 30, red: 31, green: 32, yellow: 33, blue: 34, magenta: 35, cyan: 36, white: 37, gray: 90, grey: 90 };

const RGB_FN = /^rgba?\(\s*([^)]*)\)$/i;
const HSV_FN = /^hsva?\(\s*([^)]*)\)$/i;
const NUM = /^\s*(-?\d*\.?\d+)\s*(%?)\s*$/;

/* split "1,2,3" / "1 2 3" / "1 50% 3" into {v, pct} triples, null if malformed */
function channels(body) {
  const parts = body
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean);
  if(parts.length !== 3) return null;
  const out = [];
  for(const p of parts) {
    const m = NUM.exec(p);
    if(!m) return null;
    out.push({ v: parseFloat(m[1]), pct: m[2] === '%' });
  }
  return out;
}

/* HSV <-> RGB conversion helpers */
export function hsvToRgb(h, s, v) {
  h = ((h % 360) + 360) % 360;
  s = Math.max(0, Math.min(100, s)) / 100;
  v = Math.max(0, Math.min(100, v)) / 100;

  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  let r = 0,
    g = 0,
    b = 0;

  if(h < 60) [r, g, b] = [c, x, 0];
  else if(h < 120) [r, g, b] = [x, c, 0];
  else if(h < 180) [r, g, b] = [0, c, x];
  else if(h < 240) [r, g, b] = [0, x, c];
  else if(h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];

  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

export function rgbToHsv(r, g, b) {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;

  if(d !== 0) {
    if(max === r) h = ((g - b) / d) % 6;
    else if(max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h = Math.round(h * 60);
    if(h < 0) h += 360;
  }

  const s = max === 0 ? 0 : d / max;
  const v = max;
  return [h, Math.round(s * 100), Math.round(v * 100)];
}

const clamp255 = n => Math.max(0, Math.min(255, Math.round(n)));

/* [r, g, b] of '#rrggbb', '#rgb' or [r, g, b], null for anything else */
export function parseColor(c) {
  if(Array.isArray(c)) return c;

  if(typeof c == 'string') {
    const m = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(c);
    if(m) {
      const h = m[1].length == 3 ? [...m[1]].map(d => d + d).join('') : m[1];
      return [0, 2, 4].map(k => parseInt(h.slice(k, k + 2), 16));
    }

    const rgb = RGB_FN.exec(c);
    if(rgb) {
      const ch = channels(rgb[1]);
      if(!ch) return null;
      return ch.map(({ v, pct }) => clamp255(pct ? (v / 100) * 255 : v));
    }

    const hsv = HSV_FN.exec(c);
    if(hsv) {
      const ch = channels(hsv[1]);
      if(!ch) return null;
      // H is an angle (allow % ? no — reject % on H); S/V are 0-100 (or %)
      if(ch[0].pct) return null;
      const [h, s, v] = ch;
      return hsvToRgb(h.v, s.v, v.v); // hsvToRgb clamps s,v to 0-100
    }
  }

  return null;
}

/* SGR parameters of a color: '#ff8800' or [255, 136, 0] truecolor, 0-255 palette, a name */
export function colorCode(c, bg) {
  if(c === '') return '';

  const rgb = parseColor(c);

  if(rgb) return `${bg ? 48 : 38};2;${rgb.join(';')}`;
  if(typeof c == 'number') return `${bg ? 48 : 38};5;${c}`;
  if(c in NAMED) return String(NAMED[c] + (bg ? 10 : 0));

  throw new TypeError(`unknown color '${c}'`);
}

/* style(text, attrs): text with SGR attributes, reset after it
 *
 *   style('ok', { fg: '#00ff00', bold: true })   // '\x1b[1;38;2;0;255;0mok\x1b[0m'
 *
 * attrs: fg, bg (see colorCode), bold, dim, italic, underline, inverse,
 * strike. '' stays '', null attrs leave text as it is. */
export function style(text, attrs) {
  const { fg, bg, bold, dim, italic, underline, inverse, strike } = attrs ?? {};
  const codes = [
    bold && 1,
    dim && 2,
    italic && 3,
    underline && 4,
    inverse && 7,
    strike && 9,
    typeof fg == 'string' && fg !== '' ? colorCode(fg, false) : false,
    typeof bg == 'string' && bg !== '' ? colorCode(bg, true) : false,
  ].filter(Boolean);

  if(text === '' || !codes.length) return String(text);
  return `${CSI}${codes.join(';')}m${text}${RESET}`;
}

/* the color at t (0-1) on a gradient through stops */
function colorAt(stops, t) {
  if(stops.length == 1) return stops[0];

  const x = Math.max(0, Math.min(1, t)) * (stops.length - 1);
  const k = Math.min(Math.floor(x), stops.length - 2);
  const f = x - k;

  return stops[k].map((v, n) => Math.round(v + (stops[k + 1][n] - v) * f));
}

/* xterm's colors of the NAMED ones, a gradient mixes RGB values */
const NAMED_RGB = {
  black: '#000000',
  red: '#cd0000',
  green: '#00cd00',
  yellow: '#cdcd00',
  blue: '#0000ee',
  magenta: '#cd00cd',
  cyan: '#00cdcd',
  white: '#e5e5e5',
  gray: '#7f7f7f',
  grey: '#7f7f7f',
};

/* [r, g, b] of a gradient stop, a TypeError for an unknown color */
function stopColor(c) {
  const rgb = parseColor(NAMED_RGB[c] ?? c);

  if(!rgb) throw new TypeError(`unknown color '${c}'`);

  return rgb;
}

/* gradient(text, stops, bg): each column colored along stops, left to right
 *
 *   gradient(bigText('qjs'), ['#6ec3f4', '#c084fc', '#f9a8d4'])
 *
 * text is a string or an array of lines. lines share the columns, so a
 * banner gets one gradient across. spaces stay uncolored. */
export function gradient(text, stops, bg = false) {
  const lines = Array.isArray(text) ? text : String(text).split('\n');
  const width = Math.max(1, ...lines.map(stringWidth));
  const rgb = stops.map(stopColor);
  const out = lines.map(line => {
    let s = '',
      col = 0;

    for(const [t, w] of cells(line)) {
      if(w < 0 || t == ' ') s += t;
      else s += `${CSI}${bg ? 48 : 38};2;${colorAt(rgb, width > 1 ? col / (width - 1) : 0).join(';')}m${t}`;

      col += Math.max(0, w);
    }

    return s + RESET;
  });

  return Array.isArray(text) ? out : out.join('\n');
}
