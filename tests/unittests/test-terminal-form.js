// @portable: also run on node, bun and deno by ctest (tests/deno-import-map.json for deno)
/* lib/terminal/form.js: form() and formKey(). */
import { form, formKey } from '../../lib/terminal/form.js';
import { decodeKeys, stringWidth, stripAnsi } from '../../lib/terminal.js';
import { assert, eq, tests } from '../../lib/tinytest.js';

const FIELDS = [
  { name: 'mode', type: 'choice', values: ['fast', 'slow'], help: 'how fast' },
  { name: 'level', type: 'choice', values: ['1', '2'], when: { field: 'mode', equals: 'slow' } },
  { name: 'model', type: 'choice', values: ['a', 'b'], free: true },
  { name: 'tags', type: 'list', values: ['red', 'green', 'blue'] },
  { name: 'note', type: 'text' },
];

const key = str => decodeKeys(str, true).keys[0].key;
const mouse = (b, x, y) => key(`\x1b[<${b};${x};${y}M`);
const keys = (state, str, fields = FIELDS, opts) => decodeKeys(str, true).keys.reduce((s, k) => formKey(fields, s, k.key, opts), state);
const plain = (state, opts, fields = FIELDS) => form(fields, state, opts).map(stripAnsi);
const json = v => JSON.stringify(v);

const UP = '\x1b[A',
  DOWN = '\x1b[B',
  RIGHT = '\x1b[C',
  LEFT = '\x1b[D';

const freeze = o => {
  if(o && typeof o == 'object') Object.values(o).forEach(freeze);
  return Object.freeze(o);
};

