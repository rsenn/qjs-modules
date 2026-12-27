// @portable: also run on node, bun and deno by ctest (tests/deno-import-map.json for deno)
/* lib/terminal.js LineEditor reverse search feature */
import { decodeKeys } from '../../lib/terminal.js';
import { LineEditor } from '../../lib/terminal/lineeditor.js';
import { assert, eq, tests } from '../../lib/tinytest.js';

/* feeds terminal bytes to ed, returns the last action */
const type = (ed, bytes) => decodeKeys(bytes, true).keys.reduce((_, { key }) => ed.key(key), null);

const searching = (line = 'typed') => {
  const ed = new LineEditor({ history: ['git Commit -m x', 'git push', 'ls -la'] });

  type(ed, line);
  type(ed, '\x12');
  return ed;
};

tests({
  'Reverse search: constructor sets searchMode false, searchBuffer empty, searchIndex -1'() {
    const ed = new LineEditor();

    eq(ed.searchMode, false);
    eq(ed.searchBuffer, '');
    eq(ed.searchIndex, -1);
  },

  'Reverse search: escape exits search mode when active'() {
    const ed = new LineEditor();

    ed.searchMode = true;
    ed.searchBuffer = 'hel';
    ed.searchIndex = 0;

    const result = ed.key({ name: 'escape' });
    eq(result, 'change');
    eq(ed.searchMode, false);
    eq(ed.searchBuffer, '');
    eq(ed.searchIndex, -1);
  },

  'Reverse search: ctrlC exits search mode'() {
    const ed = new LineEditor();

    ed.searchMode = true;
    ed.searchBuffer = 'hel';
    ed.searchIndex = 0;

    const result = ed.key({ name: 'ctrlc', ctrl: true });
    eq(result, 'change');
    eq(ed.searchMode, false);
    eq(ed.searchBuffer, '');
    eq(ed.searchIndex, -1);
  },

  'Reverse search: enter accepts match and exits'() {
    const ed = new LineEditor({ history: ['hello world', 'hello there', 'goodbye'] });

    ed.searchMode = true;
    ed.searchBuffer = 'hello';
    ed.searchIndex = 1;  /* pointing to 'hello there' */

    /* Test enter key */
    const result = ed.key({ name: 'enter' });
    eq(result, 'submit');
    eq(ed.cmd, 'hello there');
    eq(ed.cursor, 11);
    eq(ed.searchMode, false);
  },

  'Reverse search: backspace removes char and re-searches'() {
    const ed = new LineEditor({ history: ['hello world', 'hello there', 'goodbye'] });

    ed.searchMode = true;
    ed.searchBuffer = 'hell';
    ed.searchIndex = 1;

    /* Test backspace key */
    const result = ed.key({ name: 'backspace' });
    eq(result, 'change');
    eq(ed.searchBuffer, 'hel');
    /* Should find a match starting with 'hel' */
    eq(ed.searchIndex, 1);
  },

  'Reverse search: layout shows prompt when in search mode'() {
    const ed = new LineEditor({ history: ['hello world'] });

    ed.searchMode = true;
    ed.searchBuffer = 'hel';

    const layoutResult = ed.layout([], 80);

    /* first line should be the search prompt */
    eq(layoutResult.lines[0], `(reverse-i-search)'hel': `);
    eq(layoutResult.row, 0);
  },

  'Reverse search: printable chars append to searchBuffer'() {
    const ed = new LineEditor();

    ed.searchMode = true;
    ed.searchBuffer = '';

    /* Test with a printable char */
    const result = ed.key({ name: 'a' });
    eq(result, 'change');
    eq(ed.searchBuffer, 'a');
  },

  'Reverse search: Ctrl-R from the terminal enters it, again goes older'() {
    const ed = searching();

    eq(ed.searchMode, true);
    type(ed, 'git');
    eq(ed.cmd, 'git push');
    type(ed, '\x12');
    eq(ed.cmd, 'git Commit -m x');
    /* nothing older: the match stays */
    type(ed, '\x12');
    eq(ed.cmd, 'git Commit -m x');
    eq(ed.searchIndex, 0);
  },

  'Reverse search: space and capitals go to the query'() {
    const ed = searching();

    type(ed, 'git C');
    eq(ed.searchBuffer, 'git C');
    eq(ed.cmd, 'git Commit -m x');
  },

  'Reverse search: Return submits the match and leaves search mode'() {
    const ed = searching();

    type(ed, 'push');
    eq(type(ed, '\r'), 'submit');
    eq(ed.searchMode, false);
    eq(ed.cmd, 'git push');
  },

  'Reverse search: Return before any query submits the typed line'() {
    const ed = searching();

    eq(type(ed, '\r'), 'submit');
    eq(ed.cmd, 'typed');
  },

  'Reverse search: Escape and Ctrl-C restore the typed line'() {
    for(const bytes of ['\x1b', '\x03']) {
      const ed = searching();

      type(ed, 'push');
      eq(type(ed, bytes), 'change');
      eq(ed.cmd, 'typed');
      eq(ed.cursor, 5);
      eq(ed.searchMode, false);
    }
  },

  'Reverse search: another key keeps the match and acts on it'() {
    const ed = searching();

    type(ed, 'push');
    eq(type(ed, '\x01'), 'change');
    eq(ed.searchMode, false);
    eq(ed.cmd, 'git push');
    eq(ed.cursor, 0);
  },

  'Reverse search: backspace after a miss finds the match again'() {
    const ed = searching();

    type(ed, 'pusx');
    eq(ed.searchIndex, -1);
    type(ed, '\x7f');
    eq(ed.cmd, 'git push');
    eq(ed.searchIndex, 1);
  },

  'Reverse search: layout puts the cursor after the prompt'() {
    const ed = searching();

    type(ed, 'push');

    const { lines, row, col } = ed.layout(['> '], 80);

    eq(lines[0], `(reverse-i-search)'push': git push`);
    eq(row, 0);
    eq(col, lines[0].length);
  },

  'Reverse search: an emptied query brings the typed line back'() {
    const ed = searching();

    type(ed, 'z\x7f');
    eq(ed.cmd, 'typed');
    type(ed, 'push\x7f\x7f\x7f\x7f');
    eq(ed.cmd, 'typed');
    eq(type(ed, '\r'), 'submit');
    eq(ed.cmd, 'typed');
  },

  'Reverse search: backspace removes a whole character'() {
    const ed = searching();

    type(ed, 'a\u{1f600}');
    ed.key({ name: 'backspace' });
    eq(ed.searchBuffer, 'a');
  },

  'Reverse search: a pasted newline does not break the prompt'() {
    const ed = searching();

    ed.key({ name: 'paste', paste: 'a\nb' });

    const { lines, col } = ed.layout(['> '], 80);

    eq(lines.length, 1);
    assert(!lines[0].includes('\n'));
    eq(col, lines[0].length);
  },

  'Reverse search: the match kept is a history position'() {
    const ed = searching();

    type(ed, 'push\x01\x10');
    eq(ed.history.length, 3);
    eq(ed.cmd, 'git Commit -m x');
  },

  'Typed capitals and punctuation are inserted as sent'() {
    const ed = new LineEditor();

    type(ed, 'aB C?');
    eq(ed.cmd, 'aB C?');
  },
});