import { pickList } from '../../utilities/lib/list-picker.js';
import { eq, tests } from '../../lib/tinytest.js';
import { close, pipe, write } from 'os';

/* runs pickList() on the given keys, returns the selection and the last state */
function pick(keys, opts = {}) {
  const [r, w] = pipe(),
    bytes = new TextEncoder().encode(keys);
  let last;

  write(w, bytes.buffer, 0, bytes.length);
  close(w);

  try {
    const sel = pickList(r, { view: () => ['a', 'b', 'c'], render: s => (last = s), ...opts });

    return [sel && [...sel].sort().join(), last];
  } finally {
    close(r);
  }
}

const DOWN = '\x1b[B';

tests({
  'pickList() toggles with space and returns the ids on enter'() {
    eq('1', pick('j \r')[0]);
    eq('2', pick(`${DOWN}${DOWN}${DOWN} \r`)[0]);
    eq('', pick('  \r')[0]);
    eq('b', pick('j \r', { id: item => item })[0]);
  },
  'pickList() selects all or none'() {
    eq('0,1,2', pick('a\r')[0]);
    eq('', pick('an\r', { selected: new Set([1]) })[0]);
  },
  'pickList() gives up on q and at the end of input'() {
    eq(null, pick('a q')[0]);
    eq(null, pick('a')[0]);
  },
  'pickList() passes other characters to onChar()'() {
    const [, last] = pick('jju', { onChar: char => ({ status: 'got ' + char, cursor: 0 }) });

    eq('got u', last.status);
    eq(0, last.cursor);
  },
});
