/* terminal/form.js: a form of choice, list and text fields, form() draws it
 * and formKey() edits it.
 * depends on: terminal/core (widths, clusters), terminal/style.
 * rule: both are pure, the caller holds the state, nothing writes to a tty. */

import { nextCluster, pad, prevCluster, stringWidth, truncate, typedText } from 'terminal/core';
import { style } from 'terminal/style';

/* a field is plain JSON
 *
 *   key      value
 *   name     the key in state.values and faults, the label
 *   type     'choice' one of values, 'list' several of values, 'text'
 *   values   the options of a choice or list
 *   free     a choice that also takes typed text
 *   default  the value while state.values has none
 *   help     a line under the focused field
 *   when     { field, equals | not | startsWith }, else the field is hidden */

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
/* one cell per control character, indexes into the text stay valid */
const clean = s => String(s).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');

function valueOf(field, values) {
  const value = values[field.name] ?? field.default;

  if(value !== undefined) return value;

  return field.type == 'list' ? [] : field.type == 'choice' ? (field.values?.[0] ?? '') : '';
}

/* the fields whose when holds, a condition on a hidden field does not */
function visibleFields(fields, values) {
  const shown = (field, seen) => {
    if(!field.when) return true;

    const other = fields.find(f => f.name == field.when.field);

    if(!other || seen.has(other) || !shown(other, seen.add(other))) return false;

    const { equals, not, startsWith } = field.when;
    const list = [valueOf(other, values)].flat();

    /* not: a list holds none of it */
    if(not !== undefined) return !list.includes(not);

    return list.some(v => (startsWith !== undefined ? String(v).startsWith(startsWith) : v === equals));
  };

  return fields.filter(f => shown(f, new Set([f])));
}

/* first index of the text window that shows the cursor in width cells */
function windowStart(text, cursor, width) {
  const end = cursor < text.length ? nextCluster(text, cursor) : cursor;
  const spare = cursor < text.length ? 0 : 1;
  let start = 0;

  while(start < cursor && stringWidth(text.slice(start, end)) + spare > width) start = nextCluster(text, start);

  return start;
}

/* cursor of a focused field: an index into a text, an option of a list */
function cursorOf(field, value, cursor) {
  if(field.type == 'list') return clamp(cursor ?? 0, 0, Math.max(0, (field.values?.length ?? 0) - 1));

  return clamp(cursor ?? String(value).length, 0, String(value).length);
}

/* the lines of one field. parts are the clickable spans of a line:
 * { x, w, option } of a list, { x, w, text, start } of a text */
function fieldLines(field, value, { focused, cursor, fault, width, label }) {
  const head = style((focused ? '> ' : '  ') + pad(truncate(clean(field.name), label), label), { bold: focused }) + ' ';
  const indent = label + 3;
  const room = Math.max(1, width - indent);
  const lines = [];
  const add = (text, parts = [], active = false) => lines.push({ text: truncate(text, width), parts, active });

  if(field.type == 'list') {
    const at = focused ? cursorOf(field, value, cursor) : -1;
    let text = '',
      used = 0,
      parts = [],
      active = false;
    const flush = () => {
      add((lines.length ? ' '.repeat(indent) : head) + text, parts, active);
      text = '';
      used = 0;
      parts = [];
      active = false;
    };

    (field.values ?? []).forEach((option, n) => {
      const item = truncate(`[${value.includes(option) ? 'x' : ' '}] ${clean(option)}`, room);
      const w = stringWidth(item);

      if(used && used + 2 + w > room) flush();

      const gap = used ? 2 : 0;

      parts.push({ x: indent + used + gap, w, option: n });
      text += ' '.repeat(gap) + (n == at ? style(item, { inverse: true }) : item);
      used += gap + w;
      active ||= n == at;
    });
    flush();
  } else if(field.type == 'choice' && !(field.free && focused && cursor != null)) {
    const item = truncate(clean(value), Math.max(1, room - 4));

    add(head + (focused ? `‹ ${style(item, { inverse: true })} ›` : `  ${item}`), [], focused);
  } else {
    const text = clean(value);
    const at = focused ? cursorOf(field, value, cursor) : 0;
    const start = focused ? windowStart(text, at, room) : 0;
    let shown = truncate(text.slice(start), room, '');

    if(focused) {
      const end = at < text.length ? nextCluster(text, at) : at;
      const under = text.slice(at, end) || ' ';
      const rest = truncate(text.slice(end), Math.max(0, room - stringWidth(text.slice(start, at) + under)), '');

      shown = text.slice(start, at) + style(under, { inverse: true }) + rest;
    }

    add(head + shown, field.type == 'text' ? [{ x: indent, w: room, text, start }] : [], focused);
  }

  if(fault) add(' '.repeat(indent) + style(clean(fault), { fg: 'red' }));
  if(focused && field.help) add(' '.repeat(indent) + style(clean(field.help), { dim: true }));

  return lines;
}

