// @portable: also run on node, bun and deno by ctest (tests/deno-import-map.json for deno)
/* lib/terminal.js sgrAfter(), wrapCells() and rewrapRows(): a line cut at the exact cell and a
 * history of screen rows cut again at another width. Native in textcode on qjsm, pure JS
 * elsewhere. Every table runs twice, on the exported function and on its pure JS twin, and a
 * seeded fuzz compares the two. */
import { rewrapRows, rewrapRowsJs, sgrAfter, sgrAfterJs, stringWidth, wrapCells, wrapCellsJs } from '../../lib/terminal.js';
import { assert, eq, tests } from '../../lib/tinytest.js';

const R = '\x1b[0m';
const RED = '\x1b[31m';
const BOLD = '\x1b[1m';
const same = (a, b, what) => eq(JSON.stringify(a), JSON.stringify(b), what);

const impls = [
  ['native or default', { sgrAfter, wrapCells, rewrapRows }],
  ['js twin', { sgrAfter: sgrAfterJs, wrapCells: wrapCellsJs, rewrapRows: rewrapRowsJs }],
];

const history = (lines, width, kind = 'out') => {
  const h = { rows: [], soft: [], kinds: [], owner: [] };

  for(const line of lines) {
    const parts = wrapCellsJs(line, width);

    parts.forEach((p, k) => {
      h.rows.push(p);
      h.soft.push(k < parts.length - 1);
      h.kinds.push(kind);
      h.owner.push(0);
    });
  }

  return h;
};

const table = {};

for(const [name, { sgrAfter, wrapCells, rewrapRows }] of impls) {
  Object.assign(table, {
    [`${name}: sgrAfter keeps the styles in effect`]() {
      eq(RED + BOLD, sgrAfter(`${RED}${BOLD}ab`));
      eq('', sgrAfter(`${BOLD}ab${R}`));
      eq('', sgrAfter(`${BOLD}ab\x1b[m`));
      eq(BOLD + '\x1b[32m', sgrAfter('ab\x1b[32m', BOLD));
      eq('', sgrAfter('plain'));
      eq('', sgrAfter(''));
    },

    [`${name}: sgrAfter skips escapes that are not a plain SGR`]() {
      eq(RED, sgrAfter(`${RED}\x1b[2K\x1b]0;title\x07\x1b[1:2m\x1b7`));
      eq('', sgrAfter('\x1b[2J\x1b[H'));
    },

    [`${name}: wrapCells cuts at the exact cell`]() {
      same(['ab', 'cd', 'e'], wrapCells('abcde', 2));
      same(['abcde'], wrapCells('abcde', 5));
      same(['abcde'], wrapCells('abcde', 80));
      same(['a', 'b', 'c'], wrapCells('abc', 1));
    },

    [`${name}: wrapCells gives one row for an empty line`]() {
      same([''], wrapCells('', 5));
    },

    [`${name}: wrapCells closes a color at the break and opens it again`]() {
      same([`${RED}ab${R}`, `${RED}c${R}`], wrapCells(`${RED}abc`, 2));
      same([`${RED}ab${R}`, `${RED}c${R}d`], wrapCells(`${RED}abc${R}d`, 2));
      same([`${RED}${BOLD}a${R}`, `${RED}${BOLD}b${R}`], wrapCells(`${RED}${BOLD}ab`, 1));
    },

    [`${name}: wrapCells keeps every escape and an SGR before a break goes to the row it follows`]() {
      same([`ab${RED}${R}`, `${RED}c${R}`], wrapCells(`ab${RED}c`, 2));
      same(['a\x1b[2Kb', 'c'], wrapCells('a\x1b[2Kbc', 2));
    },

    [`${name}: wrapCells never splits a wide character`]() {
      same(['漢', '字'], wrapCells('漢字', 2));
      same(['a', '漢', 'b'], wrapCells('a漢b', 2));
      same(['漢字'], wrapCells('漢字', 4));
    },

    [`${name}: wrapCells puts a wide character at width 1 on its own row after an empty one`]() {
      same(['', '漢', '字'], wrapCells('漢字', 1));
    },

    [`${name}: wrapCells drops C0 controls and keeps other zero width characters`]() {
      same(['ab'], wrapCells('a\x01\tb', 5));
      same(['a\x7fb'], wrapCells('a\x7fb', 2));
      same(['éx', 'y'], wrapCells('éxy', 2));
      same(['a‍b'], wrapCells('a‍b', 2));
    },

    [`${name}: wrapCells width below 1 is 1 and NaN never breaks`]() {
      same(['a', 'b'], wrapCells('ab', 0));
      same(['a', 'b'], wrapCells('ab', -4));
      same(['ab'], wrapCells('ab', NaN));
      same(['ab'], wrapCells('ab', Infinity));
      same(['ab', 'c'], wrapCells('abc', 2.9));
    },

    [`${name}: wrapCells rows are never wider than the width`]() {
      for(const w of [1, 2, 3, 7])
        for(const row of wrapCells(`x${RED}漢字é́abc${R}😀defg`, w)) assert(stringWidth(row) <= Math.max(w, 2), `${w} ${JSON.stringify(row)}`);
    },

    [`${name}: rewrapRows joins soft rows and cuts them again`]() {
      const r = rewrapRows(history(['abcdefghij'], 4), 5);

      same(['abcde', 'fghij'], r.rows);
      same([true, false], r.soft);
      same(['out', 'out'], r.kinds);
    },

    [`${name}: rewrapRows widens a wrapped line back to one row`]() {
      const r = rewrapRows(history(['abcdefghij', 'xy'], 4), 80);

      same(['abcdefghij', 'xy'], r.rows);
      same([false, false], r.soft);
    },

    [`${name}: rewrapRows drops the reset and the style the next row opens`]() {
      const h = { rows: [`${RED}abcd${R}`, `${RED}ef${R}`, 'tail'], soft: [true, false, false], kinds: ['o', 'o', 'o'], owner: [0, 0, 0] };

      same(['\x1b[31mabcdef\x1b[0m', 'tail'], rewrapRows(h, 80).rows);
      same({ rows: [`${RED}abc${R}`, `${RED}def${R}`, 'tai', 'l'], soft: [true, false, true, false], kinds: ['o', 'o', 'o', 'o'], owner: [0, 0, 0, 0] }, rewrapRows(h, 3));
    },

    [`${name}: rewrapRows round trip keeps the text of a colored line`]() {
      const line = `${BOLD}one ${RED}two${R} three four five`;
      const r = rewrapRows(rewrapRows(history([line], 9), 6), 80);

      same([line], r.rows);
    },

    [`${name}: rewrapRows joins only rows of the same kind`]() {
      const h = history(['abcd', 'efgh'], 2);

      h.kinds[2] = 'err';
      h.kinds[3] = 'err';
      h.soft[1] = true;

      const r = rewrapRows(h, 80);

      same(['ab' + 'cd', 'efgh'], r.rows);
      same(['out', 'err'], r.kinds);
    },

    [`${name}: rewrapRows keeps a row with an owner as it is`]() {
      const tag = { id: 1 };
      const h = { rows: ['abc', 'def', 'panel', 'ghi', 'jk'], soft: [true, false, true, true, false], kinds: ['o', 'o', 'p', 'o', 'o'], owner: [0, 0, tag, 0, 0] };
      const r = rewrapRows(h, 5);

      same(['abcde', 'f', 'panel', 'ghijk'], r.rows);
      same([true, false, false, false], r.soft);
      same(['o', 'o', 'p', 'o'], r.kinds);
      assert(r.owner[2] === tag, 'the owner value is carried over');
      same([0, 0, 0], [r.owner[0], r.owner[1], r.owner[3]]);
    },

    [`${name}: rewrapRows carries kinds as they are`]() {
      const k1 = { a: 1 };
      const h = { rows: ['ab', 'cd'], soft: [true, false], kinds: [k1, k1], owner: [0, 0] };
      const r = rewrapRows(h, 80);

      same(['abcd'], r.rows);
      assert(r.kinds[0] === k1, 'same object');
    },

    [`${name}: rewrapRows of nothing is nothing`]() {
      same({ rows: [], soft: [], kinds: [], owner: [] }, rewrapRows({ rows: [], soft: [], kinds: [], owner: [] }, 10));
    },

    [`${name}: rewrapRows does not change its input`]() {
      const h = history(['abcdefghij'], 4);
      const before = JSON.stringify(h);

      rewrapRows(h, 3);
      eq(before, JSON.stringify(h));
    },

    [`${name}: rewrapRows throws TypeError for a missing array`]() {
      let err;

      try {
        rewrapRows({ rows: [] }, 10);
      } catch(e) {
        err = e;
      }

      assert(err instanceof TypeError, 'TypeError');
    },
  });
}