tests({
  'form: a line per visible field, help under the focused one'() {
    const lines = plain({});

    eq(lines.length, 5);
    eq(lines[0], '> mode  ‹ fast ›');
    eq(lines[1].trim(), 'how fast');
    eq(lines[3], '  tags  [ ] red  [ ] green  [ ] blue');
  },

  'no input is changed'() {
    const state = freeze({ values: { tags: ['red'], note: 'x' }, focus: 'tags', cursor: 1 });

    freeze(FIELDS);
    const next = formKey(FIELDS, state, key(' '));

    eq(json(next.values.tags), json(['red', 'green']));
    eq(json(state.values.tags), json(['red']));
  },

  'choice cycles, when shows the depending field'() {
    const s = keys({}, RIGHT);

    eq(s.values.mode, 'slow');
    assert(plain(s).some(l => l.includes('level')));
    eq(keys(s, RIGHT).values.mode, 'fast');
    eq(keys(s, LEFT).values.mode, 'fast');
  },

  'defaults are not written into values'() {
    eq(json(keys({}, DOWN).values), '{}');
  },

  'up, down and tab move and wrap, hidden fields are skipped'() {
    eq(keys({}, DOWN).focus, 'model');
    eq(keys({}, UP).focus, 'note');
    eq(keys({}, '\t\t').focus, 'tags');
    eq(keys({}, '\x1b[Z').focus, 'note');
  },

  'a focus that got hidden moves to the field before it'() {
    const s = { values: { mode: 'fast', level: '2' }, focus: 'level' };

    eq(formKey(FIELDS, s, { name: 'focusin' }).focus, 'mode');
    eq(formKey(FIELDS, s, { name: 'focusin' }).values.level, '2');
  },

  'when startsWith, and a list matches by any entry'() {
    const fields = [
      { name: 'tags', type: 'list', values: ['red', 'green'] },
      { name: 'x', type: 'text', when: { field: 'tags', startsWith: 'gr' } },
      { name: 'y', type: 'text', when: { field: 'x', equals: '' } },
    ];

    eq(form(fields, {}).length, 1);
    eq(form(fields, { values: { tags: ['red', 'green'] } }).length, 3);
  },

  'when not: hidden while the value equals it'() {
    const fields = [
      { name: 'source', type: 'choice', values: ['new', 'from'] },
      { name: 'refresh', type: 'text', when: { field: 'source', not: 'from' } },
    ];

    eq(form(fields, {}).length, 2);
    eq(form(fields, { values: { source: 'from' } }).length, 1);
  },

  'free choice: typing replaces a value, then appends'() {
    let s = keys({ focus: 'model' }, 'X');

    eq(s.values.model, 'X');
    s = keys(s, 'y z\x7f');
    eq(s.values.model, 'Xy ');
    eq(keys(s, RIGHT).values.model, 'a');
    eq(keys(s, '\x15').values.model, '');
    eq(keys({ focus: 'model' }, '\x7f').values.model, '');
  },

  'list: left and right move, space toggles in the order of values'() {
    const s = keys({ focus: 'tags' }, `${RIGHT}${RIGHT} ${RIGHT} `);

    eq(json(s.values.tags), json(['red', 'blue']));
    eq(json(keys(s, ' ').values.tags), json(['blue']));
  },

  'list: entries that are no option stay'() {
    const s = keys({ values: { tags: ['pink', 'red'] }, focus: 'tags' }, `${RIGHT} `);

    eq(json(s.values.tags), json(['red', 'green', 'pink']));
  },

  'click: a choice cycles, typed text stays'() {
    eq(formKey(FIELDS, { focus: 'mode' }, mouse(0, 12, 1)).values.mode, 'slow');

    const s = keys({ focus: 'model' }, 'XY');

    eq(formKey(FIELDS, s, mouse(0, 10, 2)).values.model, 'XY');
  },

  'text: editing inline, clusters stay whole'() {
    let s = keys({ focus: 'note' }, 'a漢é');

    eq(s.values.note, 'a漢é');
    s = keys(s, `${LEFT}\x7f`);
    eq(s.values.note, 'aé');
    eq(s.cursor, 1);
    eq(keys(s, '\x1b[3~').values.note, 'a');
    eq(keys({ values: { note: 'ab' }, focus: 'note' }, '\x1b[HZ').values.note, 'Zab');
    eq(keys({ focus: 'note' }, '\x1b[200~x\ny\x1b[201~').values.note, 'x y');
  },

  'enter and escape set action for that key only'() {
    const s = keys({}, '\r');

    eq(s.action, 'submit');
    eq(keys(s, DOWN).action, undefined);
    eq(keys({}, '\x1b').action, 'cancel');
  },

  'no line is wider than width, no more than rows'() {
    const values = { mode: 'slow', note: '漢字'.repeat(40), model: 'm'.repeat(60), tags: ['red'] };
    const faults = { tags: 'a long fault '.repeat(5) };

    for(const width of [8, 12, 30, 80])
      for(const rows of [0, 1, 2, 4, 20])
        for(const { name } of FIELDS) {
          const lines = plain({ values, focus: name }, { width, rows, faults });

          assert(lines.length <= rows);
          for(const line of lines) assert(stringWidth(line) <= width, `${width}: ${line}`);
        }
  },

  'the focused field stays visible'() {
    let s = {};

    for(let n = 0; n < 8; n++) {
      s = keys(s, DOWN, FIELDS, { rows: 2 });
      assert(plain(s, { rows: 2 }).some(l => l.startsWith(`> ${s.focus}`)), s.focus);
    }
  },

  'a wrapped list keeps the line of the cursor visible'() {
    const opts = { width: 16, rows: 1 };
    const s = keys({ focus: 'tags' }, RIGHT + RIGHT, FIELDS, opts);

    assert(plain(s, opts)[0].includes('blue'));
  },

  'click: on a scrolled form, under a fault line'() {
    const opts = { rows: 3, faults: { model: 'no such model' }, row: 5, col: 3 };
    const state = { focus: 'note', scroll: 9 };
    const lines = plain(state, opts);
    const at = lines.findIndex(l => l.includes('tags'));
    const s = formKey(FIELDS, state, mouse(0, lines[at].indexOf('green') + 3, 5 + at), opts);

    eq(s.focus, 'tags');
    eq(s.cursor, 1);
    eq(json(s.values.tags), json(['green']));
  },

  'click: the cursor position of a text, outside does nothing'() {
    const state = { values: { note: '漢bcd' }, focus: 'note' };
    const lines = plain(state);
    const x = lines[3].indexOf('漢') + 1;
    const y = 4;

    eq(formKey(FIELDS, state, mouse(0, x + 1, y)).cursor, 0);
    eq(formKey(FIELDS, state, mouse(0, x + 2, y)).cursor, 1);
    eq(formKey(FIELDS, state, mouse(0, x + 50, y)).cursor, 4);
    eq(formKey(FIELDS, state, mouse(0, 1, 99)).focus, 'note');
  },

  'wheel moves between fields'() {
    eq(formKey(FIELDS, {}, mouse(65, 1, 1)).focus, 'model');
  },

  'no fields, no values'() {
    eq(form([], {}).length, 0);
    eq(formKey([], {}, key(DOWN)).focus, undefined);
    eq(formKey([], {}, key('\r')).action, 'submit');

    const fields = [{ name: 'c', type: 'choice', values: [] }];

    eq(form(fields, {}).length, 1);
    eq(json(formKey(fields, {}, key(RIGHT)).values), '{}');
  },
});
