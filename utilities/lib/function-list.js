/* function-list.js: the function checklist of extract-c.js --tui.
 * keys: those of list-picker.js, enter opens a function, / filters, s sorts,
 * w writes the marked ones to one file each after a preview. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import * as path from 'path';
import { ttySetRaw } from 'misc';
import { out } from 'std';
import { findFunctions, lex } from 'lang/c.js';
import { pad, truncate } from 'terminal/core';
import { readKey } from 'terminal/keys';
import { pickList } from './list-picker.js';

const SORTS = {
  file: (a, b) => a.file.localeCompare(b.file) || a.line - b.line,
  name: (a, b) => a.name.localeCompare(b.name),
  lines: (a, b) => b.lines - a.lines,
  deps: (a, b) => a.deps.length - b.deps.length || a.lines - b.lines,
};

/* the file of one split out function: what precedes the first function of its
 * source, then the function itself */
export function functionFile(preamble, text) {
  return (preamble ? preamble + '\n\n' : '') + text + '\n';
}

/* the functions of code, and the names each one calls, in a form for JSON.
 *
 *   returns { preamble, functions: [{ name, line, start, end, calls }] }
 *
 * preamble is the length of what precedes the first function. */
export function parseFunctions(code, file) {
  const all = findFunctions(code, file);

  return {
    preamble: all.length ? code.slice(0, all[0].start).trimEnd().length : 0,
    functions: all.map(({ name, line, start, end }) => {
      const toks = lex(code.slice(start, end), file),
        calls = toks.filter((t, i) => t.type == 'identifier' && toks[i + 1]?.type == 'lparen').map(t => t.lexeme);

      return { name, line, start, end, calls: [...new Set(calls)].filter(n => n != name) };
    }),
  };
}

/* the list items of one file, setDeps() has yet to fill their deps */
export function itemsOf(file, code, { preamble, functions }) {
  const head = code.slice(0, preamble);

  return functions.map(({ name, line, start, end, calls }) => {
    const text = code.slice(start, end);

    return { name, file, line, lines: text.split('\n').length, text, preamble: head, calls, deps: [] };
  });
}

/* the deps of an item are the names of other listed functions it calls */
export function setDeps(items) {
  const names = new Set(items.map(i => i.name));

  for(const item of items) item.deps = item.calls.filter(n => names.has(n));

  return items;
}

/* the functions of the C files, in file order.
 *
 *   functionItems(['a.c'])  // [{ name, file, line, lines, deps, text, preamble }]
 */
export function functionItems(files, read = f => readFileSync(f, 'utf8')) {
  return setDeps(
    files.flatMap(file => {
      const code = read(file);

      return itemsOf(file, code, parseFunctions(code, file));
    }),
  );
}

/* what writing items to dir would do: one { item, dest, exists } each, or
 * { error } when two of them have the same destination */
export function planSplit(items, dir) {
  const plan = items.map(item => {
    const dest = path.join(dir, item.name + path.extname(item.file));

    return { item, dest, exists: existsSync(dest) };
  });
  const twice = plan.find((p, i) => plan.findIndex(q => q.dest == p.dest) != i);

  return twice ? { error: `two marked functions go to ${twice.dest}` } : { plan };
}

export function writeSplit(plan, dir) {
  mkdirSync(dir, { recursive: true });

  for(const { item, dest } of plan) writeFileSync(dest, functionFile(item.preamble, item.text));
}

const write = s => {
  out.puts(s);
  out.flush();
};

/* shows lines and waits for a key, true on y */
function confirm(lines, rows) {
  const shown = lines.length > rows - 2 ? [...lines.slice(0, rows - 3), `  ... ${lines.length - rows + 3} more`] : lines;

  write('\x1b[H' + [...shown, '', 'y writes, any other key cancels'].map(l => l + '\x1b[K').join('\r\n') + '\x1b[J');
  return readKey(0).char == 'y';
}

/* reads a line in the footer, null on escape */
function prompt(label, rows) {
  let text = '';

  for(;;) {
    write(`\x1b[${rows};1H${label}${text}\x1b[K`);

    const key = readKey(0);

    if(key.type == 'enter') return text;
    if(key.type == 'escape' || key.type == 'ctrlc' || key.type == 'eof') return null;
    if(key.type == 'backspace') text = text.slice(0, -1);
    else if(key.type == 'space') text += ' ';
    else if(key.type == 'char') text += key.char;
  }
}

/* runs the list until q.
 *
 *   object[]  items   from functionItems()
 *   function  open    (name, item) shows the function, false if it cannot
 *   string    dir     where w writes
 *   function  update  asked while no key comes, adds to items and returns
 *                     true when the list is to be drawn again
 *   function  note    () a text for the head line
 */
export function runFunctionList(items, { open, dir, update, note = () => '' }) {
  const selected = new Set();
  let filter = '',
    sort = 'file',
    height = 24;

  const view = () => items.filter(i => i.name.includes(filter)).sort(SORTS[sort]);
  const screen = () => {
    write('\x1b[?1049h\x1b[?25l');
    ttySetRaw(0, false, true);
  };
  const render = ({ view, cursor, scroll, visibleRows, cols, status }) => {
    height = visibleRows + 4;

    const width = Math.min(32, Math.max(8, ...view.map(i => i.name.length))),
      head = `${view.length} of ${items.length} functions, ${selected.size} marked, sorted by ${sort}${filter ? `, filter: ${filter}` : ''}`,
      more = note(),
      row = (i, k) => {
        const text = truncate(`${selected.has(i) ? '[x]' : '[ ]'} ${pad(truncate(i.name, width), width)} ${String(i.lines).padStart(5)} ${String(i.deps.length).padStart(4)}  ${i.file}:${i.line}`, cols);

        return k == cursor ? `\x1b[7m${text}\x1b[0m` : text;
      },
      rows = view.slice(scroll, scroll + visibleRows).map((i, k) => row(i, scroll + k));

    while(rows.length < visibleRows) rows.push('');

    const lines = [more ? `${head}, ${more}` : head, `    ${pad('name', width)} lines deps  where`, ...rows, status, 'space mark  a all  n none  enter open  / filter  s sort  w write  q quit'];

    write('\x1b[H' + lines.map(l => truncate(l, cols) + '\x1b[K').join('\r\n') + '\x1b[J');
  };

  screen();
  try {
    pickList(0, {
      view,
      render,
      selected,
      id: item => item,
      tick: update,
      onEnter(item) {
        if(!item) return {};

        ttySetRaw(0, true);

        const ok = open(item.name, item);

        screen();
        return ok ? {} : { status: `${item.name}: cannot open` };
      },
      onChar(char) {
        if(char == '/') {
          filter = prompt('filter: ', height) ?? filter;
          return { cursor: 0 };
        }

        if(char == 's') {
          const keys = Object.keys(SORTS);

          sort = keys[(keys.indexOf(sort) + 1) % keys.length];
        }

        if(char == 'w') {
          if(!selected.size) return { status: 'nothing is marked' };

          const { plan, error } = planSplit([...selected], dir);

          if(error) return { status: error };

          const lines = [`write ${plan.length} files:`, ...plan.map(p => `  ${p.item.name} -> ${p.dest}${p.exists ? '  (overwrites)' : ''}`)];

          if(!confirm(lines, height)) return { status: 'nothing written' };

          writeSplit(plan, dir);
          return { status: `wrote ${plan.length} files to ${dir}` };
        }
      },
    });
  } finally {
    ttySetRaw(0, true);
    write('\x1b[?25h\x1b[?1049l');
  }
}