/* all lines and the scroll that keeps the focused field visible */
function layout(fields, state, { width = 80, rows = Infinity, faults = {} } = {}) {
  const values = state.values ?? {};
  const visible = visibleFields(fields, values);
  /* a focus that just got hidden moves to the field before it */
  const index = fields.findIndex(f => f.name == state.focus);
  const focus = index < 0 ? visible[0] : visible.includes(fields[index]) ? fields[index] : (visible.filter(f => fields.indexOf(f) < index).pop() ?? visible[0]);
  const label = clamp(Math.max(0, ...fields.map(f => stringWidth(clean(f.name)))), 0, Math.max(1, Math.floor(width / 2) - 3));
  const lines = [];
  let first = 0,
    last = 0,
    active = 0;

  for(const field of visible) {
    const focused = field == focus;
    const own = fieldLines(field, valueOf(field, values), { focused, cursor: field.name == state.focus ? state.cursor : undefined, fault: faults[field.name], width, label });

    if(focused) {
      first = lines.length;
      last = first + own.length;
      active = first + Math.max(
        0,
        own.findIndex(l => l.active),
      );
    }

    for(const line of own) lines.push({ ...line, field });
  }

  const height = Math.max(0, Math.min(rows, lines.length));
  let scroll = state.scroll ?? 0;

  /* the whole field if it fits, the line of the cursor in any case */
  scroll = clamp(scroll, last - height, first);
  scroll = clamp(scroll, active - height + 1, active);
  scroll = clamp(scroll, 0, lines.length - height);

  return { lines, visible, focus, scroll, height };
}

/* form(fields, state, opts): the form as lines, one or more per field
 *
 *   form([{ name: 'fast', type: 'choice', values: ['on', 'off'] }], {})
 *   // ['> fast ‹ on ›'], the value styled
 *
 * state is { values: { name: value }, focus: name, cursor, scroll }, all
 * optional. opts: width (cells, 80), rows (most lines, all), faults
 * ({ name: why }, drawn under the field). scrolls to the focused field. */
export function form(fields, state = {}, opts = {}) {
  const { lines, scroll, height } = layout(fields, state, opts);

  return lines.slice(scroll, scroll + height).map(l => l.text);
}

/* formKey(fields, state, key, opts): a new state, after a decoded key
 *
 *   const fields = [{ name: 'fast', type: 'choice', values: ['on', 'off'] }];
 *
 *   formKey(fields, {}, { name: 'right' })
 *   // { values: { fast: 'off' }, focus: 'fast', scroll: 0 }
 *
 * opts: those given to form(), and row, col of its first cell on screen,
 * 1-based. enter and escape add action: 'submit' or 'cancel'.
 *
 *   key                  effect
 *   up down tab          the field before or after, wheel too
 *   left right           choice value, list option or text cursor
 *   space                list: toggle the option
 *   backspace delete     text, free choice: erase, ctrl-u all of it
 *   home end             text: cursor
 *   a character, paste   text, free choice: insert
 *   left button          focus, pick the option or cursor position */
