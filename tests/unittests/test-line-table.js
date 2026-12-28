import { lineTable } from '../../utilities/lib/line-table.js';
import { eq, tests } from '../../lib/tinytest.js';

const pos = p => JSON.stringify(p);

tests({
  'lineTable() maps a source index to its 1-based position'() {
    const t = lineTable('ab\ncd');
    eq(pos(t(0)), pos({ line: 1, column: 1, lineStart: 0 }));
    eq(pos(t(2)), pos({ line: 1, column: 3, lineStart: 0 }));
    eq(pos(t(3)), pos({ line: 2, column: 1, lineStart: 3 }));
    eq(pos(t(5)), pos({ line: 2, column: 3, lineStart: 3 }));
    eq(pos(lineTable('ab\ncd')(4)), pos({ line: 2, column: 2, lineStart: 3 }));
  },
  'lineTable() on an empty source reports the start'() {
    eq(pos(lineTable('')(0)), pos({ line: 1, column: 1, lineStart: 0 }));
  },
  'lineTable() after the final newline reports the next line'() {
    eq(pos(lineTable('a\n')(2)), pos({ line: 2, column: 1, lineStart: 2 }));
  },
});
