#!/usr/bin/env qjsm
import * as fs from 'fs';
import * as path from 'path';
import { Pointer } from 'pointer';
import * as std from 'std';
import * as os from 'os';
import { isatty, read, readdir, SIGINT, signal, setTimeout, ttyGetWinSize } from 'os';
import { ttySetRaw } from 'misc';
import { getOpt, isMainModule } from 'util';
import { ENTRY, callees, callers, dependencies, findDefines, findFunctions, findIdentifiers, findTypes, isDefined, lex, reachable, scan, unimplemented, unreachable, unusedFunctions, inactiveLines, formatDefines, parseDefines } from 'lang/c.js';
import { setScrollRegion, resetScrollRegion } from 'terminal';
import { Screen } from 'terminal/screen';
import process from 'process';
import { splitLib, joinLib, amalgamate, followUps } from 'lang/c/split.js';
import { Project } from 'lang/c/project.js';

const COMMENT = new Set(['singleLineComment', 'multiLineComment']);

function* walkFiles(dir) {
  const [entries, err] = readdir(dir);
  if(err || !entries) return;

  for(const entry of entries.filter(e => e != '.' && e != '..').sort()) {
    const p = `${dir.replace(/\/+$/, '')}/${entry}`;
    const [sub, subErr] = readdir(p);

    if(!subErr && sub) yield* walkFiles(p);
    else if(/\.[ch]$/i.test(entry)) yield p;
  }
}

/** Replaces each directory in `paths` with the *.c/*.h files below it (recursively, sorted). */
function expandPaths(paths) {
  return paths.flatMap(p => {
    const [entries, err] = readdir(p);
    return p != '-' && !err && entries ? [...walkFiles(p)] : [p];
  });
}

const KINDS = ['function', 'define', 'macro', 'typedef', 'struct', 'union', 'class', 'enum'];
/* hidden full position of a placed record: { file, line, column, offset, end, endLine, endColumn } */
const SRC = Symbol('src');
const SHOWN = Object.freeze({ [Symbol.toStringTag]: 'Shown' });

/* xterm-256color palette */
const COLOR = {
  gutter: 240,
  rule: 238,
  path: 110,
  pos: 180,
  dim: 245,
  warn: 203,
  label: { declaration: 39, prototype: 178, reference: 108, dependency: 175 },
  kind: { function: 39, data: 114, struct: 214, union: 214, class: 214, enum: 178, typedef: 141, macro: 203, define: 215, field: 150, enumerator: 150, label: 245 },
  code: { keyword: 141, string: 150, number: 215, comment: 244, directive: 109, ident: 252 },
};
const MARK = '\x1b[1;38;5;231;48;5;25m';
const NUMBER = /^(decimal|hexadecimal|octal|binary|float)/;

const pos = p => p?.[SRC] ?? p;

/** True if `format()` knows how to lay out `v`: a record from this tool, or an array of them. */
export function showable(v) {
  if(Array.isArray(v)) return v.length > 0 && v.every(showable);
  if(!v || typeof v != 'object' || typeof v.name != 'string') return false;
  return !!(v.declaration && v.prototype) || (!!(v.kind || v.type) && (v.line !== undefined || !!v[SRC]));
}

const sourceCache = new Map();
const readLines = file => {
  if(!sourceCache.has(file)) {
    let lines = null;
    try {
      lines = fs.readFileSync(file, 'utf8').split('\n');
    } catch(e) {}
    sourceCache.set(file, lines);
  }
  return sourceCache.get(file);
};

/** Colors the C in `text`; `marks` are [line, column, style = 'mark'] (1-based, within `text`) of tokens to emphasise. Returns one string per line. */
function highlightC(text, marks, paint, width) {
  const out = [''],
    vis = [0];
  const put = (s, code, mark) => {
    for(const [i, seg] of s.split('\n').entries()) {
      if(i) {
        out.push('');
        vis.push(0);
      }
      const n = out.length - 1;
      const room = Math.max(0, width - vis[n]);
      const part = seg.replace(/\t/g, '  ');
      const cut = part.length > room ? part.slice(0, Math.max(0, room - 1)) + '…' : part;
      vis[n] += cut.length;
      out[n] += paint(mark ? (mark[2] ?? 'mark') : code, cut);
    }
  };

  try {
    const lexer = new CLexer(text, undefined, '<show>');
    let t;
    while((t = lexer.nextToken())) {
      let code = COLOR.code.ident;
      if(t.type == 'whitespace') code = null;
      else if(COMMENT.has(t.type)) code = COLOR.code.comment;
      else if(t.type == 'preprocessor') code = COLOR.code.directive;
      else if(t.type == 'string_literal' || t.type == 'char_literal') code = COLOR.code.string;
      else if(NUMBER.test(t.type)) code = COLOR.code.number;
      else if(t.type == t.lexeme && /^[a-z_]\w*$/.test(t.lexeme)) code = COLOR.code.keyword;
      else if(t.type != 'identifier') code = COLOR.dim;
      put(
        t.lexeme,
        code,
        marks.find(([l, c]) => l == t.loc.line && c == t.loc.column),
      );
    }
  } catch(e) {
    return text.split('\n').map(l => l.slice(0, width));
  }
  return out;
}

/*
 * A screen row of show() output is a String object that also says what a click on it means:
 *
 *   atoms  pointer atoms of the record part the row shows, relative to the record
 *   src    { file, line, column } the row points at
 *   cells  [{ x0, x1, atoms }] clickable parts with their own pointer (1-based screen x)
 *   code   { file, line, text, x0, from, lead } for rows of source text
 *   item   index of the record in the shown array
 *   root   code of the object `atoms` is relative to, when it is not the record itself
 */
