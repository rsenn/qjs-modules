/* list-picker.js: the key loop of a terminal checklist, for deadwood.js and
 * unused-functions.js. The caller sets up the terminal and draws the list.
 * keys: up, down, pageup, pagedown, j, k move, space toggles, a and n select
 * all or none, enter accepts unless onEnter is given, q, ctrl-c and end of
 * input abort. */
import { out } from 'std';
import { windowSize } from 'terminal';
import { keysQueued, readKey } from 'terminal/keys';
import { poll, POLLIN } from 'sockets';

/* reads keys from fd until the selection is accepted or given up.
 *
 *   object    opts.view      () => array of the items listed now
 *   function  opts.id        (item, index) => what selected holds for it
 *   Set       opts.selected  the ids selected at the start, changed in place
 *   function  opts.render    ({ view, selected, cursor, scroll, visibleRows,
 *                            cols, status }) draws the list
 *   function  opts.onChar    (char, view) for the other characters, may
 *                            return { status } or { cursor }
 *   function  opts.onEnter   (item) instead of accepting, may return
 *                            { status }
 *   function  opts.tick      () asked five times a second while no key comes,
 *                            true draws again, the cursor stays on its item
 *
 *   returns Set  the selected ids, or null when given up
 */
export function pickList(fd, { view, render, id = (item, i) => i, selected = new Set(), onChar = () => {}, onEnter, tick }) {
  let cursor = 0,
    scroll = 0,
    status = '',
    held;

  const idle = () => !keysQueued(fd) && !(poll([{ fd, events: POLLIN, revents: 0 }], 1, 200) > 0);

  for(;;) {
    const [cols, rows] = windowSize(out),
      visibleRows = Math.max(1, rows - 4),
      items = view(),
      move = n => (cursor = Math.max(0, Math.min(items.length - 1, cursor + n)));

    /* items came in above the one the cursor is on */
    const at = held ? items.indexOf(held) : -1;

    if(at >= 0) {
      scroll = Math.max(0, scroll + at - cursor);
      cursor = at;
    }

    held = undefined;
    move(0);
    if(cursor < scroll) scroll = cursor;
    if(cursor >= scroll + visibleRows) scroll = cursor - visibleRows + 1;

    render({ view: items, selected, cursor, scroll, visibleRows, cols, status });
    let changed = false;

    while(tick && !changed && idle()) changed = tick();

    if(changed) {
      /* at the top it stays at the top */
      if(cursor) held = items[cursor];
      continue;
    }

    status = '';

    const key = readKey(fd),
      char = key.type == 'char' ? key.char : undefined;

    if(key.type == 'up' || char == 'k') move(-1);
    else if(key.type == 'down' || char == 'j') move(1);
    else if(key.type == 'pageup') move(-visibleRows);
    else if(key.type == 'pagedown') move(visibleRows);
    else if(key.type == 'space') {
      if(cursor < items.length) {
        const k = id(items[cursor], cursor);

        if(!selected.delete(k)) selected.add(k);
      }
    } else if(char == 'a') items.forEach((item, i) => selected.add(id(item, i)));
    else if(char == 'n') selected.clear();
    else if(char == 'q' || key.type == 'ctrlc' || key.type == 'eof') return null;
    else if(key.type == 'enter') {
      if(!onEnter) return selected;
      ({ status = '' } = onEnter(items[cursor]) ?? {});
    }
    else if(char !== undefined) ({ status = '', cursor = cursor } = onChar(char, items) ?? {});
  }
}