/* a seeded generator: the same cases on every run and runtime */
let seed = 20261210;
const rnd = n => (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) % n;
const atoms = ['a', 'b', 'c', ' ', 'x', '漢', '字', 'é', '́', '‍', '\x01', '\x7f', '\x85', '😀', '\x1b[0m', '\x1b[m', '\x1b[31m', '\x1b[1;4m', '\x1b[38;5;200m', '\x1b[2K', '\x1b]0;t\x07', '\x1b]8;;u\x1b\\', '\x1bP1\x1b\\', '\x1b7', '\x1b', '\x1b[', '\x1b]x', '\x1b[1:2m'];
const gen = n => {
  let s = '';

  for(let i = 0, k = rnd(n); i < k; i++) s += atoms[rnd(atoms.length)];

  return s;
};

Object.assign(table, {
  'the exported functions equal their JS twins on random text'() {
    for(let n = 0; n < 3000; n++) {
      const text = gen(30);
      const w = 1 + rnd(10);
      const sgr = rnd(3) ? '' : BOLD;

      same(wrapCellsJs(text, w), wrapCells(text, w), JSON.stringify([text, w]));
      eq(sgrAfterJs(text, sgr), sgrAfter(text, sgr), JSON.stringify([text, sgr]));
    }
  },

  'rewrapRows equals its JS twin on random histories'() {
    const kinds = [undefined, 'a', 'b', 1, null];

    for(let n = 0; n < 1500; n++) {
      const h = { rows: [], soft: [], kinds: [], owner: [] };

      for(let i = 0, k = rnd(12); i < k; i++) {
        h.rows.push(rnd(3) ? wrapCellsJs(gen(25), 1 + rnd(8))[0] : gen(8));
        h.soft.push(!!rnd(2));
        h.kinds.push(kinds[rnd(kinds.length)]);
        h.owner.push(rnd(5) ? 0 : rnd(2) ? 1 : 'p');
      }

      const w = 1 + rnd(10);

      same(rewrapRowsJs(h, w), rewrapRows(h, w), JSON.stringify([h, w]));
    }
  },
});

tests(table);
