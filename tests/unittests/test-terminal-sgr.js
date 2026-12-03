/* lib/terminal/sgr.js: sgrCells(), sgrLines() */
import { sgrCells, sgrLines } from '../../lib/terminal/sgr.js';
import { style } from '../../lib/terminal/style.js';
import { assert, eq, tests } from '../../lib/tinytest.js';

tests({
  'round-trips style()'() {
    const c = sgrCells(style('ok', { fg: '#00ff00', bg: 3, bold: true }));

    eq(c.length, 2);
    eq(c[0].ch, 'o');
    eq(c[1].fg, '#00ff00');
    assert(c[1].bold && !c[1].dim);
  },
  'named colors and reset'() {
    const c = sgrCells('\x1b[31;44ma\x1b[mb\x1b[92mc\x1b[90md');

    eq(c[0].fg, 'red');
    eq(c[0].bg, 'blue');
    eq(c[1].fg, null);
    eq(c[2].fg, 10);
    eq(c[3].fg, 'gray');
  },
  'attributes on and off'() {
    const c = sgrCells('\x1b[1;2;3;4;7;9ma\x1b[22;23;24;27;29mb');

    assert(c[0].bold && c[0].dim && c[0].italic && c[0].underline && c[0].inverse && c[0].strike);
    assert(!c[1].bold && !c[1].dim && !c[1].italic && !c[1].underline && !c[1].inverse && !c[1].strike);
  },
  '39 and 49 default colors, 256 palette'() {
    const c = sgrCells('\x1b[38;5;200;48;5;17ma\x1b[39;49mb');

    eq(c[0].fg, 200);
    eq(c[0].bg, 17);
    eq(c[1].fg, null);
    eq(c[1].bg, null);
  },
  'other sequences and OSC give no cell'() {
    eq(sgrCells('\x1b[2Ja\x1b]0;title\x07b\x1b[1;1H').map(x => x.ch).join(''), 'ab');
  },
  'lines carry state, widths follow cells()'() {
    const l = sgrLines('\x1b[1ma\n世́');

    eq(l.length, 2);
    assert(l[1][0].bold);
    eq(l[1][0].w, 2);
    eq(l[1][1].w, 0);
  },
});