const tag = (s, meta) => Object.assign(new String(s), meta);
const visibleLength = s => String(s).replace(/\x1b\[[0-9;]*m/g, '').length;

/** A row from parts `[text, color, atoms?, raw?]`; a part with `atoms` becomes a clickable cell. `raw` replaces `text` in the output (pre-painted text of the same width). */
function parts(o, list, meta = {}) {
  const cells = [];
  let x = meta.x ?? 1,
    s = '';

  for(const [text, color, atoms, raw] of list) {
    s += raw ?? (color == null ? text : o.paint(color, text));
    if(atoms) cells.push({ x0: x, x1: x + text.length - 1, atoms });
    x += text.length;
  }

  return tag(s, { ...meta, cells });
}

/** The source column (1-based) shown at 0-based display offset `d` of `text` read from index `from`; tabs show as 2 columns, `lead` columns are the '…' prefix of a windowed line. */
export function srcColAt(text, from, lead, d) {
  let shown = lead,
    i = from;

  for(; i < text.length; i++) {
    const w = text[i] == '\t' ? 2 : 1;
    if(d < shown + w) return i + 1;
    shown += w;
  }

  return text.length + 1;
}

/** The source lines of `p` as gutter-numbered rows, with the token at p.line:p.column emphasised. */
function snippet(p, o, mark = true, atoms = []) {
  const lines = o.read(p.file);
  const gutter = (n, bar = '│') => `  ${String(n).padStart(o.gw)} ${o.paint(COLOR.gutter, bar)} `;
  if(!lines) return [tag(`  ${' '.repeat(o.gw)} ${o.paint(COLOR.gutter, '│')} ${o.paint(COLOR.warn, `(cannot read ${p.file})`)}`, { atoms })];

  const first = p.line,
    last = Math.min(Math.max(p.endLine ?? p.line, p.line), lines.length);
  const shown = Math.min(last, first + o.lines - 1);
  let text = lines.slice(first - 1, shown).join('\n'),
    col = p.column,
    lead = '',
    from = 0;

  /* a long single line is windowed around the mark */
  if(first == shown && text.length > o.width) {
    from = Math.max(0, col - 1 - 40);
    lead = from ? '…' : '';
    text = lead + text.slice(from, from + o.width);
    col = col - from + lead.length;
  }

  const rows = highlightC(text, mark && p.column ? [[1, col]] : [], o.paint, o.width).map((row, i) => {
    const n = first + i;
    return tag(gutter(n) + row, { atoms, src: { file: p.file, line: n, column: p.column }, code: { file: p.file, line: n, text: lines[n - 1], x0: o.gw + 6, from, lead: lead.length } });
  });
  if(shown < last) rows.push(tag(`  ${' '.repeat(o.gw)} ${o.paint(COLOR.gutter, '┊')} ${o.paint(COLOR.dim, `… ${last - shown} more line${last - shown > 1 ? 's' : ''}`)}`, { atoms }));
  return rows;
}

const where = (p, o) => o.paint(COLOR.path, p.file ?? '?') + o.paint(COLOR.pos, `:${p.line}:${p.column}`);

/**
 * One annotated source location: `label  file:line:col  note`, then its source. `atoms` is where
 * the location lives in the record; `obj` is the object holding file/line/column (only keys it has
 * become clickable).
 */
function location(label, p, o, { note = '', mark = true, atoms = [], obj = p, root } = {}) {
  const key = k => (obj && Object.hasOwn(obj, k) ? [...atoms, k] : undefined);
  const head = parts(
    o,
    [
      [label.padEnd(13), COLOR.label[label] ?? COLOR.dim, atoms],
      [p.file ?? '?', COLOR.path, key('file')],
      [`:${p.line}`, COLOR.pos, key('line')],
      [`:${p.column}`, COLOR.pos, key('column')],
      ...(note ? [['  ' + note, COLOR.dim]] : []),
    ],
    { atoms, src: { file: p.file, line: p.line, column: p.column } },
  );
  return [head, ...snippet(p, o, mark, atoms)].map(r => (root ? Object.assign(r, { root }) : r));
}

const rule = o => o.paint(COLOR.rule, '─'.repeat(Math.min(o.width, 72)));

/**
 * The lines of a body that use something: a `dependencies` header (use and name counts, each name
 * with how often) and one source row per line, every dependency on it emphasised.
 */
function dependencyRows(deps, o, { atoms = [], computed = false, root } = {}) {
  const names = new Map();
  for(const d of deps) names.set(d.name, (names.get(d.name) ?? 0) + 1);

  const list = [];
  for(const [name, n] of [...names].slice(0, 12))
    list.push([name, o.ids?.get(name)?.declaration ? (COLOR.kind[o.ids.get(name).declaration.kind] ?? COLOR.dim) : COLOR.dim], [n > 1 ? `×${n}` : '', COLOR.dim], [' ']);
  if(names.size > 12) list.push([`+${names.size - 12}`, COLOR.dim]);

  const head = parts(
    o,
    [
      ['dependencies'.padEnd(13), COLOR.label.dependency, atoms.length ? atoms : undefined],
      [`${deps.length} use${deps.length == 1 ? '' : 's'} of ${names.size} name${names.size == 1 ? '' : 's'}  `, COLOR.dim],
      ...list,
    ],
    { atoms },
  );
  const rows = [head];

  const byLine = new Map();
  for(const [i, d] of deps.entries()) {
    const k = `${d.file}\0${d.line}`;
    byLine.set(k, [...(byLine.get(k) ?? []), [d, i]]);
  }

  for(const group of [...byLine.values()].slice(0, o.refs)) {
    const first = group[0][0];
    const lines = o.read(first.file);
    const text = lines?.[first.line - 1];
    const at = computed ? [group[0][1]] : [...atoms, group[0][1]];
    const used = [...new Set(group.map(([d]) => d.name))].join(', ');

    if(text === undefined) {
      rows.push(tag(`  ${' '.repeat(o.gw)} ${o.paint(COLOR.gutter, '│')} ${o.paint(COLOR.warn, `(cannot read ${first.file})`)}`, { atoms: at }));
      continue;
    }

    const hl = highlightC(
      text,
      group.map(([d]) => [1, d.column]),
      o.paint,
      o.width,
    )[0];
    rows.push(
      tag(`  ${String(first.line).padStart(o.gw)} ${o.paint(COLOR.gutter, '│')} ${hl}  ${o.paint(COLOR.dim, '→ ' + used)}`, {
        atoms: at,
        src: { file: first.file, line: first.line, column: first.column },
        code: { file: first.file, line: first.line, text, x0: o.gw + 6, from: 0, lead: 0 },
        ...(root ? { root } : {}),
      }),
    );
  }
  if(byLine.size > o.refs) rows.push(o.paint(COLOR.dim, `… ${byLine.size - o.refs} more lines`));

  return rows.map(r => (root && typeof r != 'string' ? Object.assign(r, { root }) : r));
}

function formatIdentifier(r, o) {
  const d = pos(r.declaration);
  const raw = o.ids?.get(r.name);
  const fromRaw = !Array.isArray(r.references) && raw;
  const refs = (Array.isArray(r.references) ? r.references : raw?.references) ?? [];
  const nrefs = Array.isArray(r.references) ? r.references.length : typeof r.references == 'number' ? r.references : refs.length;
  const protos = (r.prototype?.length ? r.prototype : raw?.prototype) ?? [];
  const computedDeps = !Array.isArray(r.dependencies);
  const deps = (computedDeps ? (o.ids ? dependencies(o.ids, r.name) : []) : r.dependencies).map(x => ({ ...pos(x), name: x.name }));
  const meta = [
    r.declaration.static ? 'static' : null,
    `${protos.length} prototype${protos.length == 1 ? '' : 's'}`,
    nrefs ? `${nrefs} reference${nrefs == 1 ? '' : 's'}` : null,
    deps.length ? `${deps.length} dependenc${deps.length == 1 ? 'y' : 'ies'}` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const root = fromRaw ? `ids.get(${JSON.stringify(r.name)})` : undefined;

  o.gw = Math.max(String(d.line).length, ...protos.map(p => String(pos(p).line).length), ...refs.slice(0, o.refs).map(p => String(pos(p).line).length), ...deps.map(x => String(x.line).length));

  const out = [
    parts(
      o,
      [
        [`■ ${r.declaration.kind}`, COLOR.kind[r.declaration.kind] ?? COLOR.dim, ['declaration', 'kind']],
        [' '],
        [r.name, 255, ['name']],
        ['  '],
        [meta, COLOR.dim, ['references']],
        ...(nrefs ? [] : [['  '], ['✗ unreferenced', COLOR.warn]]),
      ],
      { atoms: [], src: { file: d.file, line: d.line, column: d.column } },
    ),
  ];
  out.push(...location('declaration', d, o, { note: d.in ? `in ${d.in}` : '', atoms: ['declaration'], obj: r.declaration }));
  for(const [i, p] of protos.entries()) out.push(...location('prototype', pos(p), o, { atoms: ['prototype', i], obj: p, root: fromRaw ? root : undefined }));
  for(const [i, p] of refs.slice(0, o.refs).entries())
    out.push(...location('reference', pos(p), o, { note: pos(p).in ? `in ${pos(p).in}` : '', atoms: ['references', i], obj: p, root: fromRaw ? root : undefined }));
  if(refs.length > o.refs) out.push(o.paint(COLOR.dim, `… ${refs.length - o.refs} more references`));
  if(deps.length) out.push(...dependencyRows(deps, o, computedDeps ? { computed: true, root: `dependencies(${JSON.stringify(r.name)})` } : { atoms: ['dependencies'] }));
  if(refs.length <= o.refs && nrefs > refs.length && !refs.length) out.push(o.paint(COLOR.dim, `(${nrefs} references; use ids.get('${r.name}') for their locations)`));
  return out;
}

function formatType(r, o) {
  const p = pos(r);
  const kind = r.kind ?? r.type;
  const meta = [r.size != null ? `size ${r.size}` : null, r.align != null ? `align ${r.align}` : null, r.target ? `= ${r.target}` : null].filter(Boolean).join(' · ');
  o.gw = String(p.endLine ?? p.line).length;

  const out = [
    parts(o, [[`■ ${kind}`, COLOR.kind[kind] ?? COLOR.dim, [r.kind ? 'kind' : 'type']], [' '], [r.name ?? '<anonymous>', 255, ['name']], ['  '], [meta, COLOR.dim, ['size']]], {
      atoms: [],
      src: { file: p.file, line: p.line, column: p.column },
    }),
  ];
  if(p.file) out.push(...location('declaration', p, o, { mark: false, obj: r }));

  const fields = r.fields ?? [];
  if(fields.length) {
    const named = fields.map((f, i) => [f, i]).filter(([f]) => f.name != null || f.type);
    if(kind == 'enum') {
      const items = [['  ']];
      for(const [f, i] of named) items.push([f.name, COLOR.kind.enumerator, ['fields', i, 'name']], [', ', COLOR.dim]);
      out.push(parts(o, items.slice(0, -1), { atoms: ['fields'] }));
    } else {
      const w = Math.max(...named.map(([f]) => (f.type ?? '').length));
      out.push(o.paint(COLOR.dim, `  offset  size  ${'type'.padEnd(w)}  name`));
      for(const [f, i] of named) {
        const off = f.offset == null ? '?' : '+' + f.offset + (f.bitOffset ? '.' + f.bitOffset : '');
        out.push(
          parts(
            o,
            [
              ['  '],
              [off.padStart(6), COLOR.pos, ['fields', i, 'offset']],
              ['  '],
              [String(f.size ?? '?').padStart(4), COLOR.pos, ['fields', i, 'size']],
              ['  '],
              [(f.type ?? '').padEnd(w), COLOR.code.keyword, ['fields', i, 'type']],
              ['  '],
              [f.name ?? '', COLOR.code.ident, ['fields', i, 'name']],
              ...(f.bits !== undefined ? [[` : ${f.bits}`, COLOR.dim, ['fields', i, 'bits']]] : []),
            ],
            { atoms: ['fields', i], src: { file: p.file, line: p.line, column: p.column } },
          ),
        );
      }
    }
  }
  return out;
}

function formatDefine(r, o) {
  const p = pos(r);
  o.gw = String(p.endLine ?? p.line).length;
  const sig = r.kind == 'macro' ? `(${r.params.join(', ')})` : '';
  const out = [
    parts(
      o,
      [
        [`■ ${r.kind}`, COLOR.kind[r.kind] ?? COLOR.dim, ['kind']],
        [' '],
        [r.name + sig, 255, ['name']],
        ['  '],
        ['= ', COLOR.dim],
        [r.value, null, ['value'], highlightC(r.value, [], o.paint, o.width).join(' ')],
      ],
      { atoms: [], src: { file: p.file, line: p.line, column: p.column } },
    ),
  ];
  if(p.file) out.push(...location('declaration', p, o, { mark: false, obj: r }));
  return out;
}

function formatFunction(r, o) {
  const p = pos(r);
  o.gw = String(p.endLine ?? p.line).length;
  const out = [
    parts(o, [['■ function', COLOR.kind.function, ['kind']], [' '], [r.name, 255, ['name']], ['  '], [`${(p.endLine ?? p.line) - p.line + 1} lines`, COLOR.dim]], {
      atoms: [],
      src: { file: p.file, line: p.line, column: p.column },
    }),
  ];
  if(p.file) out.push(...location('declaration', p, o, { obj: r }));
  return out;
}

/** The active show() filter: `file`/`name` are RegExp or null, `kind` is a Set or null; set by the REPL's `\filter`. */
const filter = { file: null, kind: null, name: null };

const filterActive = () => !!(filter.file || filter.kind || filter.name);

/** True if record `r` passes every set part of the filter (file: its declaration's file, kind: its kind, name: its name). */
function passes(r) {
  const p = pos(r.declaration ?? r);
  return (!filter.file || filter.file.test(p?.file ?? '')) && (!filter.kind || filter.kind.has(r.declaration?.kind ?? r.kind ?? r.type)) && (!filter.name || filter.name.test(r.name ?? ''));
}

const filterText = () => [filter.file && `file=${filter.file.source}`, filter.kind && `kind=${[...filter.kind].join(',')}`, filter.name && `name=${filter.name.source}`].filter(Boolean).join(' ');

/**
 * formatRows: lays out extract-c records as colored (xterm-256color), annotated text, and keeps
 * what a click on each row means. Source text is looked up by each record's file and line/column
 * range.
 *
 * ```js
 * const { text, rows } = formatRows(ids.get('main'), { color: false });
 * ```
 *
 *   object|array  value         identifier / type / function / define / macro record(s)
 *   boolean       opts.color    default: stdout is a terminal
 *   number        opts.width    columns, default: terminal width
 *   number        opts.lines    source lines per location, default 12
 *   number        opts.refs     references per identifier, default 20
 *   number        opts.items    array items, default 20
 *   function      opts.read     file => lines[] | null, default: reads the file
 *
 *   returns  { text, rows, cols }: text without trailing newline, one tagged row per line
 *   throws   TypeError if `value` is not showable
 *
 * records not passing `show.filter` are left out (see the REPL's `\filter`).
 */
export function formatRows(value, opts = {}) {
  if(!showable(value)) throw new TypeError('format(): not an extract-c record');

  const color = opts.color ?? isatty(1);
  let cols = 100;
  try {
    cols = ttyGetWinSize?.(1)?.[0] || cols;
  } catch(e) {}
  cols = opts.width ?? cols;

  const o = {
    paint: color ? (code, s) => (code == null ? s : code == 'mark' ? `${MARK}${s}\x1b[0m` : `\x1b[38;5;${code}m${s}\x1b[0m`) : (code, s) => s,
    width: Math.max(40, cols - 8),
    lines: opts.lines ?? 12,
    refs: opts.refs ?? 20,
    read: opts.read ?? readLines,
    ids: show.ids,
    gw: 1,
  };
  const all = Array.isArray(value) ? value : [value];
  const entries = all.map((r, i) => [r, i]).filter(([r]) => !filterActive() || passes(r));
  const rows = [];

  if(filterActive()) rows.push(o.paint(COLOR.dim, `filter ${filterText()}  (${entries.length} of ${all.length})`));
  if(!entries.length) return { text: String(rows[0]), rows, cols };

  const shownItems = entries.slice(0, opts.items ?? 20);
  for(const [n, [r, idx]] of shownItems.entries()) {
    if(n) rows.push(rule(o));
    const part = r.declaration && r.prototype ? formatIdentifier(r, o) : r.kind == 'define' || r.kind == 'macro' ? formatDefine(r, o) : r.kind == 'function' ? formatFunction(r, o) : formatType(r, o);
    for(const row of part) rows.push(Object.assign(typeof row == 'string' ? tag(row, {}) : row, { item: idx }));
  }
  if(entries.length > shownItems.length) rows.push(o.paint(COLOR.dim, `… ${entries.length - shownItems.length} more`));

  return { text: rows.join('\n'), rows, cols };
}

/** format: `formatRows(value, opts).text`. */
export function format(value, opts) {
  return formatRows(value, opts).text;
}

/**
 * The part of a show() row under terminal column `x`: `{ atoms, item, root, src }` where `atoms`
 * are pointer atoms relative to the record, `src` is `{ file, line, column }` (for source text the
 * column of the character clicked), or null for a row that points nowhere.
 */
export function locate(row, x) {
  if(!row || (!row.atoms && !row.cells?.length && !row.code)) return null;

  const cell = row.cells?.find(c => x >= c.x0 && x <= c.x1);
  let src = row.src && { ...row.src };
  if(row.code) {
    const c = row.code;
    src = { file: c.file, line: c.line, column: x < c.x0 ? 1 : srcColAt(c.text, c.from, c.lead, x - c.x0) };
  }

  return { atoms: cell?.atoms ?? row.atoms ?? [], item: row.item, root: row.root, src };
}

/**
 * The show() row under screen cell (x, y), when the output ends just above screen row `promptRow`
 * on a terminal `cols` wide (long rows wrap onto several screen rows). Returns `{ row, x }` with
 * `x` unwrapped, or null.
 */
export function rowAt(rows, cols, promptRow, x, y) {
  const heights = rows.map(r => Math.max(1, Math.ceil(visibleLength(r) / cols)));
  let top = promptRow - heights.reduce((a, b) => a + b, 0);

  for(const [i, h] of heights.entries()) {
    if(y >= top && y < top + h) return { row: rows[i], x: x + (y - top) * cols };
    top += h;
  }

  return null;
}

/** A JSON pointer string in `.prop[0].value` form for `atoms`; '' for the root. */
export function pointerString(atoms) {
  const s = String(Pointer.of(...atoms));
  return !s || s[0] == '[' ? s : '.' + s;
}

/**
 * JS code that reaches the clicked part from globalThis: `globalThis.records[2].references[3]`.
 * `roots` is { records, dead, ids }; a value found in none of them is reached as `globalThis.shown`.
 */
export function codeFor(shown, hit, roots) {
  let base;
  const named = (list, name, i) => (Array.isArray(list) && list[i] === shown ? name : null);

  if(hit.root) base = hit.root;
  else if(Array.isArray(shown)) base = (roots.records === shown ? 'records' : roots.dead === shown ? 'dead' : 'shown') + `[${hit.item}]`;
  else {
    const i = roots.records?.indexOf(shown) ?? -1,
      j = roots.dead?.indexOf(shown) ?? -1;
    base = i >= 0 ? `records[${i}]` : j >= 0 ? `dead[${j}]` : roots.ids?.get(shown.name) === shown ? `ids.get(${JSON.stringify(shown.name)})` : 'shown';
  }

  return `globalThis.${base}${pointerString(hit.atoms)}`;
}

/**
 * show: prints `format(value, opts)` to stdout; returns a marker the REPL does not echo. `show.ids`
 * (set by `--repl`) resolves reference lists of `-c` records; `show.last` keeps the rows of the
 * latest output for clicks and `show.history` those of the last 100 (the REPL's scrollback).
 */
export function show(value, opts) {
  const { text, rows, cols } = formatRows(value, opts);
  std.out.puts(text + '\n');
  show.last = { value, rows, cols };
  show.history.push(show.last);
  if(show.history.length > 100) show.history.shift();
  return SHOWN;
}
show.ids = null;
show.last = null;
show.history = [];
show.filter = filter;

const LOC_MODES = ['line', 'offset', 'loc', 'range', 'file', 'start', 'end'];

/**
 * Rewrites the position properties of `rec` (`line`, `column`, `offset`, `end`, as the
 * finders record them) into the requested shapes: `line` -> .line + .column, `offset` ->
 * .offset, `loc` -> .loc { line, column, file }, `range` -> .range { start, end, file },
 * `file` -> .file, `start` -> .start "<file>:<line>:<column>", `end` -> .end
 * "<file>:<line>:<column>" (just past the last character).
 */
function placed(rec, file, modes) {
  const { line, column, offset, end, endLine, endColumn, file: own, ...rest } = rec;
  const f = own ?? file;
  const out = { ...rest };

  if(modes.includes('line')) Object.assign(out, { line, column });
  if(modes.includes('offset')) out.offset = offset;
  if(modes.includes('loc')) out.loc = { line, column, file: f };
  if(modes.includes('range')) out.range = { start: offset, end, file: f };
  if(modes.includes('file')) out.file = f;
  if(modes.includes('start')) out.start = `${f}:${line}:${column}`;
  if(modes.includes('end')) out.end = `${f}:${endLine}:${endColumn}`;

  Object.defineProperty(out, SRC, { value: { file: f, line, column, offset, end, endLine, endColumn } });
  return out;
}

export function placedIdentifier(e, modes, count, ids) {
  const deps = ids ? dependencies(ids, e.name) : [];
  return {
    ...e,
    ...(count ? { references: e.references.length } : {}),
    declaration: e.declaration && placed(e.declaration, undefined, modes),
    prototype: e.prototype.map(p => placed(p, undefined, modes)),
    ...(count ? {} : { references: e.references.map(r => placed(r, undefined, modes)) }),
    dependencies: count ? deps.length : deps.map(d => placed(d, undefined, modes)),
  };
}

// declaration kinds `-i` leaves out: not what a symbol listing is after
const HIDDEN_KINDS = new Set(['macro', 'enumerator', 'label']);

/** `{ endLine, endColumn }` of character offset `off` in `source`. */
function endPos(source, off) {
  const before = source.slice(0, off),
    nl = before.lastIndexOf('\n');
  return { endLine: before.split('\n').length, endColumn: off - nl };
}

/** Predicate for a reference-count expression: `1`, `<=2`, `>1`, `!=0` or the inclusive range `1,4`; null if malformed. */
function countTest(expr) {
  let m;
  if((m = /^\s*(\d+)\s*,\s*(\d+)\s*$/.exec(expr))) return n => n >= +m[1] && n <= +m[2];
  if(!(m = /^\s*(<=|>=|==|!=|<|>|=)?\s*(\d+)\s*$/.exec(expr))) return null;
  const v = +m[2];
  return { '<=': n => n <= v, '>=': n => n >= v, '<': n => n < v, '>': n => n > v, '!=': n => n != v }[m[1]] ?? (n => n == v);
}

/**
 * Runs `prog` (e.g. `cpp`, `gcc -E`) on `file` and returns the text of `file` alone: lines of
 * included headers are dropped, the rest stay on the line they came from (via the `# N "file"`
 * markers), so positions match the original file. Macros are expanded, `#define`s are gone.
 * Returns null with a message on stderr if the preprocessor fails.
 */
function preprocess(prog, file, includes) {
  const quote = v => `'${v.replace(/'/g, `'\\''`)}'`;
  const f = std.popen(`${prog} ${includes.map(d => '-I' + quote(d)).join(' ')} ${quote(file)}`, 'r');
  const text = f.readAsString();
  if(f.close() != 0) {
    std.err.puts(`extract-c.js: ${prog} failed on ${file}\n`);
    return null;
  }

  const out = [];
  let main = null,
    mine = false,
    no = 1;

  for(const l of text.split('\n')) {
    const m = /^# (\d+) "((?:[^"\\]|\\.)*)"/.exec(l);

    if(m) {
      no = +m[1];
      if(main === null && !m[2].startsWith('<')) main = m[2];
      mine = m[2] === main;
      continue;
    }

    if(mine) out[no - 1] = l;
    no++;
  }

  return Array.from(out, l => l ?? '').join('\n');
}

/** Example `jq` queries for the JSON just written to `file`; `mode` is 'identifiers', 'types' or 'records' (-F alone). */
function jqHints(file, mode, count) {
  const q = {
    identifiers: [
      [count ? `.[] | select(.references == 0) | .name` : `.[] | select(.references | length == 0) | .name`, 'unused identifiers'],
      [`.[] | select(.declaration.kind == "function") | "\\(.name) \\(.declaration.line)"`, 'functions with line'],
      [`map(.name) | sort | .[]`, 'all names'],
    ],
    types: [
      [`.[] | select(.type == "struct") | "\\(.name) \\(.size)"`, 'struct names and sizes'],
      [`.[] | select(.type == "typedef") | "\\(.name) = \\(.target)"`, 'typedef targets'],
      [`map(.name) | sort | .[]`, 'all names'],
    ],
    records: [
      [`group_by(.kind) | map({ (.[0].kind): length }) | add`, 'count per kind'],
      [`.[] | select(.kind == "define") | "\\(.name) = \\(.value)"`, 'defines with value'],
      [`map(.name) | sort | .[]`, 'all names'],
    ],
  }[mode];

  return `wrote ${file}; try:\n` + q.map(([expr, what]) => `  jq -r '${expr}' ${file}  # ${what}`).join('\n');
}

/**
 * The REPL's `\filter` directive: `\filter file REGEX kind K[,K] name REGEX`, any subset;
 * `\filter clear [file|kind|name...]` unsets; no argument shows the filter. Returns the message to print.
 */
function setFilter(args) {
  const keys = ['file', 'kind', 'name'];

  try {
    if(args[0] == 'clear') for(const k of args.length > 1 ? args.slice(1) : keys) filter[k] = null;
    else {
      if(args.length % 2 || args.some((a, i) => !(i % 2) && !keys.includes(a))) return `usage: \\filter [file REGEX] [kind KIND[,KIND]] [name REGEX] | clear [file|kind|name]...\n`;
      for(let i = 0; i < args.length; i += 2) filter[args[i]] = args[i] == 'kind' ? new Set(args[i + 1].split(',')) : new RegExp(args[i + 1]);
    }
  } catch(e) {
    return `${e.message}\n`;
  }

  return (filterActive() ? `show() filter: ${filterText()}` : 'show() filter: none') + '\n';
}

/* ---- call graph: callees/callers/reachable/callTree and the browse() TUI ---- */

/**
 * callTree: the call graph below `name` as indented text; `↻` marks a function already on the path.
 *
 * ```js
 * callTree(ids, 'main', { depth: 2 })
 * // main
 * // ├─ parse
 * // │  └─ lex
 * // └─ run
 * ```
 *
 *   Map     ids          the identifier table
 *   string  name         root function
 *   number  opts.depth   levels to descend, default 3
 *   boolean opts.up      walk callers instead of callees
 *   boolean opts.color   default: stdout is a terminal
 */
export function callTree(ids, name, opts = {}) {
  const depth = opts.depth ?? 3;
  const paint = (opts.color ?? isatty(1)) ? (code, t) => `\x1b[38;5;${code}m${t}\x1b[0m` : (code, t) => t;
  const out = [paint(COLOR.kind.function, name)];

  const walk = (n, prefix, path) => {
    const next = [...new Set(opts.up ? callers(ids, n).map(s => s.caller) : callees(ids, n).map(s => s.callee))];
    for(const [i, c] of next.entries()) {
      const last = i == next.length - 1;
      const cycle = path.includes(c);
      out.push(prefix + paint(COLOR.gutter, last ? '└─ ' : '├─ ') + paint(isDefined(ids, c) ? COLOR.kind.function : COLOR.dim, c) + (cycle ? paint(COLOR.warn, ' ↻') : ''));
      if(!cycle && path.length < depth) walk(c, prefix + paint(COLOR.gutter, last ? '   ' : '│  '), [...path, c]);
    }
  };

  walk(name, '', [name]);
  return out.join('\n');
}

const fileInfoCache = new Map();

/** `{ lines, funcs, lineOf(offset) }` of a source file, or null if unreadable. */
function fileInfo(read, file) {
  const key = file;
  if(!fileInfoCache.has(key)) {
    const lines = read(file);
    let info = null;
    if(lines) {
      const text = lines.join('\n'),
        starts = [];
      let at = 0;
      for(const l of lines) {
        starts.push(at);
        at += l.length + 1;
      }
      let types, defines;
      info = {
        lines,
        funcs: findFunctions(text, file),
        get types() {
          return (types ??= findTypes(text, file));
        },
        get defines() {
          return (defines ??= findDefines(text, file));
        },
        lineOf: off => Math.max(1, starts.findLastIndex(s => s <= off) + 1),
      };
    }
    fileInfoCache.set(key, info);
  }
  return fileInfoCache.get(key);
}

const OPENABLE = new Set(['function', 'macro', 'struct', 'union', 'enum', 'class', 'typedef', 'data']);

/** True if `name` is declared in `ids` as something the browser can open (function, macro, type). */
const canOpen = (ids, name) => {
  const d = (ids.peek ? ids.peek(name) : ids.get(name))?.declaration;

  return d ? OPENABLE.has(d.kind) && !!d.file : !!ids.likely?.(name);
};

/** The first and last source line of the body of declaration `d` named `name`, or null. */
function bodyRange(info, name, d) {
  if(d.kind == 'function') {
    const f = info.funcs.find(f => f.name == name && f.line == d.line) ?? info.funcs.find(f => f.name == name);
    return { from: f ? info.lineOf(f.start) : d.line, to: f ? info.lineOf(f.end - 1) : Math.min(info.lines.length, d.line + 30) };
  }
  if(d.kind == 'data') return { from: d.line, to: Math.max(d.line, d.endLine ?? d.line) };
  if(d.kind == 'macro') {
    const m = info.defines.find(m => m.name == name && m.line == d.line) ?? info.defines.find(m => m.name == name);
    return { from: m?.line ?? d.line, to: m?.endLine ?? d.line };
  }
  const t = info.types.find(t => t.name == name && t.line <= d.line && (t.endLine ?? t.line) >= d.line) ?? info.types.find(t => t.name == name);
  return { from: t?.line ?? d.line, to: t?.endLine ?? t?.line ?? d.line };
}

/* inactiveRanges: the line ranges of file switched off by the -D/-U macros, [] without any. */
function inactiveRanges(b, file) {
  if(!b.defines) return [];

  if(!b.inactiveCache.has(file)) {
    const info = fileInfo(b.read, file);
    const maybe = n => !!(b.ids.peek ? b.ids.peek(n) : b.ids.get(n))?.macro?.length;
    b.dirCache ??= new Map();
    let ranges = [];

    try {
      if(info) ranges = inactiveLines(info.lines.join('\n'), file, b.defines, maybe, { include: b.include, cache: b.dirCache });
    } catch(e) {}

    b.inactiveCache.set(file, ranges);
  }

  return b.inactiveCache.get(file);
}

const inRanges = (ranges, line) => ranges.some(r => line >= r.from && line <= r.to);

/**
 * The browser's view of one declaration (function, macro, struct/union/enum/typedef): its source
 * lines and every dependency used inside them; `open` marks those that can be descended into.
 */
function openFrame(b, name) {
  const d = b.ids.get(name)?.declaration;
  const info = d && OPENABLE.has(d.kind) && d.file ? fileInfo(b.read, d.file) : null;
  if(!info) return null;

  const { from, to } = bodyRange(info, name, d);
  const lines = info.lines.slice(from - 1, to);

  const sites = dependencies(b.ids, name)
    .filter(s => s.file == d.file && s.line >= from && s.line <= to)
    .map(s => ({ ...s, callee: s.name, open: canOpen(b.ids, s.name) }));

  const e = b.ids.peek ? b.ids.peek(name) : b.ids.get(name);
  const defs = (e?.macro ?? []).filter(m => !m.undef).length;
  const cond = d.cond?.join(' && ');
  const off = inactiveRanges(b, d.file);

  return { name, kind: d.kind, file: d.file, from, to, lines, sites, cond, defs, off, declLine: d.line, inactive: inRanges(off, d.line), top: 0, sel: sites.findIndex(s => s.open) };
}

/**
 * makeBrowser: a call-graph browser state on ids, starting in name, null if name has no body in the
 * scanned files. Drive it with browserEvent(), draw it with renderBrowser().
 *
 *   function  read           file name to lines, default the file system
 *   function  extra.callersOf  name to the names of its callers, for the c key
 *   function  extra.info     a short status text for the footer
 *   function  extra.complete prefix to matching names, for the g prompt
 *   Map       extra.defines  macros -D/-U give, switches off the inactive #if lines
 *   function  extra.configs  the macros the conditions test, for the d pane
 *   function  extra.include  name, system, from to { file, text }, so a header's #defines count
 *   object    extra.io       { read(file) -> text|null, write(file, text), compiler(cc) -> Map|null }, for s l p
 *   Map       extra.base     macros of the compiler layer, kept out of saved files
 *   function  extra.files    () to the source files of the project, root-relative, for the t pane
 *   function  extra.search   text to [{ name, file }], names containing it, for the f pane
 *   function  extra.source   file to the text findTypes reads for the s pane, default the file itself
 *   function  extra.parsed   file to true once it is parsed, extra.openFile file to the first name in it
 */
export function makeBrowser(ids, name, read = readLines, extra = {}) {
  const b = { ids, read, stack: [], status: '', layout: null, done: false, prompt: null, list: null, defines: extra.defines ?? null, inactiveCache: new Map(), defVer: 0, include: extra.include ?? null, io: extra.io ?? null, base: extra.base ?? new Map(), ccName: extra.compiler ?? 'cc', defsFile: extra.defsFile ?? 'defines.txt', defs: null, configs: extra.configs ?? (() => []), complete: extra.complete ?? (() => []), callersOf: extra.callersOf ?? (n => [...new Set(callers(ids, n).map(c => c.caller))]), info: extra.info ?? (() => ''), find: null, search: extra.search ?? (q => b.complete(q).map(name => ({ name }))), struct: null, source: extra.source ?? (f => (read(f) ?? []).join('\n')), layouts: new Map(), tree: null, files: extra.files ?? (() => []), parsed: extra.parsed ?? (() => false), openFile: extra.openFile ?? (() => null) };
  const frame = openFrame(b, name);
  if(!frame) return null;
  b.stack.push(frame);
  return b;
}

const SITE_STYLE = { call: '\x1b[4;1;38;5;81m', sel: '\x1b[1;38;5;16;48;5;220m', dep: '\x1b[4;38;5;243m' };
const expandedCol = (line, col) => col + (line.slice(0, col - 1).match(/\t/g)?.length ?? 0);

/* setDefine: sets (value) or removes (undefined) a macro of b.defines and re-dims everything. */
function setDefine(b, name, value) {
  b.defines ??= new Map();
  if(value === undefined) b.defines.delete(name);
  else b.defines.set(name, value);

  b.defVer++;
  b.inactiveCache.clear();
  for(const f of b.stack) {
    f.off = inactiveRanges(b, f.file);
    f.inactive = inRanges(f.off, f.declLine);
  }
}

/* defsItems: the rows of the defines pane, the macros the conditions test. */
function defsItems(b, filter, query = '') {
  const q = query.toLowerCase();
  return b.configs().filter(e => (filter == 'all' || !e.defined) && e.name.toLowerCase().includes(q));
}

/* defsRefresh: rebuilds the rows after the filter or the search text changed. */
function defsRefresh(b) {
  const d = b.defs;
  d.items = defsItems(b, d.filter, d.query);
  d.sel = d.top = 0;
}

/* defsValue: what the pane shows for a macro: =VALUE, - for undefined, empty while nothing is evaluated. */
function defsValue(b, name) {
  return !b.defines ? '' : b.defines.has(name) ? '=' + b.defines.get(name) : '-';
}

/* defsLines: the right pane as the defines editor, w columns and h rows. */
function defsLines(b, w, h, paint) {
  const d = b.defs;
  const lines = [paint(d.focus ? 255 : COLOR.dim, clipAnsi(`defines  ${d.filter == 'all' ? 'all' : 'never defined'}  ${d.items.length}${d.query ? `  /${d.query}` : ''}`, w))];
  const rows = d.edit || d.search || d.file ? h - 2 : h - 1;

  if(d.sel < d.top) d.top = d.sel;
  else if(d.sel >= d.top + rows) d.top = d.sel - rows + 1;

  for(let i = 0; i < rows; i++) {
    const x = d.items[d.top + i];
    if(!x) {
      lines.push('');
      continue;
    }

    const val = defsValue(b, x.name);
    const right = `${val} ${x.uses}`.trim();
    const label = clipAnsi(x.name, Math.max(1, w - right.length - 1));
    const text = label + ' '.repeat(Math.max(1, w - label.length - right.length)) + right;
    lines.push(d.top + i == d.sel ? paint('mark', text) : val.startsWith('=') ? paint(255, text) : paint(COLOR.dim, text));
  }

  if(d.edit) lines.push(paint(255, clipAnsi(`${d.items[d.sel]?.name ?? ''} = ${d.edit.text}`, w - 1)) + paint(COLOR.dim, '▏'));
  else if(d.file) lines.push(paint(255, d.file.mode + ' ' + d.file.text.slice(-Math.max(1, w - 10))) + paint(COLOR.dim, '▏'));
  else if(d.search) lines.push(paint(255, clipAnsi(`/${d.query}`, w - 1)) + paint(COLOR.dim, '▏'));

  return lines;
}

const KIND_GLYPH = { function: 'f', macro: '#', define: '#', struct: 'S', union: 'U', enum: 'E', class: 'C', typedef: 't', data: 'v', enumerator: 'e' };
const plainLen = t => t.replace(/\x1b\[[0-9;]*m/g, '').length;

/* outlineItems: the declarations of file in source order, as { name, kind, line }. */
function outlineItems(ids, file) {
  const out = [];

  for(const e of ids.values()) {
    const d = e.declaration;
    if(d && d.file == file && KIND_GLYPH[d.kind]) out.push({ name: e.name, kind: d.kind, line: d.line });
  }

  return out.sort((a, b) => a.line - b.line || (a.name < b.name ? -1 : 1));
}

/* syncOutline: rebuilds the outline items when the frame's file changed or ids grew. */
function syncOutline(b, fr) {
  const o = b.outline;
  if(o.file == fr.file && o.n == b.ids.size) {
    if(o.ver != b.defVer) {
      const off = inactiveRanges(b, fr.file);
      for(const x of o.items) x.off = inRanges(off, x.line);
      o.ver = b.defVer;
    }
    return;
  }

  o.ver = b.defVer;

  o.file = fr.file;
  o.n = b.ids.size;
  o.items = outlineItems(b.ids, fr.file);
  const off = inactiveRanges(b, fr.file);
  for(const x of o.items) x.off = inRanges(off, x.line);
  o.sel = Math.max(0, o.items.findIndex(x => x.name == fr.name));
  o.top = 0;
}

/* keepOutlineSel: scrolls the outline so that its selection is on screen. */
function keepOutlineSel(o, h) {
  if(o.sel < o.top) o.top = o.sel;
  else if(o.sel >= o.top + h) o.top = o.sel - h + 1;
}

/* outlineLines: the right pane, w columns and h rows: a title, then one declaration per row. */
function outlineLines(b, fr, w, h, paint) {
  const o = b.outline;
  const lines = [paint(o.focus ? 255 : COLOR.dim, clipAnsi(`outline  ${(fr.file ?? '').split('/').at(-1)}`, w))];

  keepOutlineSel(o, h - 1);
  for(let i = 0; i < h - 1; i++) {
    const x = o.items[o.top + i];
    if(!x) {
      lines.push('');
      continue;
    }

    const num = String(x.line);
    const label = clipAnsi(`${KIND_GLYPH[x.kind]} ${x.name}`, Math.max(1, w - num.length - 1));
    const text = label + ' '.repeat(Math.max(1, w - label.length - num.length)) + num;
    const here = x.name == fr.name;
    lines.push(o.top + i == o.sel ? paint('mark', text) : x.off ? paint(COLOR.dim, text) : here ? paint(255, text) : paint(COLOR.kind[x.kind] ?? COLOR.dim, text));
  }

  return lines;
}

/* treeRows: the visible rows of the file tree, directories closed unless in t.open, as { path, name, depth, dir, open, count }. */
function treeRows(b) {
  const t = b.tree;
  const files = t.files;
  const count = new Map();
  const seen = new Set();
  const rows = [];

  if(!t.counts) {
    for(const f of files) for(let i = f.indexOf('/'); i >= 0; i = f.indexOf('/', i + 1)) count.set(f.slice(0, i), (count.get(f.slice(0, i)) ?? 0) + 1);
    t.counts = count;
  }

  for(const f of files) {
    const parts = f.split('/');
    let shown = true;

    for(let i = 0; i < parts.length - 1 && shown; i++) {
      const d = parts.slice(0, i + 1).join('/');

      if(!seen.has(d)) {
        seen.add(d);
        rows.push({ path: d, name: parts[i], depth: i, dir: true, open: t.open.has(d), count: t.counts.get(d) ?? 0 });
      }
      shown = t.open.has(d);
    }

    if(shown) rows.push({ path: f, name: parts.at(-1), depth: parts.length - 1, dir: false });
  }

  return rows;
}

/* syncTree: opens the directories above the frame's file and selects it when the frame changed. */
function syncTree(b, fr) {
  const t = b.tree;

  if(t.file !== fr.file) {
    const parts = (fr.file ?? '').split('/');

    t.file = fr.file;
    for(let i = 0; i < parts.length - 1; i++) t.open.add(parts.slice(0, i + 1).join('/'));
    t.rows = treeRows(b);
    t.sel = Math.max(0, t.rows.findIndex(r => r.path == fr.file));
  } else t.rows = treeRows(b);
}

/* treeLines: the right pane as the file tree, w columns and h rows. */
function treeLines(b, fr, w, h, paint) {
  const t = b.tree;
  const parsed = t.files.filter(f => b.parsed(f)).length;
  const lines = [paint(t.focus ? 255 : COLOR.dim, clipAnsi(`files  ${parsed} of ${t.files.length} parsed`, w))];

  keepOutlineSel(t, h - 1);
  for(let i = 0; i < h - 1; i++) {
    const r = t.rows[t.top + i];
    if(!r) {
      lines.push('');
      continue;
    }

    const text = clipAnsi(`${'  '.repeat(r.depth)}${r.dir ? (r.open ? '▾ ' : '▸ ') + r.name + '/' : (b.parsed(r.path) ? '● ' : '  ') + r.name}`, w);
    const row = text + ' '.repeat(Math.max(0, w - plainLen(text)));
    lines.push(t.top + i == t.sel ? paint('mark', row) : r.dir ? paint(COLOR.dim, row) : r.path == fr.file ? paint(255, row) : b.parsed(r.path) ? paint(COLOR.kind.function ?? 255, row) : row);
  }

  return lines;
}

/* layoutOf: the struct or union a type name stands for, with member offsets, null for anything else. */
function layoutOf(b, name) {
  const d = b.ids.get(name)?.declaration;

  if(!d?.file || !['struct', 'union', 'class', 'typedef'].includes(d.kind)) return null;

  const key = `${d.file}:${name}`;

  if(!b.layouts.has(key)) {
    let types = [];

    try {
      types = findTypes(b.source(d.file), d.file);
    } catch(e) {}

    let t = types.find(x => x.name == name && x.fields?.length && x.type != 'enum');

    if(!t) {
      const target = types.find(x => x.name == name && x.type == 'typedef')?.target;
      const tag = target?.replace(/^(struct|union|class) /, '');

      if(tag && tag != target) t = types.find(x => x.name == tag && x.fields?.length);
    }

    b.layouts.set(key, t ?? null);
  }

  return b.layouts.get(key);
}

/* structRows: the rows of a layout, the members with the padding between them, as { f } or { pad }. */
function structRows(t) {
  const rows = [];
  let end = 0;

  for(const f of t.fields) {
    if(t.type != 'union' && f.offset != null && f.offset > end) rows.push({ pad: f.offset - end });
    rows.push({ f });
    if(f.offset != null && f.size != null) end = Math.max(end, f.offset + f.size);
  }

  if(t.size != null && t.size > end) rows.push({ pad: t.size - end });

  return rows;
}

/* structType: the type name a member's type text names, as the g prompt would take it, or null. */
function structType(b, type) {
  const m = /(?:struct |union |enum |class )?([A-Za-z_]\w*)\s*[*\[]?[^A-Za-z_]*$/.exec(type);
  return m && b.ids.get(m[1])?.declaration ? m[1] : null;
}

/* syncStruct: the layout of the frame's type, the pane's rows follow the frame. */
function syncStruct(b, fr) {
  const st = b.struct;
  const t = layoutOf(b, fr.name);

  if(st.name !== fr.name) {
    st.name = fr.name;
    st.sel = 0;
    st.top = 0;
  }
  st.type = t;
  st.rows = t ? structRows(t) : [];
  st.sel = Math.min(st.sel, Math.max(0, st.rows.length - 1));
}

/* structLines: the right pane as a layout table, w columns and h rows: offset, size, name, type. */
function structLines(b, fr, w, h, paint) {
  const st = b.struct;
  const t = st.type;
  const head = t ? `${t.type} ${t.name ?? fr.name}  size ${t.size ?? '?'}  align ${t.align ?? '?'}` : `${fr.name}: not a struct or union`;
  const lines = [paint(st.focus ? 255 : COLOR.dim, clipAnsi(head, w))];

  keepOutlineSel(st, h - 1);
  for(let i = 0; i < h - 1; i++) {
    const r = st.rows[st.top + i];
    if(!r) {
      lines.push('');
      continue;
    }

    let text, color;

    if(r.pad !== undefined) {
      text = `     ${String(r.pad).padStart(3)}  · padding`;
      color = COLOR.warn;
    } else {
      const f = r.f;
      const off = f.offset == null ? '?' : f.bits !== undefined ? `${f.offset}.${f.bitOffset ?? 0}` : String(f.offset);
      const size = f.bits !== undefined ? `:${f.bits}` : f.size == null ? '?' : String(f.size);
      text = `${off.padStart(4)} ${size.padStart(3)}  ${f.name ?? '(anonymous)'}  ${f.type}`;
      color = f.offset == null ? COLOR.dim : structType(b, f.type) ? COLOR.kind.struct ?? 255 : 255;
    }

    text = clipAnsi(text, w);
    lines.push(st.top + i == st.sel ? paint('mark', text + ' '.repeat(Math.max(0, w - plainLen(text)))) : paint(color, text));
  }

  return lines;
}

/* findLines: the right pane as the project-wide name search, w columns and h rows: the box, then the matches. */
function findLines(b, fr, w, h, paint) {
  const f = b.find;
  const lines = [paint(f.focus ? 255 : COLOR.dim, clipAnsi(`find ${f.text}${f.focus ? '▏' : ''}`, w))];

  if(f.text.length < 2) f.rows = [];
  keepOutlineSel(f, h - 1);

  for(let i = 0; i < h - 1; i++) {
    const r = f.rows[f.top + i];

    if(!r) {
      lines.push(i == 0 && f.text.length < 2 ? paint(COLOR.dim, clipAnsi('type two letters of a name', w)) : i == 0 && !f.rows.length ? paint(COLOR.dim, 'no name like that') : '');
      continue;
    }

    const kind = b.ids.peek ? b.ids.peek(r.name)?.declaration?.kind : b.ids.get(r.name)?.declaration?.kind;
    const text = clipAnsi(`${KIND_GLYPH[kind] ?? '·'} ${r.name}${r.file ? '  ' + r.file : ''}`, w);

    lines.push(f.top + i == f.sel ? paint('mark', text + ' '.repeat(Math.max(0, w - plainLen(text)))) : paint(COLOR.kind[kind] ?? COLOR.dim, text));
  }

  return lines;
}

/* findEvent: the keys of the search pane, characters go to the box, enter opens the match. */
function findEvent(b, ev, lay) {
  const f = b.find;
  const h = lay.outline ? lay.outline.h : 10;
  const last = Math.max(0, f.rows.length - 1);

  switch (ev.key) {
    case 'down':
    case 'tab':
      f.sel = Math.min(last, f.sel + 1);
      break;
    case 'up':
    case 'shifttab':
      f.sel = Math.max(0, f.sel - 1);
      break;
    case 'pgdn':
      f.sel = Math.min(last, f.sel + h - 1);
      break;
    case 'pgup':
      f.sel = Math.max(0, f.sel - h + 1);
      break;
    case 'enter':
      findOpen(b, f.rows[f.sel]);
      break;
    case 'esc':
      if(f.text) {
        f.text = '';
        f.rows = [];
      } else f.focus = false;
      break;
    case 'ctrl-c':
    case 'ctrl-d':
      b.done = true;
      break;
    case 'backspace':
    default:
      if(ev.key == 'backspace') f.text = f.text.slice(0, -1);
      else if([...ev.key].length == 1 && ev.key != ' ') f.text += ev.key;
      else break;
      f.rows = b.search(f.text);
      f.sel = 0;
      f.top = 0;
  }

  if(b.find) keepOutlineSel(f, h);
}

/* findOpen: opens the match as a frame, the pane stays with its list. */
function findOpen(b, row) {
  if(!row) return;

  b.find.focus = false;
  gotoName(b, row.name);
}

/**
 * Lays the browser out on a `cols` x `rows` screen: returns `{ lines, crumbs, sites, bodyH }` where
 * `lines` are the screen rows (with escapes), `crumbs` the clickable breadcrumb ranges
 * `[{ x0, x1, level }]` and `sites` the clickable call sites `[{ y, x0, x1, index }]` (1-based screen
 * coordinates). Draws with color unless `color` is false.
 */
export function renderBrowser(b, cols, rows, color = true) {
  const fr = b.stack.at(-1);
  const paint = color
    ? (code, t) => (code == null ? t : SITE_STYLE[code] ? `${SITE_STYLE[code]}${t}\x1b[0m` : code == 'mark' ? `${MARK}${t}\x1b[0m` : `\x1b[38;5;${code}m${t}\x1b[0m`)
    : (code, t) => t;
  const full = cols;
  const pw = (b.outline || b.defs || b.tree || b.struct || b.find) && cols >= 70 ? clamp(cols >> 2, 24, 40) : 0;
  if(pw) cols -= pw + 1;

  const bodyH = Math.max(1, rows - 4);
  const gw = String(fr.to).length;
  const out = [];

  /* breadcrumb */
  const crumbs = [];
  let x = 1,
    crumb = '';
  for(const [level, f] of b.stack.entries()) {
    if(level) {
      crumb += paint(COLOR.gutter, ' › ');
      x += 3;
    }
    crumbs.push({ x0: x, x1: x + f.name.length - 1, level });
    crumb += paint(level == b.stack.length - 1 ? 255 : COLOR.kind.function, f.name);
    x += f.name.length;
  }
  out.push(crumb);

  const nopen = fr.sites.filter(s => s.open).length;
  out.push(
    `${paint(COLOR.kind[fr.kind] ?? COLOR.dim, '■ ' + fr.kind)} ${paint(255, fr.name)}  ${where({ file: fr.file, line: fr.from, column: 1 }, { paint })}${paint(COLOR.dim, `–${fr.to}  ${fr.sites.length} dependenc${fr.sites.length == 1 ? 'y' : 'ies'}, ${nopen} to open`)}${fr.defs > 1 ? paint(COLOR.warn, `  ${fr.defs} definitions`) : ''}${fr.inactive ? paint(COLOR.warn, '  inactive') : ''}${fr.cond ? paint(COLOR.dim, `  if ${fr.cond}`) : ''}`,
  );

  /* body */
  const win = fr.lines.slice(fr.top, fr.top + bodyH);
  const marks = [];
  const sites = [];
  for(const [i, s] of fr.sites.entries()) {
    const li = s.line - fr.from - fr.top;
    if(li < 0 || li >= win.length) continue;
    marks.push([li + 1, s.column, i == fr.sel ? 'sel' : s.open ? 'call' : 'dep']);
    const x0 = gw + 3 + expandedCol(win[li], s.column);
    sites.push({ y: 3 + li, x0, x1: x0 + s.callee.length - 1, index: i, open: s.open });
  }
  const rendered = highlightC(win.join('\n'), marks, paint, Math.max(10, cols - gw - 4));
  for(let i = 0; i < win.length; i++) if(inRanges(fr.off, fr.from + fr.top + i)) rendered[i] = paint(COLOR.dim, clipAnsi(win[i], Math.max(10, cols - gw - 4)));
  for(let i = 0; i < bodyH; i++)
    out.push(i < win.length ? `${paint(COLOR.dim, String(fr.from + fr.top + i).padStart(gw))} ${paint(COLOR.gutter, '│')} ${rendered[i] ?? ''}` : paint(COLOR.gutter, '~'));

  /* referenced by, status */
  const refs = b.ids.get(fr.name)?.references ?? [];
  const names = [...new Set(refs.filter(r => r.in).map(r => r.in))];
  const elsewhere = refs.filter(r => !r.in).length;
  out.push(
    paint(
      COLOR.dim,
      `referenced by: ${names.length ? names.slice(0, 6).join(', ') + (names.length > 6 ? ` (+${names.length - 6})` : '') : '-'}${elsewhere ? `  (+${elsewhere} outside functions)` : ''}`,
    ),
  );
  out.push(b.status ? paint(COLOR.warn, b.status) : paint(COLOR.dim, 'click/Enter open · Tab/←→ next dependency · g goto · c callers · o outline · d defines · t files · s layout · f find · w focus · right-click/Backspace/Esc back · wheel/↑↓ scroll · q quit'));

  const info = b.info();

  if(info) out[2 + bodyH] += paint(COLOR.dim, '  ' + info);

  if(b.list) {
    const l = b.list;
    const first = clamp(l.sel - (bodyH - 2), 0, Math.max(0, l.items.length - (bodyH - 1)));

    sites.length = 0;
    out[2] = paint(255, l.title);
    for(let i = 0; i < bodyH - 1; i++) {
      const item = l.items[first + i];
      out[3 + i] = item === undefined ? '' : first + i == l.sel ? paint('mark', `▶ ${item}`) : `  ${item}`;
    }
  }

  if(b.prompt) {
    const m = b.prompt.matches;

    for(let i = 0; i < Math.min(m.length, bodyH - 1); i++) out[3 + i] = i == b.prompt.pick ? paint('mark', `▶ ${m[i]}`) : `  ${m[i]}`;
    sites.length = 0;
  }

  if(b.prompt) out[out.length - 1] = paint(255, 'goto: ') + b.prompt.text + paint(COLOR.dim, '▏');

  let outline = null;

  if(pw) {
    const h = bodyH + 2;

    if(b.outline) syncOutline(b, fr);
    if(b.tree) syncTree(b, fr);
    if(b.struct) syncStruct(b, fr);
    const right = b.find ? findLines(b, fr, pw, h, paint) : b.struct ? structLines(b, fr, pw, h, paint) : b.tree ? treeLines(b, fr, pw, h, paint) : b.defs ? defsLines(b, pw, h, paint) : outlineLines(b, fr, pw, h, paint);

    for(let i = 0; i < h; i++) {
      const left = clipAnsi(out[i], cols);
      out[i] = left + ' '.repeat(Math.max(0, cols - plainLen(left))) + paint(COLOR.gutter, '│') + right[i];
    }

    outline = { x0: cols + 2, y0: 2, h: h - 1, w: pw, kind: b.find ? 'find' : b.struct ? 'layout' : b.tree ? 'files' : b.defs ? 'defines' : 'outline' };
  }

  for(const i of [out.length - 2, out.length - 1]) out[i] = clipAnsi(out[i], full);

  return { lines: out, crumbs, sites, bodyH, outline };
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** Scrolls frame `fr` so that its selected call site is on screen. */
function reveal(fr, bodyH) {
  const s = fr.sites[fr.sel];
  if(!s) return;
  const li = s.line - fr.from;
  if(li < fr.top || li >= fr.top + bodyH) fr.top = clamp(li - (bodyH >> 1), 0, Math.max(0, fr.lines.length - bodyH));
}

/** Descends into the function of call site `index` of the top frame; sets `b.status` if it cannot. */
function descend(b, index) {
  const fr = b.stack.at(-1);
  const site = fr.sites[index];
  if(!site) return;
  const next = site.open ? openFrame(b, site.callee) : null;
  if(site.open) fr.sel = index;
  if(next) {
    b.stack.push(next);
    b.status = '';
  } else b.status = `${site.callee}: nothing to open (no body in the scanned files)`;
}

/* gotoName: opens name on top of the stack, resolving it through ids, or sets the status. */
function gotoName(b, name) {
  const next = name ? openFrame(b, name) : null;

  if(next) {
    b.stack.push(next);
    b.status = '';
  } else b.status = `${name || '?'}: no function, type or macro of that name`;
}

/* promptEvent: the keys of the goto prompt, text goes to b.prompt.text, enter opens it. */
function promptEvent(b, ev) {
  if(ev.type != 'key') return;

  const p = b.prompt;

  if(ev.key == 'esc' || ev.key == 'ctrl-c') b.prompt = null;
  else if(ev.key == 'enter') {
    b.prompt = null;
    gotoName(b, (p.matches[p.pick] && p.pick >= 0 ? p.matches[p.pick] : p.text).trim());
  } else if(ev.key == 'tab' || ev.key == 'down') {
    if(p.matches.length) p.pick = (p.pick + 1) % p.matches.length;
  } else if(ev.key == 'shifttab' || ev.key == 'up') {
    if(p.matches.length) p.pick = (p.pick - 1 + p.matches.length) % p.matches.length;
  } else {
    if(ev.key == 'backspace') p.text = p.text.slice(0, -1);
    else if([...ev.key].length == 1 && ev.key != ' ') p.text += ev.key;
    else return;
    p.matches = b.complete(p.text);
    p.pick = -1;
  }
}

/* listEvent: the keys of the callers list, up and down select, enter opens, esc closes. */
function listEvent(b, ev) {
  if(ev.type != 'key') return;

  const l = b.list;

  if(ev.key == 'down' || ev.key == 'j') l.sel = Math.min(l.items.length - 1, l.sel + 1);
  else if(ev.key == 'up' || ev.key == 'k') l.sel = Math.max(0, l.sel - 1);
  else if(ev.key == 'enter') {
    b.list = null;
    gotoName(b, l.items[l.sel]);
  } else if(['esc', 'q', 'backspace', 'c', 'ctrl-c'].includes(ev.key)) b.list = null;
}

/* toggleDefine: defines the selected macro as 1, or undefines it if it is defined. */
function toggleDefine(b) {
  const x = b.defs.items[b.defs.sel];
  if(x) setDefine(b, x.name, b.defines?.has(x.name) ? undefined : '1');
}

/* defsFileIO: saves b.defines to a file or replaces them with the file's, and says which in the status. */
function defsFileIO(b, mode, file) {
  if(!file) return;

  try {
    if(mode == 'compiler') {
      const m = b.io.compiler(file);
      if(!m) throw new Error('no predefined macros');

      b.defines ??= new Map();
      for(const [n, v] of m) if(!b.defines.has(n)) b.defines.set(n, v);
      b.ccName = file;
      b.defVer++;
      b.inactiveCache.clear();
      for(const f of b.stack) {
        f.off = inactiveRanges(b, f.file);
        f.inactive = inRanges(f.off, f.declLine);
      }
      b.status = `added ${m.size} predefined macros of ${file}`;
      return;
    }

    if(mode == 'save') {
      const own = new Map([...(b.defines ?? [])].filter(([n, v]) => b.base.get(n) !== v));
      b.io.write(file, formatDefines(own));
      b.status = `saved ${own.size} defines to ${file}`;
    } else {
      const text = b.io.read(file);
      if(text === null) throw new Error('cannot read');

      b.defines = new Map([...b.base, ...parseDefines(text)]);
      b.defVer++;
      b.inactiveCache.clear();
      for(const f of b.stack) {
        f.off = inactiveRanges(b, f.file);
        f.inactive = inRanges(f.off, f.declLine);
      }
      b.status = `loaded ${b.defines.size - b.base.size} defines from ${file}`;
    }
    b.defsFile = file;
  } catch(e) {
    b.status = `${mode} ${file}: ${e.message}`;
  }
}

/* defsEvent: the keys while the defines pane has the focus. */
function defsEvent(b, ev, lay) {
  const d = b.defs;
  const h = lay.outline ? lay.outline.h : 10;
  const last = Math.max(0, d.items.length - 1);

  if(d.file) {
    const f = d.file;

    if(ev.key == 'esc' || ev.key == 'ctrl-c') d.file = null;
    else if(ev.key == 'enter') {
      d.file = null;
      defsFileIO(b, f.mode, f.text.trim());
    } else if(ev.key == 'backspace') f.text = f.text.slice(0, -1);
    else if([...ev.key].length == 1) f.text += ev.key;
    return;
  }

  if(d.search) {
    if(ev.key == 'enter') d.search = false;
    else if(ev.key == 'esc' || ev.key == 'ctrl-c') {
      d.search = false;
      d.query = '';
      defsRefresh(b);
    } else if(ev.key == 'backspace' || ([...ev.key].length == 1 && ev.key != ' ')) {
      d.query = ev.key == 'backspace' ? d.query.slice(0, -1) : d.query + ev.key;
      defsRefresh(b);
    } else if(ev.key == 'down') d.sel = Math.min(Math.max(0, d.items.length - 1), d.sel + 1);
    else if(ev.key == 'up') d.sel = Math.max(0, d.sel - 1);
    return;
  }

  if(d.edit) {
    if(ev.key == 'esc' || ev.key == 'ctrl-c') d.edit = null;
    else if(ev.key == 'enter') {
      const x = d.items[d.sel];
      if(x) setDefine(b, x.name, d.edit.text.trim() || '1');
      d.edit = null;
    } else if(ev.key == 'backspace') d.edit.text = d.edit.text.slice(0, -1);
    else if([...ev.key].length == 1) d.edit.text += ev.key;
    return;
  }

  switch (ev.key) {
    case 'down':
    case 'j':
      d.sel = Math.min(last, d.sel + 1);
      break;
    case 'up':
    case 'k':
      d.sel = Math.max(0, d.sel - 1);
      break;
    case 'pgdn':
      d.sel = Math.min(last, d.sel + h - 1);
      break;
    case 'pgup':
      d.sel = Math.max(0, d.sel - h + 1);
      break;
    case 'home':
      d.sel = 0;
      break;
    case 'end':
      d.sel = last;
      break;
    case ' ':
      toggleDefine(b);
      break;
    case 'enter':
    case 'e': {
      const x = d.items[d.sel];
      if(x) d.edit = { text: b.defines?.get(x.name) ?? '' };
      break;
    }
    case 'f':
      d.filter = d.filter == 'all' ? 'never' : 'all';
      defsRefresh(b);
      break;
    case '/':
      d.search = true;
      break;
    case 's':
    case 'l':
    case 'p':
      if(b.io) d.file = { mode: ev.key == 's' ? 'save' : ev.key == 'l' ? 'load' : 'compiler', text: ev.key == 'p' ? b.ccName : b.defsFile };
      else b.status = 'no file access in this browser';
      break;
    case 'esc':
      if(d.query) {
        d.query = '';
        defsRefresh(b);
        break;
      }
    // fall through
    case 'w':
    case 'tab':
      d.focus = false;
      break;
    case 'd':
      b.defs = null;
      break;
    case 'q':
    case 'ctrl-c':
    case 'ctrl-d':
      b.done = true;
      break;
  }
}

/* outlineEvent: the keys while the outline pane has the focus. */
function outlineEvent(b, ev, lay) {
  const o = b.outline;
  const h = lay.outline ? lay.outline.h : 10;
  const last = Math.max(0, o.items.length - 1);

  switch (ev.key) {
    case 'down':
    case 'j':
      o.sel = Math.min(last, o.sel + 1);
      break;
    case 'up':
    case 'k':
      o.sel = Math.max(0, o.sel - 1);
      break;
    case 'pgdn':
      o.sel = Math.min(last, o.sel + h - 1);
      break;
    case 'pgup':
      o.sel = Math.max(0, o.sel - h + 1);
      break;
    case 'home':
      o.sel = 0;
      break;
    case 'end':
      o.sel = last;
      break;
    case 'enter':
      o.focus = false;
      if(o.items[o.sel]) gotoName(b, o.items[o.sel].name);
      break;
    case 'esc':
    case 'w':
    case 'tab':
      o.focus = false;
      break;
    case 'o':
      b.outline = null;
      break;
    case 'q':
    case 'ctrl-c':
    case 'ctrl-d':
      b.done = true;
      break;
  }

  if(b.outline) keepOutlineSel(o, h);
}

/* treeEvent: the keys while the file tree has the focus. */
function treeEvent(b, ev, lay) {
  const t = b.tree;
  const h = lay.outline ? lay.outline.h : 10;
  const last = Math.max(0, t.rows.length - 1);
  const row = t.rows[t.sel];

  switch (ev.key) {
    case 'down':
    case 'j':
      t.sel = Math.min(last, t.sel + 1);
      break;
    case 'up':
    case 'k':
      t.sel = Math.max(0, t.sel - 1);
      break;
    case 'pgdn':
      t.sel = Math.min(last, t.sel + h - 1);
      break;
    case 'pgup':
      t.sel = Math.max(0, t.sel - h + 1);
      break;
    case 'home':
      t.sel = 0;
      break;
    case 'end':
      t.sel = last;
      break;
    case 'right':
      if(row?.dir) t.open.add(row.path);
      else treeOpen(b, row);
      break;
    case 'left':
    case 'h':
      if(row?.dir && row.open) t.open.delete(row.path);
      else if(row) {
        const parent = row.path.includes('/') ? row.path.slice(0, row.path.lastIndexOf('/')) : null;
        const i = t.rows.findIndex(r => r.path == parent);
        if(i >= 0) t.sel = i;
      }
      break;
    case 'enter':
    case ' ':
      treeOpen(b, row);
      break;
    case 'esc':
    case 'w':
    case 'tab':
      t.focus = false;
      break;
    case 't':
      b.tree = null;
      break;
    case 'q':
    case 'ctrl-c':
    case 'ctrl-d':
      b.done = true;
      break;
  }

  if(b.tree) keepOutlineSel(t, h);
}

/* treeOpen: a directory folds or unfolds, a file is parsed and its first declaration opens. */
function treeOpen(b, row) {
  if(!row) return;

  if(row.dir) {
    if(b.tree.open.has(row.path)) b.tree.open.delete(row.path);
    else b.tree.open.add(row.path);
    return;
  }

  const name = b.openFile(row.path);

  if(name) {
    b.tree.focus = false;
    gotoName(b, name);
  } else b.status = `${row.path}: no declarations found`;
}

/* structEvent: the keys while the layout pane has the focus. */
function structEvent(b, ev, lay) {
  const st = b.struct;
  const h = lay.outline ? lay.outline.h : 10;
  const last = Math.max(0, st.rows.length - 1);

  switch (ev.key) {
    case 'down':
    case 'j':
      st.sel = Math.min(last, st.sel + 1);
      break;
    case 'up':
    case 'k':
      st.sel = Math.max(0, st.sel - 1);
      break;
    case 'pgdn':
      st.sel = Math.min(last, st.sel + h - 1);
      break;
    case 'pgup':
      st.sel = Math.max(0, st.sel - h + 1);
      break;
    case 'home':
      st.sel = 0;
      break;
    case 'end':
      st.sel = last;
      break;
    case 'enter':
      structOpen(b, st.rows[st.sel]);
      break;
    case 'esc':
    case 'w':
    case 'tab':
      st.focus = false;
      break;
    case 's':
      b.struct = null;
      break;
    case 'q':
    case 'ctrl-c':
    case 'ctrl-d':
      b.done = true;
      break;
  }

  if(b.struct) keepOutlineSel(st, h);
}

/* structOpen: a member of a struct or typedef type opens that type's frame. */
function structOpen(b, row) {
  const name = row?.f ? structType(b, row.f.type) : null;

  if(name) {
    b.struct.focus = false;
    gotoName(b, name);
  } else b.status = row?.f ? `${row.f.type}: not a type of the scanned files` : '';
}

/**
 * Applies one input event (from `parseInput()`) to browser `b`, laid out as by `renderBrowser()` (`lay`).
 * Sets `b.done` when the user quits. Mouse: left click on a call site descends, on a breadcrumb jumps
 * back to that level, right click goes back, the wheel scrolls.
 */
export function browserEvent(b, ev, lay) {
  const fr = b.stack.at(-1);
  const maxTop = Math.max(0, fr.lines.length - lay.bodyH);
  const back = () => b.stack.length > 1 && b.stack.pop();
  b.status = '';

  if(b.prompt) return promptEvent(b, ev);
  if(b.list) return listEvent(b, ev);
  if(b.find?.focus && ev.type == 'key') return findEvent(b, ev, lay);
  if(b.struct?.focus && ev.type == 'key') return structEvent(b, ev, lay);
  if(b.tree?.focus && ev.type == 'key') return treeEvent(b, ev, lay);
  if(b.outline?.focus && ev.type == 'key') return outlineEvent(b, ev, lay);
  if(b.defs?.focus && ev.type == 'key') return defsEvent(b, ev, lay);

  if(ev.type == 'mouse') {
    if(!ev.press) return;

    if(lay.outline && b.find && ev.x >= lay.outline.x0) {
      const f = b.find;
      const row = ev.y - lay.outline.y0;
      const max = Math.max(0, f.rows.length - lay.outline.h);

      if(ev.button == 'wheeldown') f.top = clamp(f.top + 3, 0, max);
      else if(ev.button == 'wheelup') f.top = clamp(f.top - 3, 0, max);
      else if(ev.button == 'left' && row >= 0 && row < lay.outline.h && f.rows[f.top + row]) {
        f.sel = f.top + row;
        findOpen(b, f.rows[f.sel]);
      }
      return;
    }

    if(lay.outline && b.struct && ev.x >= lay.outline.x0) {
      const st = b.struct;
      const row = ev.y - lay.outline.y0;
      const max = Math.max(0, st.rows.length - lay.outline.h);

      if(ev.button == 'wheeldown') st.top = clamp(st.top + 3, 0, max);
      else if(ev.button == 'wheelup') st.top = clamp(st.top - 3, 0, max);
      else if(ev.button == 'left' && row >= 0 && row < lay.outline.h && st.rows[st.top + row]) {
        st.sel = st.top + row;
        structOpen(b, st.rows[st.sel]);
      }
      return;
    }

    if(lay.outline && b.tree && ev.x >= lay.outline.x0) {
      const t = b.tree;
      const row = ev.y - lay.outline.y0;
      const max = Math.max(0, t.rows.length - lay.outline.h);

      if(ev.button == 'wheeldown') t.top = clamp(t.top + 3, 0, max);
      else if(ev.button == 'wheelup') t.top = clamp(t.top - 3, 0, max);
      else if(ev.button == 'left' && row >= 0 && row < lay.outline.h && t.rows[t.top + row]) {
        t.sel = t.top + row;
        treeOpen(b, t.rows[t.sel]);
      }
      return;
    }

    if(lay.outline && b.defs && ev.x >= lay.outline.x0) {
      const d = b.defs;
      const row = ev.y - lay.outline.y0;
      const max = Math.max(0, d.items.length - lay.outline.h);

      if(ev.button == 'wheeldown') d.top = clamp(d.top + 3, 0, max);
      else if(ev.button == 'wheelup') d.top = clamp(d.top - 3, 0, max);
      else if(ev.button == 'left' && row >= 0 && row < lay.outline.h && d.items[d.top + row]) {
        d.sel = d.top + row;
        toggleDefine(b);
      }
      return;
    }

    if(lay.outline && ev.x >= lay.outline.x0) {
      const o = b.outline;
      const row = ev.y - lay.outline.y0;

      if(ev.button == 'wheeldown') o.top = clamp(o.top + 3, 0, Math.max(0, o.items.length - lay.outline.h));
      else if(ev.button == 'wheelup') o.top = clamp(o.top - 3, 0, Math.max(0, o.items.length - lay.outline.h));
      else if(ev.button == 'left' && row >= 0 && row < lay.outline.h && o.items[o.top + row]) {
        o.sel = o.top + row;
        gotoName(b, o.items[o.sel].name);
      }
      return;
    }

    if(ev.button == 'wheeldown') fr.top = clamp(fr.top + 3, 0, maxTop);
    else if(ev.button == 'wheelup') fr.top = clamp(fr.top - 3, 0, maxTop);
    else if(ev.button == 'right') back();
    else if(ev.button == 'left') {
      const c = ev.y == 1 && lay.crumbs.find(c => ev.x >= c.x0 && ev.x <= c.x1);
      const s = lay.sites.find(s => s.y == ev.y && ev.x >= s.x0 && ev.x <= s.x1);
      if(c) b.stack.length = c.level + 1;
      else if(s) descend(b, s.index);
    }
    return;
  }

  switch (ev.key) {
    case 'q':
    case 'ctrl-c':
    case 'ctrl-d':
      b.done = true;
      break;
    case 'esc':
    case 'backspace':
    case 'h':
    case 'u':
      back();
      break;
    case 'enter':
    case ' ':
    case 'l':
      descend(b, fr.sel);
      break;
    case 'f':
      b.outline = b.defs = b.tree = b.struct = null;
      b.find = b.find ? null : { focus: true, text: '', rows: [], sel: 0, top: 0 };
      break;
    case 's':
      b.outline = b.defs = b.tree = b.find = null;
      b.struct = b.struct ? null : { focus: false, name: undefined, type: null, rows: [], sel: 0, top: 0 };
      break;
    case 't':
      b.outline = b.defs = b.struct = b.find = null;
      b.tree = b.tree ? null : { focus: false, files: b.files(), open: new Set(), rows: [], counts: null, sel: 0, top: 0, file: undefined };
      break;
    case 'o':
      b.defs = b.tree = b.struct = b.find = null;
      b.outline = b.outline ? null : { focus: false, items: [], sel: 0, top: 0, file: null, n: -1, ver: -1 };
      break;
    case 'd':
      b.outline = b.tree = b.struct = b.find = null;
      b.defs = b.defs ? null : { focus: false, filter: 'never', query: '', search: false, items: defsItems(b, 'never'), sel: 0, top: 0, edit: null };
      break;
    case 'w':
      if(b.find) b.find.focus = true;
      else if(b.struct) b.struct.focus = true;
      else if(b.tree) b.tree.focus = true;
      else if(b.outline) b.outline.focus = true;
      else if(b.defs) b.defs.focus = true;
      else b.status = 'no side pane, o opens the outline, d the defines, t the files';
      break;
    case 'g':
    case '/':
      b.prompt = { text: '', matches: [], pick: -1 };
      break;
    case 'c': {
      const items = b.callersOf(fr.name);

      if(items.length) b.list = { title: `callers of ${fr.name}`, items, sel: 0 };
      else b.status = `${fr.name}: no callers in the scanned files`;
      break;
    }
    case 'tab':
    case 'right':
    case 'n':
    case 'left':
    case 'shifttab':
    case 'p':
      if(fr.sites.some(s => s.open)) {
        const dir = ['left', 'shifttab', 'p'].includes(ev.key) ? -1 : 1;
        let i = fr.sel;
        do i = (i + dir + fr.sites.length) % fr.sites.length;
        while(!fr.sites[i].open);
        fr.sel = i;
        reveal(fr, lay.bodyH);
      }
      break;
    case 'down':
      fr.top = clamp(fr.top + 1, 0, maxTop);
      break;
    case 'up':
      fr.top = clamp(fr.top - 1, 0, maxTop);
      break;
    case 'pgdn':
      fr.top = clamp(fr.top + lay.bodyH - 1, 0, maxTop);
      break;
    case 'pgup':
      fr.top = clamp(fr.top - lay.bodyH + 1, 0, maxTop);
      break;
    case 'home':
      fr.top = 0;
      break;
    case 'end':
      fr.top = maxTop;
      break;
  }
}

const KEYS = {
  '\x1b[A': 'up',
  '\x1b[B': 'down',
  '\x1b[C': 'right',
  '\x1b[D': 'left',
  '\x1bOA': 'up',
  '\x1bOB': 'down',
  '\x1bOC': 'right',
  '\x1bOD': 'left',
  '\x1b[5~': 'pgup',
  '\x1b[6~': 'pgdn',
  '\x1b[H': 'home',
  '\x1b[F': 'end',
  '\x1b[1~': 'home',
  '\x1b[4~': 'end',
  '\x1b[Z': 'shifttab',
  '\x1b[3~': 'delete',
};
const charKey = c => (c == '\x1b' ? 'esc' : c == '\r' || c == '\n' ? 'enter' : c == '\x7f' || c == '\b' ? 'backspace' : c == '\t' ? 'tab' : c == '\x03' ? 'ctrl-c' : c == '\x04' ? 'ctrl-d' : c);
const BUTTONS = { 0: 'left', 1: 'middle', 2: 'right', 64: 'wheelup', 65: 'wheeldown' };

/**
 * Splits terminal input into events: keys `{ type: 'key', key }` (up, down, left, right, pgup, pgdn,
 * home, end, tab, shifttab, enter, backspace, esc, ctrl-c, ctrl-d, or the character) and SGR mouse
 * reports `{ type: 'mouse', button, x, y, press }`.
 *
 * ```js
 * parseInput('\x1b[<0;12;5M');  // [{ type: 'mouse', button: 'left', x: 12, y: 5, press: true }]
 * ```
 */
export function parseInput(s) {
  const events = [];

  for(let i = 0; i < s.length;) {
    const mouse = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(s.slice(i));
    if(mouse) {
      events.push({ type: 'mouse', button: BUTTONS[+mouse[1] & ~28] ?? 'other', x: +mouse[2], y: +mouse[3], press: mouse[4] == 'M' });
      i += mouse[0].length;
      continue;
    }

    const seq = /^\x1b(?:\[[0-9;]*[~A-Za-z]|O[A-D])/.exec(s.slice(i));
    if(seq) {
      events.push({ type: 'key', key: KEYS[seq[0]] ?? 'other' });
      i += seq[0].length;
      continue;
    }

    const c = s[i++];
    events.push({ type: 'key', key: charKey(c) });
  }

  return events;
}

/**
 * browse: full-screen call-graph browser (alternate screen, mouse); blocks until quit.
 *
 * ```js
 * browse(ids, 'main');   // click a highlighted call to descend into it
 * ```
 *
 *   Map     ids   the identifier table
 *   string  name  function to start in
 *
 *   returns  true if the browser ran, false if `name` has no body in the scanned files
 */
export function browse(ids, name, extra = {}) {
  const b = makeBrowser(ids, name, extra.read ?? readLines, extra);
  const raw = extra.raw ?? false;
  if(!b) return false;

  const buf = new Uint8Array(256);
  const out = s => {
    std.out.puts(s);
    std.out.flush();
  };

  /* alternate screen, hidden cursor, SGR mouse reports */
  out('\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h');
  /* ^C arrives as a key, so the finally below runs and restores the tty */
  if(raw) ttySetRaw(0, false, true);
  try {
    while(!b.done) {
      let size = null;
      try {
        size = ttyGetWinSize(1);
      } catch(e) {}
      const [cols, rows] = size ?? [80, 24];
      const lay = renderBrowser(b, cols, rows);
      b.layout = lay;
      out('\x1b[H' + lay.lines.map(l => l + '\x1b[K').join('\r\n') + '\x1b[J');

      const n = read(0, buf.buffer, 0, buf.length);
      if(n <= 0) break;
      for(const ev of parseInput(String.fromCharCode(...buf.slice(0, n)))) browserEvent(b, ev, lay);
    }
  } finally {
    if(raw) ttySetRaw(0, true);
    extra.result = b.defines;
    out('\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l');
  }

  return true;
}

/* ---- clicks on show() output in the REPL ---- */

/**
 * Splits mouse reports, cursor-position replies and (when wanted) keys out of the byte stream the
 * REPL reads. Returns a function taking one byte and returning the bytes to pass on (none while a
 * sequence may still be completing).
 *
 *   onMouse({ button, x, y, press })   for `ESC [ < b ; x ; y M|m`
 *   onCursor(row, col)                 for `ESC [ row ; col R`
 *   onKey(key) -> boolean              every key (names as in `parseInput()`); true consumes it
 *   grabbing() -> boolean              while true no byte reaches the REPL
 */
export function makeInputFilter(onMouse, onCursor, onKey = () => false, grabbing = () => false) {
  let held = '';

  return byte => {
    const c = String.fromCharCode(byte);

    if(!held) {
      if(c == '\x1b') {
        held = c;
        return [];
      }
      return (byte < 128 && onKey(charKey(c))) || grabbing() ? [] : [byte];
    }

    /* ESC followed by something that starts no sequence */
    if(held == '\x1b' && c != '[' && c != 'O') {
      held = '';
      if(!grabbing()) return [0x1b, byte];
      onKey('esc');
      onKey(charKey(c));
      return [];
    }

    held += c;

    let m;
    if((m = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(held))) {
      held = '';
      onMouse({ button: BUTTONS[+m[1] & ~28] ?? 'other', x: +m[2], y: +m[3], press: m[4] == 'M' });
      return [];
    }
    if((m = /^\x1b\[(\d+);(\d+)R$/.exec(held))) {
      held = '';
      onCursor(+m[1], +m[2]);
      return [];
    }
    if(held == '\x1bO' || /^\x1b\[<?[\d;]*$/.test(held)) return [];

    if(/^\x1b(?:\[[\d;]*[A-Za-z~]|O[A-D])$/.test(held) && onKey(KEYS[held] ?? 'other')) {
      held = '';
      return [];
    }

    const bytes = grabbing() ? [] : [...held].map(ch => ch.charCodeAt(0));
    held = '';
    return bytes;
  };
}

/* ---- scrollback over earlier show() output ---- */

/** `s` cut to `w` visible characters, escapes kept and closed with a reset. */
export function clipAnsi(s, w) {
  let out = '',
    seen = 0,
    cut = false;

  for(const [t] of String(s).matchAll(/\x1b\[[0-9;]*m|[^]/gu)) {
    if(t[0] == '\x1b') out += t;
    else if(seen < w) {
      out += t;
      seen++;
    } else {
      cut = true;
      break;
    }
  }

  return out.includes('\x1b') ? out + '\x1b[0m' : out;
}

/** A scrollable list of every row of the show() outputs in `history` (`[{ value, rows }]`), oldest first, starting at the bottom. */
export function makePager(history) {
  const lines = [];
  for(const [i, entry] of history.entries()) {
    lines.push({ text: `── show() #${i + 1} ${'─'.repeat(24)}`, entry });
    for(const row of entry.rows) lines.push({ row, entry });
  }
  return { lines, top: Infinity, bodyH: 1, message: '' };
}

/** Draws pager `p` on `cols` x `rows`: `{ lines, bodyH }`; the last line is the status bar. */
export function renderPager(p, cols, rows, color = true) {
  const bodyH = Math.max(1, rows - 1);
  p.bodyH = bodyH;
  p.top = clamp(p.top, 0, Math.max(0, p.lines.length - bodyH));

  const paint = color ? (code, t) => `\x1b[38;5;${code}m${t}\x1b[0m` : (code, t) => t;
  const body = p.lines.slice(p.top, p.top + bodyH).map(l => clipAnsi(l.row ?? paint(COLOR.rule, l.text), cols));

  const text = p.message || ` scrollback ${p.top + 1}-${Math.min(p.lines.length, p.top + bodyH)} of ${p.lines.length}  ·  wheel/PgUp/PgDn/↑↓ scroll  ·  click: pointer + location  ·  q back`;
  const bar = text.slice(0, cols).padEnd(cols);

  return { lines: [...body, color ? `\x1b[0;48;5;236;38;5;252m${bar}\x1b[0m` : bar], bodyH };
}

/**
 * Applies a mouse or key event to pager `p`: scrolls it, returns 'exit' (q, Enter, or scrolling past
 * the end), `{ pane: true }` for a click on the info pane (`p.pane = { name, info, width }`) or
 * `{ hit: { line, x, button } }` for a left or right click on a row.
 */
export function pagerEvent(p, ev) {
  const max = Math.max(0, p.lines.length - p.bodyH);
  p.top = clamp(p.top, 0, max);
  if(ev.type != 'mouse' || ev.press) p.message = '';

  const scroll = by => {
    if(by > 0 && p.top >= max) return 'exit';
    p.top = clamp(p.top + by, 0, max);
  };

  if(ev.type == 'mouse') {
    if(!ev.press) return;
    if(ev.button == 'wheelup') return scroll(-3);
    if(ev.button == 'wheeldown') return scroll(3);
    if(ev.button == 'left' && p.pane && ev.x <= p.pane.width && ev.y > p.bodyH - PANE_H && ev.y <= p.bodyH) return { pane: true };
    if((ev.button == 'left' || ev.button == 'right') && ev.y <= p.bodyH && p.lines[p.top + ev.y - 1]) return { hit: { line: p.lines[p.top + ev.y - 1], x: ev.x, button: ev.button } };
    return;
  }

  switch (ev.key) {
    case 'q':
    case 'enter':
    case 'esc':
    case 'ctrl-c':
    case 'ctrl-d':
      return 'exit';
    case 'up':
      return scroll(-1);
    case 'down':
      return scroll(1);
    case 'pgup':
      return scroll(-(p.bodyH - 1));
    case 'pgdn':
      return scroll(p.bodyH - 1);
    case 'home':
      p.top = 0;
      break;
    case 'end':
      p.top = max;
      break;
  }
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Base64 of the UTF-8 bytes of `s`. */
export function base64(s) {
  const bytes = [...unescape(encodeURIComponent(s))].map(c => c.charCodeAt(0));
  let out = '';
  for(let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (i + 1 < bytes.length ? B64[(n >> 6) & 63] : '=') + (i + 2 < bytes.length ? B64[n & 63] : '=');
  }
  return out;
}

const findExe = name => (process.env.PATH ?? '').split(':').some(d => d && fs.existsSync(`${d}/${name}`));
const absolute = file => (file.startsWith('/') ? file : path.resolve(file));

/** Writes `text` to the stdin of shell command `cmd`; returns true if it exited with 0. */
function pipeTo(cmd, text) {
  const f = std.popen(cmd, 'w');
  if(!f) return false;
  f.puts(text);
  return f.close() == 0;
}

/**
 * Copies `text` to the clipboard with shell command `cmd` (an `xclip` command is also run for the
 * `clipboard` selection); falls back to the OSC 52 escape. Returns how it was copied.
 */
function copyText(cmd, text) {
  if(cmd && pipeTo(cmd, text)) {
    if(/xclip/.test(cmd) && !/-selection|-sel\b/.test(cmd)) pipeTo(`${cmd} -selection clipboard`, text);
    return cmd.replace(/^\w+=\S+\s+/, '').split(/\s+/)[0];
  }

  std.out.puts(`\x1b]52;c;${base64(text)}\x07`);
  std.out.flush();
  return 'OSC 52';
}

/** The default editor command template: sublime if it is on PATH (`subl file:line:col` jumps to the location). */
const defaultEditor = () => process.env.EXTRACT_C_EDITOR ?? (findExe('subl') ? 'subl {loc}' : findExe('sublime_text') ? 'sublime_text {loc}' : null);

/** Starts the editor template `tpl` ({loc} {file} {line} {column}) on `src` without waiting; returns an error text or null. */
function openInEditor(tpl, src) {
  if(!tpl) return 'no editor found; set one with \\editor CMD {loc}';

  const file = absolute(src.file);
  const args = tpl
    .split(/\s+/)
    .filter(Boolean)
    .map(a =>
      a
        .replace(/\{loc\}/g, `${file}:${src.line}:${src.column}`)
        .replace(/\{file\}/g, file)
        .replace(/\{line\}/g, src.line)
        .replace(/\{column\}/g, src.column),
    );

  try {
    return os.exec(args, { block: false, usePath: true }) > 0 ? null : `${args[0]}: failed to start`;
  } catch(e) {
    return `${args[0]}: ${e.message}`;
  }
}

/**
 * Mouse support for the REPL on the output of show(): a click works out what is under the cursor
 * (pointer, source location), shows it in a status row at the bottom of the screen, inserts the
 * code reaching it into the prompt and copies the location to the clipboard; a right click opens
 * it in the editor.
 *
 * Returns `{ on, off, suspend, resume, state }`; `roots()` gives { records, dead, ids }.
 */
function installMouse(repl, roots) {
  const state = { on: false, pending: null, timer: null, inserted: '', editor: defaultEditor(), clip: process.env.EXTRACT_C_CLIP ?? 'DISPLAY=:0 xclip -in' };
  const out = s => {
    std.out.puts(s);
    std.out.flush();
  };
  const size = () => {
    try {
      return ttyGetWinSize(1);
    } catch(e) {
      return null;
    }
  };

  const status = text => {
    const sz = size();
    state.statusText = text;
    if(!sz || !state.on) return;
    const line = text.slice(0, sz[0] - 1).padEnd(sz[0] - 1);
    out(`\x1b7\x1b[${sz[1]};1H\x1b[0;48;5;236;38;5;252m${line}\x1b[0m\x1b8`);
  };

  /* the bottom row is kept out of the scroll region, for the status bar */
  const reserve = scroll => {
    const sz = size();
    if(sz) out(`${scroll ? '\n\x1b[A' : ''}\x1b7\x1b[1;${sz[1] - 1}r\x1b8`);
  };
  const release = () => {
    const sz = size();
    if(sz) out(`\x1b[r\x1b7\x1b[${sz[1]};1H\x1b[2K\x1b8`);
  };

  /* the info pane at the lower left of the screen: the content scrolls up, the rows leave the scroll region */
  const paneOpen = (name, cursorRow, cursorCol) => {
    const sz = size();
    if(!sz) return;
    const [cols, R] = sz;
    const width = Math.max(30, Math.min(cols - 2, 60));
    let row = cursorRow;

    if(!state.pane) {
      const scroll = Math.max(0, PANE_H - (R - 1 - cursorRow));
      out(`\x1b[${R - 1};1H${'\n'.repeat(scroll)}`);
      setScrollRegion(std.out, 1, R - 1 - PANE_H);
      row -= scroll;
    }
    state.pane = { name, info: recordInfo(roots().ids, name), x1: width, y0: R - PANE_H, y1: R - 1 };
    paneDraw();
    out(`\x1b[${row};${cursorCol}H`);
  };
  const paneDraw = () => {
    const pane = state.pane;
    if(pane) drawPane(pane.info, pane.y0, 1, pane.x1);
  };
  const paneClose = () => {
    if(!state.pane) return;
    const sz = size();
    if(sz) {
      const sc = new Screen(std.out).write('\x1b7');
      for(let y = state.pane.y0; y <= state.pane.y1; y++) sc.moveTo(y, 1).clearLine(2);
      sc.flush();
      setScrollRegion(std.out, 1, sz[1] - 1);
      out('\x1b8');
    }
    state.pane = null;
  };

  /* runs show() on a record as if typed at the prompt, keeping what was already typed */
  const runShow = name => {
    const saved = repl.cmd;
    const ids = roots().ids;
    const rec = ids.get(name);
    if(!showable(rec)) return status(`${name}: nothing to show`);

    /* typed as ids.get(...) unless the session replaced `ids`, then through `shown` */
    if(globalThis.ids !== ids) globalThis.shown = rec;
    repl.cmd = globalThis.ids === ids ? `show(globalThis.ids.get(${JSON.stringify(name)}))` : 'show(globalThis.shown)';
    repl.cursorPos = repl.cmd.length;
    repl.update();
    repl.handleKey('\r');
    state.inserted = '';
    if(saved) {
      repl.cmd = saved;
      repl.cursorPos = saved.length;
      repl.update();
    }
  };

  /* what a click on `hit` ({ row, x }) of the show() output `shown` does; returns the status text */
  const perform = (ev, shown, hit, inPager) => {
    const loc = hit && locate(hit.row, hit.x);
    if(!loc) return 'nothing to point at here';

    globalThis.shown = shown.value;
    const code = codeFor(shown.value, loc, roots());
    const ptr = pointerString(loc.atoms) || '(record)';
    const where = loc.src?.file ? `${loc.src.file}:${loc.src.line}:${loc.src.column}` : null;
    let note = '';

    if(ev.button == 'right') {
      note = where ? (openInEditor(state.editor, loc.src) ?? `opened in ${state.editor.split(/\s+/)[0]}`) : 'no source location';
    } else {
      if(where) note = `copied via ${copyText(state.clip, `${absolute(loc.src.file)}:${loc.src.line}:${loc.src.column}`)}`;

      /* a second click replaces the expression the first one inserted */
      if(state.inserted && repl.cmd.endsWith(state.inserted) && repl.cursorPos == repl.cmd.length) {
        repl.cmd = repl.cmd.slice(0, repl.cmd.length - state.inserted.length);
        repl.cursorPos = repl.cmd.length;
      }
      repl.insert(code);
      state.inserted = code;
      if(!inPager) repl.update();
    }

    return ` ${ptr}   ${where ?? ''}   ${code}${note ? '   [' + note + ']' : ''}`;
  };

  /* a click at the prompt: the output sits right above it, found from the cursor row */
  const finish = (ev, cursorRow, cursorCol) => {
    const shown = show.last;
    const sz = size();
    const cols = sz?.[0] ?? shown.cols;
    if(cols != shown.cols) return status('terminal was resized: run show() again');

    const promptLen = visibleLength(repl.prompt ?? '');
    const promptRow = cursorRow - Math.floor((promptLen + repl.cursorPos) / cols);
    const hit = rowAt(shown.rows, cols, promptRow, ev.x, ev.y);
    const name = ev.button == 'left' && hit && identAt(hit.row, hit.x, shown);
    if(name) paneOpen(name, cursorRow, cursorCol);
    status(perform(ev, shown, hit, false));
  };

  /* the scrollback over every earlier show() output, on the alternate screen */
  const pagerDraw = () => {
    const [cols, rows] = size() ?? [80, 24];
    out(
      '\x1b[H' +
        renderPager(state.pager, cols, rows)
          .lines.map(l => l + '\x1b[K')
          .join('\r\n') +
        '\x1b[J',
    );
    const pane = state.pager.pane;
    if(pane && rows - 1 > PANE_H) drawPane(pane.info, rows - PANE_H, 1, pane.width);
  };
  const pagerOpen = () => {
    paneClose();
    state.pager = makePager(show.history);
    out('\x1b[?1049h\x1b[?25l\x1b[r');
    pagerDraw();
  };
  const pagerClose = () => {
    state.pager = null;
    out('\x1b[?25h\x1b[?1049l');
    reserve(false);
    repl.update();
  };
  const pagerInput = ev => {
    const p = state.pager;
    const r = pagerEvent(p, ev);

    if(r == 'exit') return pagerClose();
    if(r?.pane) {
      const name = p.pane.name;
      if(!p.pane.info.kind) p.message = `${name}: nothing to show, it is not declared in the scanned files`;
      else {
        pagerClose();
        return runShow(name);
      }
    }
    if(r?.hit) {
      const hit = r.hit.line.row && { row: r.hit.line.row, x: r.hit.x };
      p.message = perform(r.hit, r.hit.line.entry, hit, true);
      const name = r.hit.button == 'left' && hit && identAt(hit.row, hit.x, r.hit.line.entry);
      if(name) p.pane = { name, info: recordInfo(roots().ids, name), width: Math.min(size()?.[0] ?? 80, 60) };
    }
    pagerDraw();
  };
  const canPage = () => state.on && show.history.length > 0;

  const filterInput = makeInputFilter(
    ev => {
      if(state.pager) return pagerInput({ type: 'mouse', ...ev });
      if(ev.press && ev.button == 'wheelup' && canPage()) return pagerOpen();
      if(!ev.press || (ev.button != 'left' && ev.button != 'right')) return;

      const pane = state.pane;
      if(pane && ev.button == 'left' && ev.y >= pane.y0 && ev.y <= pane.y1 && ev.x <= pane.x1) {
        if(!pane.info.kind) return status(`${pane.name}: nothing to show, it is not declared in the scanned files`);
        paneClose();
        return runShow(pane.name);
      }
      if(!show.last) return status('no show() output to click');

      state.pending = ev;
      os.clearTimeout(state.timer);
      state.timer = os.setTimeout(() => {
        if(state.pending) {
          state.pending = null;
          status('the terminal did not report the cursor position');
        }
      }, 500);
      out('\x1b[6n');
    },
    (row, col) => {
      const ev = state.pending;
      state.pending = null;
      if(ev) finish(ev, row, col);
    },
    key => {
      if(state.pager) {
        pagerInput({ type: 'key', key });
        return true;
      }
      if(key == 'pgup' && canPage()) {
        pagerOpen();
        return true;
      }
      return false;
    },
    () => !!state.pager,
  );

  const handleByte = repl.handleByte.bind(repl);
  repl.handleByte = byte => {
    for(const b of filterInput(byte)) handleByte(b);
  };

  /* the prompt redraw clears everything below it: put the pane and the status bar back */
  const update = repl.update.bind(repl);
  repl.update = (...args) => {
    const r = update(...args);
    if(state.on && (state.pane || state.statusText)) {
      out('\x1b7');
      paneDraw();
      if(state.statusText) status(state.statusText);
      out('\x1b8');
    }
    return r;
  };

  /* a command being evaluated scrolls the earlier output away */
  const evalStart = repl.evalAndPrintStart.bind(repl);
  repl.evalAndPrintStart = (...args) => {
    paneClose();
    show.last = null;
    state.inserted = '';
    return evalStart(...args);
  };

  const modes = on => out(on ? '\x1b[?1000h\x1b[?1006h' : '\x1b[?1006l\x1b[?1000l');

  return {
    state,
    on() {
      if(state.on) return;
      state.on = true;
      modes(true);
      reserve(true);
    },
    off() {
      if(!state.on) return;
      paneClose();
      modes(false);
      release();
      state.on = false;
    },
    suspend() {
      if(!state.on) return;
      paneClose();
      modes(false);
      out('\x1b[r');
    },
    resume() {
      if(!state.on) return;
      modes(true);
      reserve(false);
    },
  };
}

/* ---- the info pane for a clicked identifier ---- */

/** The identifier token covering 1-based `col` of the single line of C `text`, or null. */
export function identAtColumn(text, col) {
  try {
    const lexer = new CLexer(text, undefined, '<ident>');
    let t;
    while((t = lexer.nextToken())) {
      if(t.loc.line != 1 || t.loc.column > col) break;
      if(t.type == 'identifier' && col < t.loc.column + t.lexeme.length) return t.lexeme;
    }
  } catch(e) {}
  return null;
}

/** The name a click on `row` at screen column `x` refers to: the identifier under it in source text, or a record's name cell; null if none. `shown` is the `show.last` entry. */
export function identAt(row, x, shown) {
  const loc = locate(row, x);
  if(!loc) return null;
  if(row.code) return identAtColumn(row.code.text, loc.src.column);

  const rec = Array.isArray(shown.value) ? shown.value[row.item] : shown.value;
  return pointerString(loc.atoms) == '.name' && typeof rec?.name == 'string' ? rec.name : null;
}

/** What the pane shows about `name`: kind, where it is declared (and its body lines), counts. */
export function recordInfo(ids, name, read = readLines) {
  const e = ids.get(name),
    d = e?.declaration;
  const info = {
    name,
    kind: d?.kind ?? null,
    static: !!d?.static,
    file: d?.file,
    line: d?.line,
    column: d?.column,
    range: null,
    references: e?.references.length ?? 0,
    prototypes: e?.prototype.length ?? 0,
    dependencies: dependencies(ids, name).length,
  };

  if(d && OPENABLE.has(d.kind) && d.file) {
    const fi = fileInfo(read, d.file);
    if(fi) info.range = bodyRange(fi, name, d);
  }

  return info;
}

const PANE_H = 6;

/** The four content lines of the pane for `info` (kind, location, counts, hint), as `[text, color]`. */
export function paneContent(info) {
  const path = info.file ? `${info.file}:${info.line}:${info.column}${info.range ? ` · lines ${info.range.from}–${info.range.to}` : ''}` : 'not declared in the scanned files';
  const kind = info.kind ? `${info.kind}${info.static ? ' · static' : ''}${info.prototypes ? ` · ${info.prototypes} prototype${info.prototypes == 1 ? '' : 's'}` : ''}` : 'external or unknown';

  return [
    [kind, COLOR.kind[info.kind] ?? COLOR.dim],
    [path, COLOR.path],
    [`referenced ${info.references}×  ·  ${info.dependencies} dependenc${info.dependencies == 1 ? 'y' : 'ies'}`, COLOR.pos],
    [info.kind ? `click: show(ids.get(${JSON.stringify(info.name)}))` : 'nothing to show', COLOR.dim],
  ];
}

/**
 * Draws the info pane for `info` as a `width` x `PANE_H` box with its top-left cell at (row, col),
 * through terminal.js's Screen; a path that does not fit loses its start (`…tail`).
 */
export function drawPane(info, row, col, width, f = std.out) {
  const inner = width - 2;
  const fit = t => (t.length > inner ? '…' + t.slice(t.length - inner + 1) : t.padEnd(inner));
  const sc = new Screen(f);

  sc.sgr(0, 38, 5, COLOR.rule).box(row, col, width, PANE_H, { title: info.name });
  for(const [i, [text, code]] of paneContent(info).entries())
    sc.moveTo(row + 1 + i, col + 1)
      .sgr(0, 38, 5, code)
      .write(fit(' ' + text));
  sc.resetAttrs().flush();
}

/** The text of the REPL's `\help` directive: each global with what it holds right now, then examples. */
function helpText(vars, color) {
  const paint = color ? (code, t) => (code == null ? t : `\x1b[38;5;${code}m${t}\x1b[0m`) : (code, t) => t;
  const count = (v, noun) => (v == null ? 'not set' : `${v.length ?? v.size} ${noun}`);
  const rows = {
    data: [
      ['files', count(vars.files, 'files'), 'the input files, as given (directories expanded)'],
      [
        'ids',
        count(vars.ids, 'identifiers'),
        'Map name -> { name, declaration, prototype[], references[] }; every position has file, line, column, offset, end, endLine, endColumn and, in a function, `in`',
      ],
      ['records', count(vars.records, 'records'), 'the JSON IR that gets written; reassign it to change the output'],
      ['chunks', count(vars.chunks, 'chunks'), 'the text output (-l lines, function sources); reassign to change it'],
      ['dead', vars.dead ? count(vars.dead, 'identifiers') : 'null (needs -d)', 'identifiers no walk from the entry points reaches'],
      ['repl', 'the REPL', '`repl._` is the last result'],
    ],
    'call graph': [
      ['dependencies(name)', '', "everything name's body (function, struct, typedef, enum, macro, initializer) uses: [{ name, file, line, column }]; the inverse of references"],
      ['callees(name)', '', 'the dependencies that are defined functions: [{ callee, file, line, column }]'],
      ['callers(name)', '', 'functions whose body refers to name: [{ caller, file, line, column }]'],
      ['reachable(name, up?)', '', 'Set of names reachable through calls (up: through callers)'],
      ['callTree(name, { depth, up })', '', 'indented tree text; ↻ marks recursion; print it with console.log'],
      ['browse(name)', '', 'full-screen browser of a function, struct or macro: click a highlighted dependency to open it, right-click back'],
    ],
    functions: [
      ['show(value, opts)', '', 'print records colored, with their source; value is a record, an `ids` entry or an array of them; opts: color, width, lines, refs, items'],
      ['format(value, opts)', '', 'the same as a string'],
      ['findFunctions(src, file)', '', '[{ name, line, column, start, end }] of the function definitions'],
      ['findTypes(src, file)', '', 'struct/union/class/enum/typedef records with field offsets and sizes (LP64)'],
      ['findDefines(src, file)', '', '#define records: kind "define" or "macro", params, value'],
      ['findIdentifiers(src, file, ids?, pre?)', '', 'adds every identifier of src to ids (a new Map by default); pre is the preprocessed text'],
    ],
  };
  const examples = [
    `show(ids.get('main'))`,
    `records = records.filter(r => r.references === 0)`,
    `[...ids.values()].filter(e => e.declaration?.kind == 'function' && !e.references.length)`,
    `show(dead.slice(0, 5))`,
    `\\filter kind function name ^js_ file src/   // then: show(records)`,
  ];
  const out = [];

  for(const [title, list] of Object.entries(rows)) {
    out.push(paint(COLOR.label.declaration, title));
    for(const [name, now, what] of list) out.push(`  ${paint(COLOR.code.keyword, name.padEnd(38))} ${now ? paint(COLOR.pos, now) + '  ' : ''}${paint(COLOR.dim, what)}`);
  }

  out.push(paint(COLOR.label.declaration, 'directives'));
  for(const [name, what] of [
    ['\\help', 'this text'],
    ['\\banner', 'the startup banner again'],
    ['\\browse [function]', 'the call-graph browser (default main)'],
    ['\\mouse [on|off]', 'clicks on show() output: left = pointer + location to status row, prompt and clipboard; right = open in editor'],
    ['\\editor CMD {loc}', 'editor template ({loc} {file} {line} {column}); default subl/sublime_text'],
    ['\\clip CMD', 'clipboard command (default DISPLAY=:0 xclip -in)'],
    ['\\filter [file RE] [kind K,..] [name RE]', 'show() only records matching all given parts; `\\filter clear` resets, `\\filter` shows it'],
  ])
    out.push(`  ${paint(COLOR.code.keyword, name.padEnd(38))} ${paint(COLOR.dim, what)}`);
  out.push(paint(COLOR.label.declaration, 'examples'), ...examples.map(e => '  ' + highlightC(e, [], paint, 200).join('')));
  return out.join('\n') + '\n';
}

/**
 * Opens a REPL on `vars`, set as properties of globalThis, and resolves when it is left
 * (Ctrl-D, `\\q`); the caller reads the properties back, so reassigning them there changes
 * what is written.
 */
async function openRepl(vars) {
  const { REPL } = await import('repl');

  Object.assign(globalThis, vars);
  show.ids = vars.ids;
  const banner = () => std.err.puts(`extract-c.js: REPL, globalThis has ${Object.keys(vars).join(', ')}; Ctrl-D writes the output (\\help for details)\n`);
  banner();

  const repl = (globalThis.repl = new REPL('extract-c ', false));

  const printEvalResult = repl.printEvalResult;

  /* records print with show(), everything else as usual */
  repl.printEvalResult = function(result) {
    if(result !== SHOWN && !showable(result)) return printEvalResult.call(this, result);

    this.evalTime = Date.now() - this.evalStartTime;
    if(result !== SHOWN) show(result);
    this._ = result;
    this.handleCmdEnd();
  };

  const mouse = installMouse(repl, () => ({ records: globalThis.records, dead: globalThis.dead, ids: vars.ids }));
  const say = text => std.out.puts(text + '\n');

  repl.directives.mouse = [arg => (arg == 'off' ? mouse.off() : mouse.on()), 'clicks on show() output: \\mouse [on|off]'];
  repl.directives.editor = [(...cmd) => (cmd.length ? (mouse.state.editor = cmd.join(' ')) : say(`editor: ${mouse.state.editor ?? 'none'}`)), 'right click opens the location: \\editor CMD {loc}'];
  repl.directives.clip = [(...cmd) => (cmd.length ? (mouse.state.clip = cmd.join(' ')) : say(`clipboard: ${mouse.state.clip}`)), 'left click copies the location: \\clip CMD'];
  repl.directives.browse = [
    name => {
      const start = name ?? (isDefined(vars.ids, 'main') ? 'main' : null);
      mouse.suspend();
      try {
        if(!start || !browse(vars.ids, start)) say(`browse: ${start ?? 'no main'}: no function body in the scanned files; usage: \\browse NAME`);
      } finally {
        mouse.resume();
      }
    },
    'call-graph browser (mouse): \\browse [function]',
  ];
  repl.directives.filter = [(...args) => std.out.puts(setFilter(args)), 'limit show() to file/kind/name (\\filter clear to reset)'];
  repl.directives.banner = [banner, 'show the startup banner again'];
  repl.directives.help = [() => std.out.puts(helpText(vars, isatty(1))), 'globals and functions of this session'];

  repl.exit = function() {
    for(const handler of this.cleanupHandlers) handler.call(this);
    this.running = false;
  };
  repl.loadSaveOptions();
  repl.historyLoad();

  mouse.on();
  try {
    await repl.run();
  } finally {
    mouse.off();
  }
  signal(SIGINT, null);
}

/**
 * compilerDefines: the macros a compiler predefines, as dump-compiler-defines.sh gets them: the
 * output of echo | CC -dM -E - read as a define set. Null if CC fails or defines nothing.
 */
function compilerDefines(cc) {
  const f = std.popen(`echo | ${cc} -dM -E - 2>/dev/null`, 'r');
  const text = f.readAsString();
  const code = f.close();
  const defines = code == 0 ? parseDefines(text) : null;

  return defines?.size ? defines : null;
}

/**
 * compilerIncludes: the directories a compiler searches for #include <...>, from the search list
 * its -v prints (echo | CC -E -v -x c -). [] for a compiler that prints none.
 */
function compilerIncludes(cc) {
  const f = std.popen(`echo | ${cc} -E -v -x c - 2>&1 >/dev/null`, 'r');
  const text = f.readAsString();
  f.close();

  const list = /#include <\.\.\.> search starts here:\n([\s\S]*?)End of search list\./.exec(text)?.[1] ?? '';

  return list
    .split('\n')
    .map(l => l.replace(/\s*\(framework directory\)$/, '').trim())
    .filter(l => l.startsWith('/'));
}

/* ownDefines: the macros of defines the compiler layer base does not already give. */
const ownDefines = (defines, base) => new Map([...defines].filter(([n, v]) => base.get(n) !== v));

/**
 * shell: explores a C project in the call-graph browser, reading it as the user goes.
 * arg is a directory or a source file (the one with main), symbol the first name to show,
 * default main, else the first function of the start file.
 */
function shell(arg, symbol, include, ops, defsFile, compiler, commandsFile) {
  const p = Project.from(arg, { include });
  const stdFile = path.join(p.root, '.extract-c.defines');
  const loadFile = defsFile ?? (fs.existsSync(stdFile) ? stdFile : null);
  const base = new Map();
  let defines = null,
    commands = null;

  try {
    commands = p.commands(commandsFile);
  } catch(e) {
    console.log(`extract-c.js: ${commandsFile ?? 'compile_commands.json'}: ${e.message}`);
    return 1;
  }

  if(commandsFile && !commands) {
    console.log(`extract-c.js: ${commandsFile}: not found`);
    return 1;
  }

  if(commands?.defines.size) defines = new Map(commands.defines);

  if(compiler) {
    const cc = compilerDefines(compiler);
    if(!cc) {
      console.log(`extract-c.js: ${compiler}: no predefined macros (is it a compiler? tried: echo | ${compiler} -dM -E -)`);
      return 1;
    }
    for(const [n, v] of cc) base.set(n, v);
    defines = new Map([...base, ...(defines ?? [])]);
    p.sysDirs.push(...compilerIncludes(compiler));
  }

  if(loadFile) {
    try {
      defines = new Map([...(defines ?? []), ...parseDefines(fs.readFileSync(loadFile, 'utf8'))]);
    } catch(e) {
      console.log(`extract-c.js: ${loadFile}: cannot read`);
      return 1;
    }
  }

  for(const [op, n, v] of ops) {
    defines ??= new Map();
    if(op == 'D') defines.set(n, v);
    else defines.delete(n);
  }

  const rel = f => path.relative(p.root, f);
  const firstIn = file => [...p.ids.values()].filter(e => e.declaration?.kind == 'function' && e.declaration.file == rel(file)).sort((a, b) => a.declaration.line - b.declaration.line)[0]?.name;
  let name = symbol;

  if(p.start) p.open(p.start);

  if(!name) {
    name = p.ids.get('main')?.declaration ? 'main' : p.start ? firstIn(p.start) : null;

    if(!name) {
      const c = p.files().find(f => f.endsWith('.c'));

      if(c) {
        p.scan(c);
        name = firstIn(c);
      }
    }
  }

  const extra = {
    raw: true,
    defines,
    defsFile: loadFile ?? stdFile,
    base,
    compiler: compiler ?? 'cc',
    io: {
      read: f => {
        try {
          return fs.readFileSync(f, 'utf8');
        } catch(e) {
          return null;
        }
      },
      write: (f, text) => fs.writeFileSync(f, text),
      compiler: cc => {
        const m = compilerDefines(cc);
        if(m) {
          for(const [n, v] of m) base.set(n, v);
          for(const d of compilerIncludes(cc)) if(!p.sysDirs.includes(d)) p.sysDirs.push(d);
        }
        return m;
      },
    },
    configs: () => p.configs(),
    search: q => p.search(q),
    files: () => p.files().map(rel),
    source: f => {
      const seen = new Set();
      const walk = (file, depth) => {
        if(seen.has(file) || depth > 4) return '';
        seen.add(file);
        return p.includes(file).map(i => walk(i, depth + 1)).join('\n') + '\n' + p.text(file);
      };

      return walk(path.join(p.root, f), 0);
    },
    parsed: f => p.scanned.has(path.join(p.root, f)),
    openFile: f => {
      p.scan(path.join(p.root, f));
      return firstIn(path.join(p.root, f)) ?? [...p.ids.values()].filter(e => e.declaration?.file == f).sort((a, c) => a.declaration.line - c.declaration.line)[0]?.name;
    },
    include: (name, system, from, next) => {
      const f = p.find(name, path.resolve(p.root, from), { system, next });
      return f ? { file: f.startsWith(p.root + '/') ? rel(f) : f, text: p.text(f) } : null;
    },
    read: f => readLines(path.join(p.root, f)),
    complete: n => p.complete(n),
    callersOf: n => [...new Set(p.callers(n).map(c => c.caller))],
    info: () => `${p.scanned.size} of ${p.list?.length ?? '?'} files parsed${commands ? `, ${commands.entries} compile commands` : ''}`,
  };
  const args = d => [...ownDefines(d, base)].map(([n, v]) => (v == '1' ? `-D ${n}` : `-D ${n}=${v}`)).join(' ');
  const start = args(defines ?? new Map());
  const ok = name && browse(p.ids, name, extra);

  if(ok && extra.result && args(extra.result) != start) console.log(`extract-c.js: defines: ${args(extra.result) || '(none)'}`);

  if(!ok) {
    console.log(`extract-c.js: ${arg}: ${name ? `${name}: no function, type or macro of that name` : 'no function found to start from, name one: extract-c.js DIR NAME'}`);
    return 1;
  }

  return 0;
}

async function main(...args) {
  let wantShell, unusedFns, syncHeader, pattern, list, types, identifiers, fields, splitDir, libDir, joinDir, amalDir, guard, apply, libName, output, kinds, count, countExpr, deps, entries, prog, wantRepl;
  const includes = [];
  const defOps = [];
  let defsFile, compiler, commandsFile;
  const defaultPrep = () => (std.popen('command -v cpp >/dev/null 2>&1', 'r').close() == 0 ? 'cpp' : 'gcc -E');
  let locModes = ['line'];

  const params = getOpt(
    {
      pattern: [true, v => (pattern = new RegExp(v)), 'p'],
      list: [false, () => (list = true), 'l'],
      types: [false, () => (types = true), 't'],
      identifiers: [false, () => (identifiers = true), 'i'],
      fields: [false, () => (fields = true), 'f'],
      count: [false, () => (count = true), 'c'],
      'count-filter': [true, v => (countExpr = v), 'C'],
      deps: [false, () => (deps = identifiers = true), 'd'],
      main: [true, v => (entries = v.split(',')), 'm'],
      preprocess: [false, () => (prog = defaultPrep()), 'E'],
      include: [true, v => includes.push(v), 'I'],
      define: [
        true,
        v => {
          const [n, ...rest] = v.split('=');
          defOps.push(['D', n, rest.length ? rest.join('=') : '1']);
        },
        'D',
      ],
      undefine: [true, v => defOps.push(['U', v]), 'U'],
      defines: [true, v => (defsFile = v)],
      compiler: [true, v => (compiler = v)],
      'compile-commands': [true, v => (commandsFile = v)],
      preprocessor: [true, v => (prog = v), 'e'],
      repl: [false, () => (wantRepl = true), 'r'],
      filter: [true, v => (kinds = v.split(',')), 'F'],
      loc: [true, v => (locModes = v.split(',')), 'L'],
      split: [true, v => (splitDir = v), 's'],
      'split-lib': [true, v => (libDir = v), 'S'],
      'join-lib': [true, v => (joinDir = v), 'J'],
      amalgamate: [true, v => (amalDir = v), 'M'],
      'unused-functions': [false, () => (unusedFns = true), 'u'],
      'sync-header': [true, v => (syncHeader = v), 'y'],
      guard: [true, v => (guard = v)],
      name: [true, v => (libName = v)],
      apply: [false, () => (apply = true), 'A'],
      output: [true, v => (output = v), 'o'],
      shell: [false, () => (wantShell = true)],
      help: [false, null, 'h'],
      '@': 'files',
    },
    args,
  );
  const batch = [pattern, list, types, identifiers, fields, count, countExpr, deps, entries, prog, wantRepl, kinds, splitDir, libDir, joinDir, amalDir, apply, libName, guard, output, unusedFns, syncHeader].some(v => v !== undefined);

  /* a project to explore: the shell, unless a mode option asks for a listing or an edit */
  if(!params.help && params['@'].length && !batch && (wantShell || (isatty(0) && isatty(1)))) {
    if(!isatty(0) || !isatty(1)) {
      console.log('extract-c.js: --shell needs a terminal');
      return 1;
    }
    return shell(params['@'][0], params['@'][1], includes, defOps, defsFile, compiler, commandsFile);
  }

  const files = expandPaths(params['@']);

  /* standard input: the file `-`, or no file at all when it is not a terminal */
  if(!files.length && !params.help && !isatty(0)) files.push('-');

  if(locModes.some(m => !LOC_MODES.includes(m))) {
    console.log(`extract-c.js: --loc: expected ${LOC_MODES.join(', ')}`);
    return 1;
  }

  const countOk = countExpr === undefined ? null : countTest(countExpr);
  if(countExpr !== undefined && !countOk) {
    console.log(`extract-c.js: --count-filter: expected N, <N, <=N, >N, >=N, !=N or MIN,MAX`);
    return 1;
  }

  if(kinds?.some(k => !KINDS.includes(k))) {
    console.log(`extract-c.js: --filter: expected ${KINDS.join(', ')}`);
    return 1;
  }

  if(params.help || !files.length) {
    console.log(`Usage: extract-c.js [--shell] DIR|FILE [NAME]      (on a terminal, with no mode option: explore the project)
       extract-c.js [-p REGEXP] [-l] [-t] [-i] [-f] [-c] [-C EXPR] [-d] [-m NAME[,NAME]] [-E] [-e PROG] [-I DIR] [-r] [-F KIND[,KIND]] [-L MODE] [-s DIR] [-o FILE] FILE|DIR...

  --shell               explore a project in the call-graph browser, parsing files as they are
                        needed: DIR or FILE (the one with main), NAME to start in (default main).
                        Keys: Enter open, Tab next dependency, g goto a name, c callers, q quit
  -p, --pattern REGEXP  only functions/types whose name matches (default: all)
  -l, --list            print "file:line:column: name" instead of the source / IR
  -t, --types           emit struct/union/class/enum/typedef/using as JSON IR
                        (describeObject()-shaped; fields carry byte offset and
                        size, assuming LP64) instead of functions
  -i, --identifiers     emit every identifier's declaration, prototypes and
                        references (across all FILEs) as JSON, leaving out names
                        without a declaration, macros, enumerators and labels;
                        with -l one
                        "file:line:column: kind name<TAB>prototypes<TAB>references"
                        line per name
  -f, --fields          with -i, also list struct/union fields (<parent>.<field>)
  -c, --count           with -i, "references" is the number of references, not
                        the list: jq '.[] | select(.references == 0)' dumps
                        the unused identifiers
  -C, --count-filter EXPR
                        with -i, only identifiers whose reference count matches:
                        N, <N, <=N, >N, >=N, !=N, or an inclusive range MIN,MAX
  -d, --deps            with -i, build the dependency graph and print the
                        identifiers no walk from the entry points reaches to
                        stdout (the -i output then only goes to -o FILE)
  -m, --main NAME[,NAME]
                        entry points for -d (default: main); each gains one
                        reference, so main is counted as used
  -E, --preprocess      run the sources through cpp (else gcc -E) before looking at
                        functions, types and identifiers; #defines are always read
                        from the unpreprocessed text. Included headers' content is
                        dropped, lines stay put; offsets/ranges and function text
                        refer to the expanded source
  -e, --preprocessor PROG
                        like -E with this command, e.g. -e 'gcc -E -Iinclude'
                        (the file name is appended)
  --compiler CC         with --shell: start from the macros CC predefines (echo | CC -dM -E -), e.g. gcc, clang
  --compile-commands F  with --shell: read include dirs and -D/-U flags from a compile_commands.json
                        (default: compile_commands.json in the root or a build* directory)
  --defines FILE        with --shell: load a define set (one NAME or NAME=VALUE per line, # comments); without
                        it .extract-c.defines in the project root is loaded if it exists
  -D, --define NAME[=VALUE]  with --shell: NAME is defined (default 1), #if branches it switches
                        off are dimmed (repeatable); -U, --undefine NAME removes one
  -I, --include DIR     add DIR to the preprocessor's include path (repeatable);
                        only used with -E / -e
  -r, --repl            open a REPL before the output is written; globalThis gets
                        files, ids (Map of identifiers), records (the JSON IR),
                        chunks (the text output), dead (with -d), show()/format()
                        (records, printed colored with their source) and the find*
                        functions. Reassigning them changes the output. Ctrl-D
                        writes it. The same REPL opens when Ctrl-C is pressed
                        once while the files are being read (twice aborts)
  -F, --filter KIND[,KIND]
                        only these kinds: function, define (#define CONST 1),
                        macro (#define F(x) ...), typedef, struct, union, class,
                        enum. Alone it emits all matching records as JSON IR
                        (functions with their source as .text); with -t / -i it
                        narrows that output
  -L, --loc MODE[,MODE]  how -t/-i JSON reports positions (default: line):
                        line   .line and .column
                        offset .offset (character offset)
                        loc    .loc   { line, column, file }
                        range  .range { start, end, file } (character offsets)
                        file   .file (the file name)
                        start  .start "<file>:<line>:<column>"
                        end    .end   "<file>:<line>:<column>" (just past the last character)
  -s, --split DIR       write each function to DIR/<name>.c, prefixed with the
                        text preceding the file's first function(#includes etc.)
  -S, --split-lib DIR   split the FILE.c + FILE.h pair into DIR/<name>.h and
                        DIR/<name>/<function>.c, one external function per file;
                        reports what needs a decision, prints the follow-ups
  -J, --join-lib DIR    the reverse: join DIR/<name>.h and DIR/<name>/*.c into
                        <name>.h and <name>.c (written to -o DIR, default .)
  -M, --amalgamate DIR  one file: DIR/<name>.h, then #ifdef <NAME>_IMPL, the
                        includes of all .c files de-duped, all functions, #endif
                        (to -o FILE or stdout)
      --guard NAME      with -M, replace the include guard of the header
      --name NAME       library name (default: the .c file's base name)
  -u, --unused-functions
                        list the functions defined in a .c file that nothing in the
                        FILE|DIRs references (-m NAME: entry points, -p filters); exit 2
                        if any
  -y, --sync-header HEADER
                        list the function prototypes of HEADER that no .c file of the
                        FILE|DIRs defines (candidates for removal); exit 2 if any
  -A, --apply           with -S, carry out the follow-ups (cmake, includes, git)
  -o, --output FILE     write to FILE instead of stdout

A DIR argument stands for every *.c/*.h file below it, searched recursively.`);
    return params.help ? 0 : 1;
  }

  if(splitDir) fs.mkdirSync(splitDir, { recursive: true });

  if(joinDir || amalDir) {
    const dir = joinDir ?? amalDir;
    const name = libName ?? files[0];
    if(!name) {
      console.log('extract-c.js: --join-lib/--amalgamate: expected --name NAME');
      return 1;
    }
    if(joinDir) {
      const res = joinLib({ libDir: dir, name });
      const out = output ?? '.';
      fs.mkdirSync(out, { recursive: true });
      for(const [f, t] of [[name + '.h', res.header], [name + '.c', res.c]]) {
        fs.writeFileSync(path.join(out, f), t);
        console.log(`wrote ${path.join(out, f)}`);
      }
      for(const w of res.warnings) console.log(`warning: ${w}`);
      return res.warnings.length ? 2 : 0;
    }
    const res = amalgamate({ libDir: dir, name, guard });
    if(output) fs.writeFileSync(output, res.text);
    else std.out.puts(res.text);
    for(const w of res.warnings) std.err.puts(`warning: ${w}\n`);
    return res.warnings.length ? 2 : 0;
  }

  if(unusedFns) {
    const found = unusedFunctions(scan(files), entries).filter(m => !pattern || pattern.test(m.name));
    const text = found.map(m => `${m.file}:${m.line}:${m.column}: ${m.name}${m.static ? ' (static)' : ''}`).join('\n');
    if(output) fs.writeFileSync(output, text ? text + '\n' : '');
    else if(text) console.log(text);
    return found.length ? 2 : 0;
  }

  if(syncHeader) {
    const missing = unimplemented(scan([syncHeader, ...files.filter(f => f.endsWith('.c'))]), syncHeader);
    const text = missing.map(m => `${m.file}:${m.line}:${m.column}: ${m.name}`).join('\n');
    if(output) fs.writeFileSync(output, text ? text + '\n' : '');
    else if(text) console.log(text);
    return missing.length ? 2 : 0;
  }

  if(libDir) {
    const cFile = files.find(f => f.endsWith('.c'));
    const hFile = files.find(f => f.endsWith('.h'));
    if(!cFile || !hFile) {
      console.log('extract-c.js: --split-lib: expected a FILE.c and a FILE.h');
      return 1;
    }
    const name = libName ?? path.basename(cFile, '.c');
    const res = splitLib({ cSource: fs.readFileSync(cFile, 'utf8'), hSource: fs.readFileSync(hFile, 'utf8'), name, libDir });
    fs.mkdirSync(path.join(libDir, name), { recursive: true });
    for(const [file, text] of res.files) {
      fs.writeFileSync(file, text);
      console.log(`wrote ${file}`);
    }
    for(const w of res.warnings) console.log(`warning: ${w}`);
    for(const n of res.notes) console.log(`note: ${n}`);
    for(const l of res.libc) console.log(`libc: ${l}`);
    for(const l of followUps({ name, libDir: path.resolve(libDir), root: path.dirname(path.resolve(libDir)), apply, cFile, hFile })) console.log(l);
    return res.warnings.length ? 2 : 0;
  }

  let chunks = [],
    irs = [],
    ids = new Map();

  const progress = isatty(2);
  const redraw = text => {
    std.err.puts(text);
    std.err.flush();
  };

  if(wantRepl && !isatty(0)) {
    std.err.puts('extract-c.js: --repl needs a terminal on standard input\n');
    return 1;
  }

  /* Ctrl-C once asks for the REPL, twice aborts; handled between files */
  if(progress) {
    signal(SIGINT, () => {
      if(wantRepl) {
        redraw('\r\x1b[K');
        std.exit(130);
      }
      wantRepl = true;
      redraw('\r\x1b[Kextract-c.js: REPL after the last file (Ctrl-C again aborts)\n');
    });
  }

  for(const [n, arg] of files.entries()) {
    if(progress) {
      redraw(`\r${n + 1}/${files.length}`);
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    const file = arg == '-' ? '<stdin>' : arg;
    const source = arg == '-' ? std.in.readAsString() : fs.readFileSync(arg, 'utf8');
    let code = source;

    if(prog) {
      if(arg == '-') {
        std.err.puts('extract-c.js: cannot preprocess standard input\n');
        return 1;
      }
      if((code = preprocess(prog, arg, includes)) === null) return 1;
    }

    if(identifiers) {
      findIdentifiers(source, file, ids, prog ? code : undefined);
      continue;
    }

    if(kinds && !types) {
      const recs = [];
      if(kinds.includes('function'))
        for(const f of findFunctions(code, file))
          recs.push({ name: f.name, kind: 'function', line: f.line, column: f.column, offset: f.start, end: f.end, ...endPos(code, f.end), text: code.slice(f.start, f.end) });
      for(const d of findDefines(source, file)) if(kinds.includes(d.kind)) recs.push(d);
      for(const { type, ...d } of findTypes(code, file)) if(kinds.includes(type)) recs.push({ kind: type, ...d });

      for(const d of recs.filter(d => !pattern || pattern.test(d.name ?? '')).sort((a, b) => a.line - b.line || a.column - b.column)) {
        if(list) chunks.push(`${file}:${d.line}:${d.column}: ${d.kind} ${d.name}\n`);
        else irs.push(placed(d, file, locModes));
      }
      continue;
    }

    if(types) {
      for(const d of findTypes(code, file).filter(d => (!pattern || pattern.test(d.name ?? '')) && (!kinds || kinds.includes(d.type)))) {
        if(list) chunks.push(`${file}:${d.line}:${d.column}: ${d.type} ${d.name}\n`);
        else irs.push(placed(d, file, locModes));
      }
      continue;
    }

    const all = findFunctions(code, file);
    const funcs = pattern ? all.filter(f => pattern.test(f.name)) : all;
    const preamble = all.length ? code.slice(0, all[0].start).trimEnd() : '';

    for(const f of funcs) {
      const text = code.slice(f.start, f.end);

      if(splitDir) {
        const dest = path.join(splitDir, f.name + '.c');
        fs.writeFileSync(dest, (preamble ? preamble + '\n\n' : '') + text + '\n');
        console.log(`${file}:${f.line}:${f.column}: ${f.name} -> ${dest}`);
      } else if(list) chunks.push(`${file}:${f.line}:${f.column}: ${f.name}\n`);
      else chunks.push(text + '\n\n');
    }
  }

  if(progress) {
    signal(SIGINT, null);
    if(files.length) redraw('\r\x1b[K');
  }

  const shown = e => {
    if(pattern && !pattern.test(e.name)) return false;
    if(!e.declaration) return false;
    if(kinds ? !kinds.includes(e.declaration.kind) : HIDDEN_KINDS.has(e.declaration.kind)) return false;
    return fields || kinds || e.declaration.kind != 'field';
  };
  const line = e => `${e.declaration.file}:${e.declaration.line}:${e.declaration.column}: ${e.declaration.kind} ${e.name}\t${e.prototype.length}\t${e.references.length}\n`;
  let dead = null;

  if(deps) {
    const noRef = { file: ENTRY, line: 0, column: 0, offset: 0, end: 0, endLine: 0, endColumn: 0, in: ENTRY };

    for(const name of entries ?? ['main']) {
      const e = ids.get(name);
      if(!e?.declaration) {
        std.err.puts(`extract-c.js: --main: no declaration of '${name}'\n`);
        return 1;
      }
      e.references.push({ ...noRef });
    }

    dead = unreachable(ids).filter(shown);
  }

  if(identifiers && (!deps || output)) {
    for(const e of ids.values()) {
      if(!shown(e) || (countOk && !countOk(e.references.length))) continue;
      if(list) chunks.push(line(e));
      else irs.push(placedIdentifier(e, locModes, count, ids));
    }
  }

  if(wantRepl) {
    await openRepl({
      files,
      ids,
      records: irs,
      chunks,
      dead,
      findFunctions,
      findTypes,
      findDefines,
      findIdentifiers,
      show,
      format,
      callees: n => callees(ids, n),
      dependencies: n => dependencies(ids, n),
      callers: n => callers(ids, n),
      reachable: (n, up) => reachable(ids, n, up),
      callTree: (n, o) => callTree(ids, n, o),
      browse: n => browse(ids, n),
    });
    ({ records: irs, chunks, dead } = globalThis);
  }

  if(irs.length) chunks.push(JSON.stringify(irs, null, 2));

  if(chunks.length) {
    const out = chunks.join('');
    if(output) {
      fs.writeFileSync(output, out);
      if(irs.length) std.err.puts(jqHints(output, identifiers ? 'identifiers' : kinds && !types ? 'records' : 'types', count) + '\n');
    } else console.log(out.trimEnd());
  }

  if(dead)
    console.log(
      list
        ? dead.map(line).join('').trimEnd()
        : JSON.stringify(
            dead.map(e => placedIdentifier(e, locModes, count, ids)),
            null,
            2,
          ),
    );

  return 0;
}

if(isMainModule(import.meta.url))
  main(...scriptArgs.slice(1)).then(
    rc => process.exit(rc),
    e => {
      std.err.puts(`${e?.stack ?? e}\n`);
      process.exit(1);
    },
  );
