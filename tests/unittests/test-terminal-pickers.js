// @portable: also run on node, bun and deno by ctest (tests/deno-import-map.json for deno)
/* lib/terminal/widgets.js color pickers: palettePicker, paletteKey, rgbPicker, rgbKey, xterm256Rgb. */
import { hex, paletteKey, palettePicker, rgbKey, rgbPicker, xterm256Rgb } from '../../lib/terminal/widgets.js';
import { decodeKeys, stripAnsi } from '../../lib/terminal.js';
import { assert, eq, tests } from '../../lib/tinytest.js';

/* the key of one SGR mouse report: button code b, 1-based column x and row y */
const mouse = (b, x, y, up = false) => decodeKeys(`\x1b[<${b};${x};${y}${up ? 'm' : 'M'}`).keys[0].key;

tests({
  'hex: two digits per channel'() {
    eq(hex([0, 128, 255]), '#0080ff');
    eq(hex([255, 0, 0]), '#ff0000');
    eq(hex([8, 8, 8]), '#080808');
  },

  'xterm256Rgb: system, cube and gray ramp'() {
    eq(String(xterm256Rgb(9)), '255,0,0');
    eq(String(xterm256Rgb(16)), '0,0,0');
    eq(String(xterm256Rgb(196)), '255,0,0');
    eq(String(xterm256Rgb(21)), '0,0,255');
    eq(String(xterm256Rgb(231)), '255,255,255');
    eq(String(xterm256Rgb(232)), '8,8,8');
    eq(String(xterm256Rgb(255)), '238,238,238');
  },

  'xterm256Rgb throws outside 0-255'() {
    for(const n of [-1, 256, 1.5, '3']) {
      let err;
      try {
        xterm256Rgb(n);
      } catch(e) {
        err = e;
      }
      assert(err instanceof RangeError);
    }
  },

  'palettePicker: 16 rows of 16 swatches and a status row'() {
    const lines = palettePicker(196);

    eq(lines.length, 17);
    for(const l of lines.slice(0, 16)) eq(stripAnsi(l).length, 32);
    eq(stripAnsi(lines[16]), '196  #ff0000  rgb(255, 0, 0)');
    eq(stripAnsi(lines[12]).indexOf('[]'), 8);
    assert(lines[0].includes('\x1b[48;5;0m'));
    eq(palettePicker(0, { status: false }).length, 16);
  },

  'paletteKey moves and clamps'() {
    eq(paletteKey(0, { name: 'down' }), 16);
    eq(paletteKey(0, { name: 'left' }), 0);
    eq(paletteKey(255, { name: 'right' }), 255);
    eq(paletteKey(250, { name: 'pagedown' }), 255);
    eq(paletteKey(100, { name: 'home' }), 0);
    eq(paletteKey(100, { name: 'end' }), 255);
    eq(paletteKey(7, { name: 'x' }), 7);
  },

  'rgbPicker: three sliders, a marker each, and the hex'() {
    const lines = rgbPicker({ rgb: [255, 136, 0], channel: 1 }, { width: 16 });

    eq(lines.length, 4);
    eq(stripAnsi(lines[0]).length, 2 + 16 + 4);
    eq(stripAnsi(lines[0]).indexOf('┃'), 2 + 15);
    eq(stripAnsi(lines[2]).indexOf('┃'), 2);
    eq(stripAnsi(lines[3]).trim(), '#ff8800');
    assert(lines[3].includes('\x1b[48;2;255;136;0m'));
  },

  'rgbKey changes the channel and the value'() {
    const s = { rgb: [0, 0, 0], channel: 0 };

    eq(String(rgbKey(s, { name: 'right' }).rgb), '1,0,0');
    eq(String(rgbKey(s, { name: 'right', shift: true }).rgb), '16,0,0');
    eq(String(rgbKey(s, { name: 'left' }).rgb), '0,0,0');
    eq(String(rgbKey(s, { name: 'pageup' }).rgb), '16,0,0');
    eq(String(rgbKey(s, { name: 'end' }).rgb), '255,0,0');
    eq(rgbKey(s, { name: 'down' }).channel, 1);
    eq(rgbKey(s, { name: 'up' }).channel, 2);
    eq(rgbKey(s, { name: 'tab', shift: true }).channel, 2);
    eq(String(s.rgb), '0,0,0');
  },

  'paletteKey: a click selects the swatch under it, relative to at'() {
    const at = { row: 5, col: 10 };

    eq(paletteKey(0, mouse(0, 10, 5), at), 0);
    eq(paletteKey(0, mouse(0, 11, 5), at), 0);
    eq(paletteKey(0, mouse(0, 12, 5), at), 1);
    eq(paletteKey(0, mouse(0, 41, 20), at), 255);
    eq(paletteKey(7, mouse(0, 12, 6), at), 17);
    eq(paletteKey(7, mouse(32, 14, 7), at), 34);
  },

  'paletteKey: outside the grid, release and other buttons leave it'() {
    const at = { row: 5, col: 10 };

    eq(paletteKey(7, mouse(0, 9, 5), at), 7);
    eq(paletteKey(7, mouse(0, 42, 5), at), 7);
    eq(paletteKey(7, mouse(0, 10, 4), at), 7);
    eq(paletteKey(7, mouse(0, 10, 21), at), 7);
    eq(paletteKey(7, mouse(0, 12, 6, true), at), 7);
    eq(paletteKey(7, mouse(2, 12, 6), at), 7);
  },

  'paletteKey: the wheel moves a row'() {
    eq(paletteKey(40, mouse(64, 1, 1)), 24);
    eq(paletteKey(40, mouse(65, 1, 1)), 56);
    eq(paletteKey(3, mouse(64, 1, 1)), 0);
  },

  'rgbKey: a click on a slider row picks the channel and the value'() {
    const at = { row: 2, col: 3, width: 32 };
    const s = { rgb: [10, 20, 30], channel: 0 };
    let n = rgbKey(s, mouse(0, 3 + 2 + 31, 4), at);

    eq(n.channel, 2);
    eq(String(n.rgb), '10,20,255');

    n = rgbKey(s, mouse(0, 3 + 2, 3), at);
    eq(n.channel, 1);
    eq(String(n.rgb), '10,0,30');

    eq(rgbKey(s, mouse(0, 3 + 2 + 16, 2), at).rgb[0], 132);
  },

  'rgbKey: the label and the value text only pick the channel'() {
    const at = { row: 1, col: 1, width: 32 };
    const s = { rgb: [10, 20, 30], channel: 0 };

    eq(String(rgbKey(s, mouse(0, 1, 2), at).rgb), '10,20,30');
    eq(rgbKey(s, mouse(0, 1, 2), at).channel, 1);
    eq(String(rgbKey(s, mouse(0, 1 + 2 + 32 + 1, 3), at).rgb), '10,20,30');
  },

  'rgbKey: a drag keeps the channel and clamps outside the slider'() {
    const at = { row: 1, col: 1, width: 32 };
    const s = { rgb: [10, 20, 30], channel: 1 };

    eq(String(rgbKey(s, mouse(32, 200, 1), at).rgb), '10,255,30');
    eq(String(rgbKey(s, mouse(32, 1, 9), at).rgb), '10,0,30');
    eq(rgbKey(s, mouse(32, 5, 9), at).channel, 1);
  },

  'rgbKey: release, outside rows and the swatch row change nothing'() {
    const at = { row: 1, col: 1, width: 32 };
    const s = { rgb: [10, 20, 30], channel: 1 };

    eq(String(rgbKey(s, mouse(0, 10, 1, true), at).rgb), '10,20,30');
    eq(String(rgbKey(s, mouse(0, 10, 4), at).rgb), '10,20,30');
    eq(rgbKey(s, mouse(0, 10, 4), at).channel, 1);
  },

  'rgbKey: the wheel changes the channel under it'() {
    const at = { row: 1, col: 1 };
    const s = { rgb: [10, 20, 30], channel: 0 };

    eq(String(rgbKey(s, mouse(64, 5, 3), at).rgb), '10,20,31');
    eq(rgbKey(s, mouse(64, 5, 3), at).channel, 2);
    eq(String(rgbKey(s, mouse(65, 5, 1), at).rgb), '9,20,30');
    eq(String(rgbKey(s, mouse(68, 5, 1), at).rgb), '26,20,30');
    eq(String(rgbKey(s, mouse(65, 5, 9), at).rgb), '9,20,30');
  },

  'a click on a slider cell puts the marker in that cell'() {
    const at = { row: 1, col: 1, width: 32 };

    for(let k = 0; k < 32; k++) {
      const n = rgbKey({ rgb: [0, 0, 0], channel: 0 }, mouse(0, 3 + k, 1), at);

      eq(stripAnsi(rgbPicker(n, { width: 32 })[0]).indexOf('┃'), 2 + k);
    }
  },
});