export function formKey(fields, state = {}, key, { row = 1, col = 1, ...opts } = {}) {
  const { lines, visible, focus, scroll } = layout(fields, state, opts);
  const values = { ...state.values };
  const next = { values, focus: focus?.name, scroll };
  const name = key?.name;

  if(focus && focus.name == state.focus && state.cursor != null) next.cursor = state.cursor;

  const finish = () => {
    next.scroll = layout(fields, next, opts).scroll;
    return next;
  };
  const move = field => {
    if(field && field.name != next.focus) {
      next.focus = field.name;
      delete next.cursor;
    }
  };
  const step = d => visible.length && move(visible[(visible.indexOf(focus) + d + visible.length) % visible.length]);
  const toggle = (field, n) => {
    const set = valueOf(field, values);
    const option = field.values?.[n];

    if(option === undefined) return;

    const listed = field.values.filter(v => (v == option ? !set.includes(v) : set.includes(v)));

    /* entries that are no option of the field stay */
    values[field.name] = listed.concat(set.filter(v => !field.values.includes(v)));
  };

  const m = key?.mouse;

  if(m) {
    if(m.action == 'wheel') {
      step(m.button == 'wheelup' || m.button == 'wheelleft' ? -1 : 1);
    } else if(m.button == 'left' && m.action == 'press') {
      const under = m.y - row;
      const line = under >= 0 && under < (opts.rows ?? Infinity) ? lines[scroll + under] : undefined;

      if(!line) return next;

      const x = m.x - col;
      const part = line.parts.find(p => x >= p.x && x < p.x + p.w);
      const was = next.focus;

      move(line.field);

      if(part?.option !== undefined) {
        next.cursor = part.option;
        toggle(line.field, part.option);
      } else if(part) {
        let at = part.start;

        while(at < part.text.length && stringWidth(part.text.slice(part.start, nextCluster(part.text, at))) <= x - part.x) at = nextCluster(part.text, at);

        next.cursor = at;
      } else if(line.field.type == 'choice' && was == line.field.name && line.active && next.cursor == null) {
        cycle(line.field, 1);
      }
    }

    return finish();
  }

  function cycle(field, d) {
    const options = field.values ?? [];
    const at = options.indexOf(valueOf(field, values));

    delete next.cursor;

    if(options.length) values[field.name] = options[at < 0 ? (d < 0 ? options.length - 1 : 0) : (at + d + options.length) % options.length];
  }

  if(name == 'escape') next.action = 'cancel';
  else if(name == 'return' || name == 'enter') next.action = 'submit';
  else if(name == 'up' || (name == 'tab' && key.shift)) step(-1);
  else if(name == 'down' || name == 'tab') step(1);
  else if(!focus) return next;
  else if(focus.type == 'list') {
    const value = valueOf(focus, values);
    const at = cursorOf(focus, value, next.cursor);
    const n = focus.values?.length || 1;

    if(name == 'left' || name == 'right') next.cursor = (at + (name == 'left' ? n - 1 : 1)) % n;
    else if(name == 'space') toggle(focus, at);
  } else if(focus.type == 'choice' && (name == 'left' || name == 'right')) {
    cycle(focus, name == 'left' ? -1 : 1);
  } else if(focus.type == 'text' || focus.free) {
    edit(focus, key);
  }

  return finish();

  /* a free choice without a cursor shows an option: typing replaces it */
  function edit(field, key) {
    const free = field.type == 'choice';
    const picked = free && next.cursor == null && (field.values ?? []).includes(valueOf(field, values));
    const value = String(valueOf(field, values));
    const at = free ? value.length : cursorOf(field, value, next.cursor);
    const insert = typed(key);
    const put = (text, cursor) => {
      values[field.name] = text;
      next.cursor = cursor;
    };

    if(key.ctrl && name == 'u') put('', 0);
    else if(name == 'backspace') {
      const from = picked ? 0 : at > 0 ? prevCluster(value, at) : 0;

      put(picked ? '' : value.slice(0, from) + value.slice(at), from);
    } else if(name == 'delete' && !free) {
      if(at < value.length) put(value.slice(0, at) + value.slice(nextCluster(value, at)), at);
    } else if(name == 'left') next.cursor = at > 0 ? prevCluster(value, at) : 0;
    else if(name == 'right') next.cursor = at < value.length ? nextCluster(value, at) : at;
    else if(name == 'home') next.cursor = 0;
    else if(name == 'end') next.cursor = value.length;
    else if(insert) {
      const before = picked ? '' : value.slice(0, at);

      put(before + insert + (picked ? '' : value.slice(at)), before.length + insert.length);
    }
  }
}

/* the text a key types into a field, a paste on one line */
function typed(key) {
  if(key?.name == 'paste') return clean(String(key.paste ?? '').replace(/\r\n?|\n/g, ' '));

  return typedText(key);
}
