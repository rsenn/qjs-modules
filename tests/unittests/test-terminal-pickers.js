// @portable: also run on node, bun and deno by ctest (tests/deno-import-map.json for deno)
/* lib/terminal/widgets.js color pickers: palettePicker, paletteKey, rgbPicker, rgbKey, xterm256Rgb. */
import { paletteKey, palettePicker, rgbKey, rgbPicker, xterm256Rgb } from '../../lib/terminal/widgets.js';
import { stripAnsi } from '../../lib/terminal.js';
import { assert, eq, tests } from '../../lib/tinytest.js';

tests({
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
});
