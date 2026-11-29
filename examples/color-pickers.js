#!/usr/bin/env qjsm
/* color-pickers.js: the xterm 256-color and 24-bit color pickers of terminal/widgets, keyboard and mouse.
 * depends on: terminal (palettePicker, paletteKey, rgbPicker, rgbKey, decodeKeys, mouseEnable).
 * rule: the widgets only build lines and reduce keys, this script owns the tty, the loop and the focus.
 *
 *   qjsm examples/color-pickers.js    # q, esc or ctrl-c quits and prints the chosen colors
 *   needs a qjsm built after the picker widgets were added, older ones lack them
 */

import process from 'process';
import { EAGAIN, alternateScreen, cursorHide, cursorShow, decodeKeys, disableRawMode, enableRawMode, mouseDisable, mouseEnable, paletteKey, palettePicker, rgbKey, rgbPicker, style, ttyRead, ttyWrite, xterm256Rgb } from 'terminal';

const out = process.stdout;
const write = s => ttyWrite(out, s);

/* where each picker sits on screen, 1-based, and the one that gets the keys */
const PALETTE = { row: 3, col: 2 };
const RGB = { row: 3, col: 38, width: 32 };

const state = { index: 196, rgb: [255, 136, 0], channel: 0, focus: 'palette' };

const hex = rgb => '#' + rgb.map(v => v.toString(16).padStart(2, '0')).join('');

/* the picker a mouse report starts on, null outside both */
function pickerAt({ x, y }) {
  if(y >= PALETTE.row && y < PALETTE.row + 17 && x >= PALETTE.col && x < PALETTE.col + 32) return 'palette';
  if(y >= RGB.row && y < RGB.row + 4 && x >= RGB.col && x < RGB.col + 2 + RGB.width + 4) return 'rgb';

  return null;
}

/* the whole frame as one string, every line placed with an absolute cursor move */
function frame() {
  const at = (row, col, line) => `\x1b[${row};${col}H${line}`;
  const title = (name, on) => style(name, { bold: true, inverse: on });
  let s = '\x1b[2J';

  s += at(1, PALETTE.col, title(' 256 colors ', state.focus == 'palette'));
  s += at(1, RGB.col, title(' 24-bit RGB ', state.focus == 'rgb'));
  palettePicker(state.index).forEach((line, k) => (s += at(PALETTE.row + k, PALETTE.col, line)));
  rgbPicker(state, { width: RGB.width }).forEach((line, k) => (s += at(RGB.row + k, RGB.col, line)));
  s += at(PALETTE.row + 19, PALETTE.col, style('click or drag a swatch or a slider, wheel to step', { dim: true }));
  s += at(PALETTE.row + 20, PALETTE.col, style('arrows move, tab switches picker, c copies 256 -> RGB, q quits', { dim: true }));

  return s;
}

/* the new state after one decoded key */
function update({ key }) {
  const mouse = key.mouse;
  const picked = mouse?.action == 'press' || mouse?.action == 'wheel' ? pickerAt(mouse) : null;

  if(picked) state.focus = picked;
  if(key.name == 'tab') {
    /* tab walks the RGB channels, then moves on to the other picker */
    if(state.focus == 'palette') state.focus = 'rgb';
    else if(state.channel == (key.shift ? 0 : 2)) state.focus = 'palette';
    else Object.assign(state, rgbKey(state, key, RGB));

    return;
  }

  if(key.name == 'c') {
    state.rgb = xterm256Rgb(state.index);
    return;
  }

  if(state.focus == 'palette') state.index = paletteKey(state.index, key, PALETTE);
  else Object.assign(state, rgbKey(state, key, RGB));
}

async function main() {
  const decoder = new TextDecoder();
  const buf = new ArrayBuffer(256);
  let rest = '';

  enableRawMode(0);
  cursorHide(out);
  mouseEnable(out, 'drag');

  try {
    await alternateScreen(out, async () => {
      write(frame());

      for(;;) {
        const n = ttyRead(0, buf, 0, buf.byteLength);

        if(n == -EAGAIN) {
          await new Promise(r => setTimeout(r, 10));
          continue;
        }

        if(n <= 0) return;

        const { keys, rest: more } = decodeKeys(rest + decoder.decode(new Uint8Array(buf, 0, n), { stream: true }), true);

        rest = more;

        for(const k of keys) {
          if(k.key.name == 'escape' || k.key.name == 'q' || (k.key.ctrl && k.key.name == 'c')) return;

          update(k);
        }

        write(frame());
      }
    });
  } finally {
    mouseDisable(out);
    cursorShow(out);
    disableRawMode(0);
  }

  const picked = xterm256Rgb(state.index);

  console.log(`256 color ${state.index}  ${hex(picked)}`);
  console.log(`RGB       ${hex(state.rgb)}  rgb(${state.rgb.join(', ')})`);
  process.exit(0);
}

main();
