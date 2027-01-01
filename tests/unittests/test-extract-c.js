import { fileInfo, bodyRange, recordInfo as describeRecord, LOC_MODES, SRC, endPos, placed, placedIdentifier, callees, callers, classifyStatement, dependencies, findDefines, findFunctions, findIdentifiers, findPrototypes, findTypes, reachable, scan, unimplemented, unusedFunctions } from '../../lib/lang/c.js';
import { browserEvent, callTree, format, formatRows, jobTick, makeBrowser, makeInputFilter, makePager, pagerEvent, renderPager, identAtColumn, identAt, recordInfo, paneContent, drawPane, parseInput, renderBrowser, rowAt, show, showable, srcColAt, locate, pointerString, codeFor, base64, defaultEditor } from '../../utilities/extract-c.js';
import { stringWidth, truncate } from '../../lib/terminal/core.js';
import { callTree as plainTree } from '../../lib/lang/graph.js';
import { assert, eq, tests } from '../../lib/tinytest.js';
import { tmpfile, SEEK_SET, getenv } from 'std';
import { mkdtempSync, writeFileSync, rmSync, chmodSync } from 'fs';
import process from 'process';

const byName = (list, name) => list.find(d => d.name == name);
const layoutOf = d => d.fields.map(f => [f.name, f.offset, f.size]);

const FUNCS = `#include <stdio.h>

/* adds */
static int
add(int a, int b) {
  if(a) {
    return a + b;
  }
  return b;
}

void noop(void) {
}

int main(int argc, char* argv[]) {
  return 0;
}
`;

const DEFS = `#define CONST 213
#define MAX(a, b) \\
  ((a) > (b) ? (a) : (b))
#define LOG(fmt, ...) f(fmt, __VA_ARGS__)
`;

const SHOW_SRC = `struct S { int a; char *b; };
static int leaf(void) { return 1; }
int leaf(void);
int main(void) { return leaf(); }
`;
const read = () => SHOW_SRC.split('\n');

const CG_SRC = `static int leaf(int v) {
  return v + 1;
}

static int mid(int v) {
  int r = leaf(v);
  return leaf(r) + helper(r);
}

static int helper(int v) {
  return mid(v - 1) + printf("x");
}

int main(void) {
  return mid(1);
}
`;
const cgRead = () => CG_SRC.split('\n');
const cgIds = () => findIdentifiers(CG_SRC, 'cg.c');

const DEP_SRC = `#define LIM 4
typedef struct Inner { int v; } Inner;
struct Outer {
  Inner a;
  char buf[LIM];
};
typedef struct Pair { struct Outer o; Inner i; } Pair;
enum E { E1 = LIM, E2 };
static int cb(void) { return 0; }
static int (*tbl[])(void) = { cb };
int use(void) {
  Inner x;
  return cb() + LIM + tbl[0]();
}
`;
const depRead = () => DEP_SRC.split('\n');

tests({
  'defaultEditor() takes only an executable subl'() {
    const dir = mkdtempSync((getenv('TMPDIR') || '/tmp') + '/editor-'),
      { PATH, EXTRACT_C_EDITOR } = process.env;

    try {
      delete process.env.EXTRACT_C_EDITOR;
      process.env.PATH = dir;
      writeFileSync(dir + '/subl', '#!/bin/sh\n');
      chmodSync(dir + '/subl', 0o644);
      eq(defaultEditor(), null);
      chmodSync(dir + '/subl', 0o755);
      eq(defaultEditor(), 'subl {loc}');
    } finally {
      process.env.PATH = PATH;
      if(EXTRACT_C_EDITOR !== undefined) process.env.EXTRACT_C_EDITOR = EXTRACT_C_EDITOR;
      rmSync(dir, { recursive: true, force: true });
    }
  },
  'dependencies() lists what struct, enum, typedef, initializer and function bodies use'() {
    const ids = findIdentifiers(DEP_SRC, 'd.c');
    const names = n => dependencies(ids, n).map(d => d.name).join();

    eq(names('Outer'), 'Inner,LIM');
    eq(names('E'), 'LIM');
    eq(names('Pair'), 'Outer,Inner');
    eq(names('tbl'), 'cb');
    eq(names('use'), 'Inner,cb,LIM,tbl');
  },
  'a declaration owns the references in its own body, so -d can walk through types'() {
    const ids = findIdentifiers(DEP_SRC, 'd.c');
    eq(ids.get('LIM').references.map(r => r.in).join(), 'Outer,E,use');
    eq(ids.get('cb').references.map(r => r.in).join(), 'tbl,use');
  },
  'format() shows the lines of a body that use something'() {
    const ids = findIdentifiers(DEP_SRC, 'd.c');
    show.ids = ids;
    try {
      const out = format(ids.get('Outer'), { color: false, read: depRead });
      assert(out.includes('dependencies 2 uses of 2 names'), out);
      assert(out.includes('4 │   Inner a;  → Inner'), out);
      assert(out.includes('5 │   char buf[LIM];  → LIM'), out);
    } finally {
      show.ids = null;
    }
  },
  'format() shows placed records (what -i writes), whose dependencies lost their hidden position'() {
    const ids = findIdentifiers(DEP_SRC, 'd.c');
    for(const count of [false, true]) {
      const rec = placedIdentifier(ids.get('Outer'), ['line'], count, ids);
      show.ids = ids;
      try {
        const out = format(rec, { color: false, read: depRead });
        assert(out.includes('dependencies 2 uses of 2 names'), out);
        assert(out.includes('4 │   Inner a;  → Inner'), out);
      } finally {
        show.ids = null;
      }
    }
  },
  'the types a function names are not its dependencies'() {
    const src = 'typedef int word_t;\nstatic int twice(int a) { return a; }\nword_t use(word_t w) {\n  return twice(w);\n}\n';
    const b = makeBrowser(findIdentifiers(src, 't.c'), 'use', () => src.split('\n'));

    eq(b.stack[0].sites.map(s => s.name).join(), 'twice');
  },
  'a type no parsed file declares is no dependency either'() {
    const src = 'void f(T1 *p)\n{\n  undefined8 *q;\n  q = (undefined1 *)p;\n  (**(code **)(*p + 8))(q);\n  g((ulong)q, sizeof(T2 *), LIMIT);\n}\n';
    const b = makeBrowser(findIdentifiers(src, 't.c'), 'f', () => src.split('\n'));

    eq(b.stack[0].sites.map(s => s.name).join(), 'g,LIMIT');
  },
  'the browser opens a struct and descends into the types it uses'() {
    const b = makeBrowser(findIdentifiers(DEP_SRC, 'd.c'), 'Pair', depRead);
    const lay = () => renderBrowser(b, 70, 12, false);
    eq(b.stack[0].kind, 'typedef');
    eq(lay().sites.map(s => s.open).join(), 'true,true');

    browserEvent(b, { type: 'key', key: 'enter' }, lay());
    eq(b.stack.map(f => f.name).join(), 'Pair,Outer');
    assert(lay().lines[1].includes('struct Outer'));
  },
  'a dependency that cannot be opened is shown but skipped by Tab'() {
    const b = makeBrowser(findIdentifiers(CG_SRC, 'cg.c'), 'helper', cgRead);
    const fr = b.stack[0];
    eq(fr.sites.map(s => `${s.name}:${s.open}`).join(), 'mid:true,printf:false');
    const lay = renderBrowser(b, 60, 12, false);
    browserEvent(b, { type: 'key', key: 'tab' }, lay);
    eq(fr.sel, 0);
    browserEvent(b, { type: 'mouse', button: 'left', x: lay.sites[1].x0, y: lay.sites[1].y, press: true }, lay);
    eq(b.stack.length, 1);
    assert(b.status.includes('printf'));
  },
  'identAtColumn() finds the identifier under a source column'() {
    const text = '  return leaf(r) + 12;';
    eq(identAtColumn(text, 10), 'leaf');
    eq(identAtColumn(text, 13), 'leaf');
    eq(identAtColumn(text, 14), null);
    eq(identAtColumn(text, 4), null);
    eq(identAtColumn(text, 19), null);
  },
  'identAt() names the identifier in a source row and the name cell of a header'() {
    const ids = findIdentifiers(SHOW_SRC, 's.c');
    const shown = { value: ids.get('leaf') };
    const { rows } = formatRows(ids.get('leaf'), { color: false, read });
    const code = rows.find(r => String(r).includes('4 │ int main'));

    eq(identAt(code, code.code.x0 + 24, shown), 'leaf');
    eq(identAt(code, code.code.x0 + 4, shown), 'main');
    eq(identAt(code, code.code.x0, shown), null);
    eq(identAt(rows[0], rows[0].cells.find(c => c.atoms[0] == 'name').x0, shown), 'leaf');
  },
  'recordInfo() and paneContent() describe a record'() {
    const ids = findIdentifiers(CG_SRC, 'cg.c');
    const info = recordInfo(ids, 'mid', cgRead);
    eq(`${info.kind} ${info.line} ${info.references} ${info.dependencies}`, 'function 5 2 3');
    eq(`${info.range.from}-${info.range.to}`, '5-8');

    const [kind, where, counts, hint] = paneContent(info).map(c => c[0]);
    eq(kind, 'function · static');
    eq(where, 'cg.c:5:12 · lines 5–8');
    eq(counts, 'referenced 2×  ·  3 dependencies');
    assert(hint.includes('show(ids.get("mid"))'));
    assert(paneContent(recordInfo(ids, 'printf', cgRead))[0][0].includes('external or unknown'));
  },
  'drawPane() draws a titled box with the record data through terminal.js'() {
    const f = tmpfile();
    drawPane(recordInfo(findIdentifiers(CG_SRC, 'cg.c'), 'mid', cgRead), 20, 1, 40, f);
    f.seek(0, SEEK_SET);
    const raw = f.readAsString();
    f.close();
    const text = raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '|');

    assert(text.includes('┌') && text.includes('┘'), text);
    assert(text.includes(' mid '), text);
    assert(text.includes('cg.c:5:12 · lines 5–8'), text);
    assert(text.includes('referenced 2×  ·  3 dependencies'), text);
    assert(raw.includes('\x1b[20;1H'));
  },
  'recordInfo() has no kind for names that are not declared, so the pane offers no show()'() {
    const ids = findIdentifiers(CG_SRC, 'cg.c');
    eq(recordInfo(ids, 'printf', cgRead).kind, null);
    eq(recordInfo(ids, 'nosuchname', cgRead).kind, null);
    eq(paneContent(recordInfo(ids, 'printf', cgRead))[3][0], 'nothing to show');
  },
  'the pager reports a click on the info pane'() {
    const p = makePager([{ value: 1, rows: ['x'.repeat(30), 'y'.repeat(30)] }]);
    p.pane = { name: 'leaf', info: {}, width: 20 };
    renderPager(p, 30, 12, false);

    eq(pagerEvent(p, { type: 'mouse', button: 'left', x: 2, y: 8, press: true }).pane, true);
    assert(pagerEvent(p, { type: 'mouse', button: 'left', x: 25, y: 8, press: true })?.pane !== true);
    assert(pagerEvent(p, { type: 'mouse', button: 'left', x: 2, y: 2, press: true })?.pane !== true);
  },
  'makeInputFilter() takes mouse and cursor reports out of the byte stream'() {
    const seen = [];
    const f = makeInputFilter(ev => seen.push(`${ev.button}@${ev.x},${ev.y}${ev.press ? '' : '!'}`), (r, c) => seen.push(`cursor ${r};${c}`));
    const feed = s => [...s].flatMap(c => f(c.charCodeAt(0)));

    eq(feed('a\x1b[<0;12;5Mb\x1b[<2;3;4m\x1b[12;40Rc').map(b => String.fromCharCode(b)).join(''), 'abc');
    eq(seen.join(' '), 'left@12,5 right@3,4! cursor 12;40');
  },
  'makeInputFilter() passes other escape sequences on unchanged'() {
    const f = makeInputFilter(() => {}, () => {});
    const feed = s => [...s].flatMap(c => f(c.charCodeAt(0))).map(b => String.fromCharCode(b)).join('');
    eq(feed('\x1b[1;5C'), '\x1b[1;5C');
    eq(feed('\x1bb'), '\x1bb');
    eq(feed('\x1b[A'), '\x1b[A');
  },
  'makeInputFilter() hands keys to onKey and drops everything while grabbing'() {
    const keys = [];
    let grab = false;
    const f = makeInputFilter(() => {}, () => {}, k => (keys.push(k), k == 'pgup' || grab), () => grab);
    const feed = s => [...s].flatMap(c => f(c.charCodeAt(0))).map(b => String.fromCharCode(b)).join('');

    eq(feed('\x1b[5~'), '');
    eq(feed('\x1b[6~'), '\x1b[6~');
    grab = true;
    eq(feed('q\x1b[B\x1bx'), '');
    eq(keys.join(' '), 'pgup pgdn q down esc x');
  },
  'truncate() cuts to terminal cells and keeps escapes balanced'() {
    eq(truncate('abcdef', 3, ''), 'abc');
    eq(truncate('\x1b[31mabcdef\x1b[0m', 3, ''), '\x1b[31mabc\x1b[0m');
    eq(truncate('ab', 5, ''), 'ab');
    eq(truncate('漢字abc', 3, ''), '漢');
  },
  'a pager scrolls through every earlier show() output and exits past the end'() {
    const entry = n => ({ value: n, rows: Array.from({ length: 5 }, (_, i) => `row ${n}.${i}`) });
    const p = makePager([entry(1), entry(2), entry(3)]);
    const lay = () => renderPager(p, 40, 8, false);
    const wheel = button => pagerEvent(p, { type: 'mouse', button, x: 1, y: 1, press: true });

    eq(lay().lines[6], 'row 3.4');
    eq(p.top, 11);
    eq(p.lines.length, 18);

    wheel('wheelup');
    eq(p.top, 8);
    pagerEvent(p, { type: 'key', key: 'pgup' });
    eq(p.top, 2);
    pagerEvent(p, { type: 'key', key: 'home' });
    eq(p.top, 0);
    assert(lay().lines[0].includes('show() #1'));
    pagerEvent(p, { type: 'key', key: 'end' });
    eq(wheel('wheeldown'), 'exit');
    eq(pagerEvent(p, { type: 'key', key: 'q' }), 'exit');
  },
  'a click in the pager hands back the row and the entry it belongs to'() {
    const entry = { value: 'v', rows: ['r0', 'r1'] };
    const p = makePager([entry]);
    renderPager(p, 40, 10, false);
    const r = pagerEvent(p, { type: 'mouse', button: 'left', x: 2, y: 3, press: true });

    eq(String(r.hit.line.row), 'r1');
    assert(r.hit.line.entry === entry);
    eq(r.hit.x, 2);
    assert(pagerEvent(p, { type: 'mouse', button: 'left', x: 2, y: 3, press: false }) === undefined);
  },
  'base64() encodes UTF-8 with padding'() {
    eq(base64('a'), 'YQ==');
    eq(base64('ab'), 'YWI=');
    eq(base64('abc'), 'YWJj');
    eq(base64('/a/b.c:1:2'), 'L2EvYi5jOjE6Mg==');
    eq(base64('é€😀'), 'w6nigqzwn5iA');
    eq(base64(''), '');
  },
  'srcColAt() maps a display offset back to a source column'() {
    eq(srcColAt('int x;', 0, 0, 4), 5);
    eq(srcColAt('\tint x;', 0, 0, 0), 1);
    eq(srcColAt('\tint x;', 0, 0, 1), 1);
    eq(srcColAt('\tint x;', 0, 0, 2), 2);
    eq(srcColAt('abcdefgh', 4, 1, 1), 5);
    eq(srcColAt('abc', 0, 0, 99), 4);
  },
  'pointerString() writes .prop[0].value paths'() {
    eq(pointerString(['references', 3, 'in']), '.references[3].in');
    eq(pointerString([2, 'fields', 0]), '[2].fields[0]');
    eq(pointerString([]), '');
  },
  'rowAt() finds the show() row under a cell, counting wrapped rows'() {
    const rows = ['aaaa', 'b'.repeat(25), 'cc'];
    const hit = (x, y) => rowAt(rows, 10, 20, x, y);

    eq(hit(1, 15)?.row, rows[0]);
    eq(String(hit(5, 16)?.row), 'b'.repeat(25));
    eq(hit(5, 18)?.x, 25);
    eq(String(hit(1, 19)?.row), 'cc');
    assert(hit(1, 20) === null && hit(1, 14) === null);
  },
  'formatRows() rows know the pointer and source location of what they show'() {
    const ids = findIdentifiers(SHOW_SRC, 's.c');
    const { rows } = formatRows(ids.get('leaf'), { color: false, read });
    const findRow = text => rows.find(r => String(r).includes(text));

    const head = findRow('reference    s.c:4:25');
    const file = locate(head, head.cells.find(c => c.atoms.at(-1) == 'file').x0);
    eq(pointerString(file.atoms), '.references[0].file');

    const code = findRow('4 │ int main');
    const at = locate(code, code.code.x0 + 24);
    eq(pointerString(at.atoms), '.references[0]');
    eq(`${at.src.file}:${at.src.line}:${at.src.column}`, 's.c:4:25');

    const kind = locate(rows[0], 3);
    eq(pointerString(kind.atoms), '.declaration.kind');
  },
  'codeFor() reaches the record from globalThis'() {
    const ids = findIdentifiers(SHOW_SRC, 's.c');
    const leaf = ids.get('leaf');
    const hit = { atoms: ['references', 1], item: 0 };

    eq(codeFor(leaf, hit, { ids }), 'globalThis.ids.get("leaf").references[1]');
    eq(codeFor(leaf, hit, { records: [1, leaf] }), 'globalThis.records[1].references[1]');
    eq(codeFor([leaf], hit, { records: [leaf] }), 'globalThis.shown[0].references[1]');
    const list = [leaf];
    eq(codeFor(list, { atoms: ['name'], item: 0 }, { records: list }), 'globalThis.records[0].name');
    eq(codeFor(leaf, { atoms: [], root: 'ids.get("leaf")' }, {}), 'globalThis.ids.get("leaf")');
  },
  'callees() and callers() follow references made inside function bodies'() {
    const ids = cgIds();
    eq(callees(ids, 'mid').map(s => s.callee).join(), 'leaf,leaf,helper');
    eq(callers(ids, 'leaf').map(s => s.caller).join(), 'mid,mid');
    assert(!callees(ids, 'helper').some(s => s.callee == 'printf'), 'external functions are not callees');
  },
  'reachable() collects the call graph in both directions'() {
    const ids = cgIds();
    eq([...reachable(ids, 'main')].sort().join(), 'helper,leaf,main,mid');
    eq([...reachable(ids, 'leaf', true)].sort().join(), 'helper,leaf,main,mid');
  },
  'callTree() marks recursion and stops at depth'() {
    const t = callTree(cgIds(), 'main', { depth: 3, color: false });
    assert(t.includes('mid ↻'), t);
    assert(!callTree(cgIds(), 'main', { depth: 1, color: false }).includes('leaf'));
  },
  'callTree() of lang/graph.js is plain text'() {
    const ids = findIdentifiers('void c(void) {}\nvoid b(void) { c(); b(); }\nint main(void) { b(); return 0; }\n', 'a.c');

    eq(plainTree(ids, 'main'), 'main\n└─ b\n   ├─ c\n   └─ b ↻');
  },
  'parseInput() splits keys and SGR mouse reports'() {
    const ev = parseInput('\x1b[A\x1b[<0;12;5M\x1b[<65;3;4M\x1b[<0;1;1m\x1b[Zq\r\x7f\x1b');
    eq(ev.map(e => (e.type == 'key' ? e.key : `${e.button}@${e.x},${e.y}${e.press ? '' : '!'}`)).join(' '), 'up left@12,5 wheeldown@3,4 left@1,1! shifttab q enter backspace esc');
  },
  'esc at the first frame ends a browser that has a list above it'() {
    for(const toList of [false, true]) {
      const b = makeBrowser(findIdentifiers(CG_SRC, 'cg.c'), 'helper', cgRead, { toList });

      browserEvent(b, { type: 'key', key: 'esc' }, renderBrowser(b, 70, 12, false));
      eq(b.done, toList);
    }
  },
  'makeBrowser() is null for a function without a body'() {
    assert(makeBrowser(cgIds(), 'printf', cgRead) === null);
    assert(makeBrowser(cgIds(), 'mid', cgRead) !== null);
  },
  'a click on a call site descends, a breadcrumb click and right-click go back'() {
    const b = makeBrowser(cgIds(), 'main', cgRead);
    const click = (x, y, button = 0) => browserEvent(b, ...[{ type: 'mouse', button: ['left', 'middle', 'right'][button], x, y, press: true }, renderBrowser(b, 60, 12, false)]);
    const site = renderBrowser(b, 60, 12, false).sites[0];

    click(site.x1, site.y);
    eq(b.stack.map(f => f.name).join(), 'main,mid');

    const inner = renderBrowser(b, 60, 12, false).sites[2];
    click(inner.x0, inner.y);
    eq(b.stack.map(f => f.name).join(), 'main,mid,helper');

    click(5, 5, 2);
    eq(b.stack.map(f => f.name).join(), 'main,mid');
    click(1, 1);
    eq(b.stack.map(f => f.name).join(), 'main');
  },
  'g opens a prompt, a name and enter open it, esc cancels'() {
    const b = makeBrowser(cgIds(), 'main', cgRead);
    const key = k => browserEvent(b, { type: 'key', key: k }, renderBrowser(b, 70, 12, false));

    key('g');
    for(const c of 'mid') key(c);
    assert(renderBrowser(b, 70, 12, false).lines.at(-1).includes('goto: mid'));
    key('backspace');
    key('d');
    key('enter');
    eq(b.stack.map(f => f.name).join(), 'main,mid');
    eq(b.prompt, null);

    key('/');
    for(const c of 'nothing') key(c);
    key('enter');
    assert(b.status.includes('nothing'));
    eq(b.stack.length, 2);

    key('g');
    key('x');
    key('esc');
    eq(b.prompt, null);
    eq(b.done, false);
  },
  'a file-scope variable opens as a frame, and a dependency on it is clickable'() {
    const src = 'static int counter = 0;\nstatic int tick(void) {\n  return ++counter;\n}\n';
    const b = makeBrowser(findIdentifiers(src, 'v.c'), 'tick', () => src.split('\n'));
    const lay = () => renderBrowser(b, 70, 12, false);

    eq(b.stack[0].sites.map(s => s.callee + (s.open ? '!' : '')).join(), 'counter!');
    browserEvent(b, { type: 'key', key: 'enter' }, lay());
    eq(b.stack.map(f => f.name).join(), 'tick,counter');
    eq(b.stack[1].lines.join(), 'static int counter = 0;');
    eq(b.stack[1].kind, 'data');
  },
  'o opens an outline pane of the file, w focuses it, enter opens a declaration'() {
    const b = makeBrowser(cgIds(), 'main', cgRead);
    const lay = () => renderBrowser(b, 100, 14, false);
    const key = k => browserEvent(b, { type: 'key', key: k }, lay());

    assert(lay().outline === null);
    key('o');
    const l = lay();
    assert(l.outline !== null);
    assert(l.lines[0].includes('│') && l.lines[0].includes('outline'));
    for(const n of ['leaf', 'mid', 'helper', 'main']) assert(l.lines.slice(1, 12).some(x => x.includes(n) && /\d$/.test(x.trimEnd())), n);
    eq(b.outline.items.map(x => x.name).join(), 'leaf,mid,helper,main');
    eq(b.outline.sel, 3);

    key('w');
    key('up');
    key('up');
    key('enter');
    eq(b.stack.map(f => f.name).join(), 'main,mid');
    eq(b.outline.focus, false);

    browserEvent(b, { type: 'mouse', button: 'left', x: lay().outline.x0 + 2, y: lay().outline.y0 + 2, press: true }, lay());
    eq(b.stack.at(-1).name, 'helper');

    key('o');
    eq(b.outline, null);
  },
  't opens a file tree, folded except the path of the current file, enter folds a directory or opens a file'() {
    const files = ['a/x.c', 'cg.c', 'lib/deep/y.c', 'lib/z.c'];
    const parsed = new Set(['cg.c']);
    const opened = [];
    const b = makeBrowser(cgIds(), 'main', cgRead, {
      files: () => files,
      parsed: f => parsed.has(f),
      openFile: f => {
        opened.push(f);
        parsed.add(f);
        return f == 'a/x.c' ? 'leaf' : null;
      },
    });
    const lay = () => renderBrowser(b, 100, 14, false);
    const key = k => browserEvent(b, { type: 'key', key: k }, lay());
    const rows = () => (lay(), b.tree.rows.map(r => '  '.repeat(r.depth) + r.name + (r.dir ? '/' : '')).join('|'));

    key('t');
    const l = lay();
    assert(l.outline !== null && l.outline.kind == 'files');
    assert(l.lines[0].includes('files  1 of 4 parsed'));
    eq(rows(), 'a/|cg.c|lib/');
    assert(l.lines.slice(1, 8).some(x => x.includes('● cg.c')));

    eq(b.tree.sel, 1);
    key('w');
    key('up');
    key('enter');
    eq(rows(), 'a/|  x.c|cg.c|lib/');
    key('down');
    key('enter');
    eq(opened.join(), 'a/x.c');
    eq(b.stack.map(f => f.name).join(), 'main,leaf');
    eq(b.tree.focus, false);

    key('w');
    key('down');
    key('down');
    key('down');
    key('right');
    eq(rows(), 'a/|  x.c|cg.c|lib/|  deep/|  z.c');
    key('left');
    eq(rows(), 'a/|  x.c|cg.c|lib/');
    key('down');
    key('enter');
    key('t');
    eq(b.tree, null);
  },
  's opens a layout pane of the struct in the frame, with padding rows, and enter opens a member type'() {
    const src = 'struct in { char c; int i; };\ntypedef struct pt { char a; struct in n; double d; } pt_t;\nunion u { int i; char c[9]; };\nint f(pt_t* p) { return p->a; }\n';
    const b = makeBrowser(findIdentifiers(src, 'ty.c'), 'pt_t', () => src.split('\n'));
    const lay = () => renderBrowser(b, 100, 14, false);
    const key = k => browserEvent(b, { type: 'key', key: k }, lay());
    const rows = () => (lay(), b.struct.rows.map(r => (r.f ? `${r.f.offset}+${r.f.size} ${r.f.name}` : `pad ${r.pad}`)).join('|'));

    eq(b.stack[0].kind, 'typedef');
    key('s');
    const l = lay();
    assert(l.outline.kind == 'layout');
    assert(l.lines[0].includes('struct pt  size 24'));
    eq(rows(), '0+1 a|pad 3|4+8 n|pad 4|16+8 d');
    assert(l.lines.slice(1, 8).some(x => x.includes('padding')));

    key('w');
    key('down');
    key('down');
    key('enter');
    eq(b.stack.map(f => f.name).join(), 'pt_t,in');
    eq(rows(), '0+1 c|pad 3|4+4 i');
    key('s');
    eq(b.struct, null);
    key('o');
    key('s');
    eq(b.outline, null);
  },
  'f opens a name search pane, typing filters, enter opens the match, esc clears then leaves the box'() {
    const b = makeBrowser(cgIds(), 'main', cgRead, { search: q => (q.length < 2 ? [] : ['leaf', 'mid', 'helper'].filter(n => n.includes(q))).map(name => ({ name, file: 'cg.c' })) });
    const lay = () => renderBrowser(b, 100, 14, false);
    const key = k => browserEvent(b, { type: 'key', key: k }, lay());
    const type = text => [...text].forEach(key);

    key('f');
    const l = lay();
    assert(l.outline.kind == 'find' && b.find.focus);
    assert(l.lines[0].includes('find '));
    assert(l.lines.some(x => x.includes('type two letters')));

    type('e');
    eq(b.find.rows.length, 0);
    type('l');
    eq(b.find.rows.map(r => r.name).join(), 'helper');
    key('backspace');
    key('backspace');
    type('el');
    assert(lay().lines.some(x => x.includes('helper  cg.c')));
    key('esc');
    eq(b.find.text, '');
    type('id');
    eq(b.find.rows.map(r => r.name).join(), 'mid');
    key('enter');
    eq(b.stack.map(f => f.name).join(), 'main,mid');
    eq(b.find.focus, false);
    eq(b.done, false);

    key('w');
    type('q');
    eq(b.find.text, 'idq');
    key('esc');
    key('esc');
    eq(b.find.focus, false);
    key('f');
    eq(b.find, null);
  },
  'the outline pane is skipped on a narrow screen and w without it says so'() {
    const b = makeBrowser(cgIds(), 'main', cgRead);
    browserEvent(b, { type: 'key', key: 'w' }, renderBrowser(b, 60, 12, false));
    assert(b.status.includes('outline'));
    browserEvent(b, { type: 'key', key: 'o' }, renderBrowser(b, 60, 12, false));
    eq(renderBrowser(b, 60, 12, false).outline, null);
  },
  'defines switch off #if branches: their lines are dim and their declarations are marked inactive'() {
    const src = '#ifdef WIN\nstatic int os(void) { return 1; }\n#else\nstatic int os(void) { return 2; }\n#endif\nint main(void) {\n  return os();\n}\n';
    const read = () => src.split('\n');
    const dim = frame => frame.off.map(r => r.from + '-' + r.to).join();
    const on = makeBrowser(findIdentifiers(src, 'o.c'), 'main', read, { defines: new Map([['WIN', '1']]) });
    const off = makeBrowser(findIdentifiers(src, 'o.c'), 'main', read, { defines: new Map() });
    const none = makeBrowser(findIdentifiers(src, 'o.c'), 'main', read);

    eq(dim(on.stack[0]), '4-4');
    eq(dim(off.stack[0]), '2-2');
    eq(none.stack[0].off.length, 0);
    eq(on.stack[0].inactive, false);

    browserEvent(on, { type: 'key', key: 'o' }, renderBrowser(on, 100, 14, false));
    const l = renderBrowser(on, 100, 14, false);
    assert(!l.lines.some(x => x.includes('inactive')));
    eq(on.outline.items.map(x => x.name + (x.off ? '!' : '')).join(), 'os,main');
    eq(on.outline.items.find(x => x.name == 'os').off, false);
  },
  'd opens the defines pane: space toggles a macro, enter edits its value, f filters, the code re-dims'() {
    const src = '#ifdef WIN\nstatic int os(void) {\n  return 1;\n}\n#endif\nint main(void) {\n  return 0;\n}\n';
    const configs = [{ name: 'WIN', uses: 3, files: 1, defined: 0 }, { name: 'GUARD_H', uses: 1, files: 1, defined: 1 }];
    const b = makeBrowser(findIdentifiers(src, 'o2.c'), 'main', () => src.split('\n'), { configs: () => configs });
    const lay = () => renderBrowser(b, 100, 14, false);
    const key = k => browserEvent(b, { type: 'key', key: k }, lay());

    key('d');
    eq(b.defs.items.map(x => x.name).join(), 'WIN');
    assert(lay().lines[0].includes('defines  never defined'));
    assert(lay().lines.some(l => l.includes('│WIN') && /3\s*$/.test(l)));
    eq(b.defines, null);

    key('w');
    key(' ');
    eq(b.defines.get('WIN'), '1');
    assert(lay().lines.some(l => /│WIN\s+=1 3/.test(l)));
    key(' ');
    eq(b.defines.has('WIN'), false);
    assert(lay().lines.some(l => /│WIN\s+- 3/.test(l)));

    key('enter');
    for(const c of '42') key(c);
    assert(lay().lines.some(l => l.includes('WIN = 42')));
    key('enter');
    eq(b.defines.get('WIN'), '42');
    eq(b.defs.edit, null);

    key('f');
    eq(b.defs.items.map(x => x.name).join(), 'WIN,GUARD_H');
    key('esc');
    eq(b.defs.focus, false);
    key('o');
    eq(b.defs, null);
    assert(b.outline !== null);
  },
  'a header the file includes decides its conditions, and the dim follows an edit of the header macro'() {
    const src = '#include "cfg.h"\n#if HAVE_Z\nstatic int z(void) {\n  return 1;\n}\n#endif\nint main(void) {\n  return 0;\n}\n';
    const files = { 'cfg.h': '#define HAVE_Z 1\n' };
    const include = name => (files[name] ? { file: name, text: files[name] } : null);
    const b = makeBrowser(findIdentifiers(src, 'inc.c'), 'z', () => src.split('\n'), { defines: new Map(), include });

    eq(b.stack[0].inactive, false);
    eq(b.stack[0].off.length, 0);

    const plain = makeBrowser(findIdentifiers(src, 'inc.c'), 'z', () => src.split('\n'), { defines: new Map() });
    plain.inactiveCache.clear();
    eq(plain.stack[0].inactive, true);
  },
  'the defines pane searches: / types a live filter, enter keeps it, esc clears it, f keeps it'() {
    const configs = [
      { name: 'HAVE_ZLIB', uses: 5, files: 2, defined: 0 },
      { name: 'HAVE_SSL', uses: 4, files: 2, defined: 0 },
      { name: 'ENABLE_TRACE', uses: 3, files: 1, defined: 0 },
      { name: 'GUARD_H', uses: 2, files: 1, defined: 1 },
    ];
    const b = makeBrowser(cgIds(), 'main', cgRead, { configs: () => configs });
    const lay = () => renderBrowser(b, 140, 14, false);
    const key = k => browserEvent(b, { type: 'key', key: k }, lay());
    const names = () => b.defs.items.map(x => x.name).join();

    key('d');
    key('w');
    eq(names(), 'HAVE_ZLIB,HAVE_SSL,ENABLE_TRACE');

    key('/');
    key('h');
    key('a');
    eq(names(), 'HAVE_ZLIB,HAVE_SSL');
    assert(lay().lines.some(l => l.includes('/ha')));
    key('V');
    key('e');
    key('_');
    key('s');
    eq(names(), 'HAVE_SSL');
    assert(lay().lines[0].includes('/haVe_s'));
    key('backspace');
    eq(names(), 'HAVE_ZLIB,HAVE_SSL');
    key('enter');
    eq(b.defs.search, false);
    eq(b.defs.query, 'haVe_');
    key('down');
    key(' ');
    eq(b.defines.has('HAVE_SSL'), true);

    key('f');
    eq(names(), 'HAVE_ZLIB,HAVE_SSL');
    key('f');

    key('esc');
    eq(b.defs.query, '');
    eq(b.defs.focus, true);
    eq(names(), 'HAVE_ZLIB,HAVE_SSL,ENABLE_TRACE');
    key('esc');
    eq(b.defs.focus, false);

    key('w');
    key('/');
    key('x');
    key('x');
    eq(names(), '');
    key('esc');
    eq(names(), 'HAVE_ZLIB,HAVE_SSL,ENABLE_TRACE');
  },
  'the defines pane saves and loads a define set through the io it is given'() {
    const src = '#ifdef WIN\nstatic int os(void) {\n  return 1;\n}\n#endif\nint main(void) {\n  return os();\n}\n';
    const disk = new Map([['set.txt', '# x\nWIN\nLEVEL=3\n']]);
    const io = { read: f => disk.get(f) ?? null, write: (f, t) => disk.set(f, t) };
    const b = makeBrowser(findIdentifiers(src, 'sl.c'), 'os', () => src.split('\n'), { defines: new Map(), io, defsFile: 'mine.txt', configs: () => [{ name: 'WIN', uses: 1, files: 1, defined: 0 }] });
    const lay = () => renderBrowser(b, 140, 14, false);
    const key = k => browserEvent(b, { type: 'key', key: k }, lay());
    const type = text => [...text].forEach(key);

    eq(b.stack[0].inactive, true);
    key('d');
    key('w');

    key('l');
    assert(lay().lines.some(l => l.includes('load mine.txt')));
    for(let i = 0; i < 'mine.txt'.length; i++) key('backspace');
    type('set.txt');
    key('enter');
    eq([...b.defines].join('|'), 'WIN,1|LEVEL,3');
    eq(b.stack[0].inactive, false);
    assert(b.status.includes('loaded 2 defines from set.txt'));
    eq(b.defsFile, 'set.txt');

    key(' ');
    key('s');
    for(let i = 0; i < 'set.txt'.length; i++) key('backspace');
    type('out.txt');
    key('enter');
    assert(b.status.includes('saved 1 defines to out.txt'));
    eq(disk.get('out.txt'), '# defines for extract-c.js --shell\nLEVEL=3\n');
    eq(b.stack[0].inactive, true);

    key('l');
    for(let i = 0; i < 'out.txt'.length; i++) key('backspace');
    type('missing.txt');
    key('enter');
    assert(b.status.includes('cannot read'));
    eq([...b.defines].join(), 'LEVEL,3');

    key('s');
    key('esc');
    eq(b.defs.file, null);
  },
  'p adds the macros a compiler predefines under the user set, and they stay out of saved files'() {
    const src = '#ifdef __linux__\nstatic int os(void) {\n  return 1;\n}\n#endif\nint main(void) {\n  return os();\n}\n';
    const disk = new Map();
    const base = new Map();
    const io = {
      read: f => disk.get(f) ?? null,
      write: (f, t) => disk.set(f, t),
      compiler: cc => {
        if(cc != 'gcc') return null;
        const m = new Map([['__linux__', '1'], ['__GNUC__', '12']]);
        for(const [n, v] of m) base.set(n, v);
        return m;
      },
    };
    const b = makeBrowser(findIdentifiers(src, 'cc.c'), 'os', () => src.split('\n'), { defines: new Map([['MINE', '5']]), io, base, configs: () => [] });
    const lay = () => renderBrowser(b, 140, 14, false);
    const key = k => browserEvent(b, { type: 'key', key: k }, lay());
    const type = text => [...text].forEach(key);

    eq(b.stack[0].inactive, true);
    key('d');
    key('w');
    key('p');
    assert(lay().lines.some(l => l.includes('compiler cc')));
    key('backspace');
    key('backspace');
    type('clang');
    key('enter');
    assert(b.status.includes('no predefined macros'));
    eq(b.stack[0].inactive, true);

    key('p');
    for(let i = 0; i < 'cc'.length; i++) key('backspace');
    type('gcc');
    key('enter');
    assert(b.status.includes('added 2 predefined macros of gcc'));
    eq(b.stack[0].inactive, false);
    eq(b.defines.get('MINE'), '5');
    eq(b.ccName, 'gcc');

    key('s');
    for(let i = 0; i < b.defsFile.length; i++) key('backspace');
    type('s.txt');
    key('enter');
    eq(disk.get('s.txt'), '# defines for extract-c.js --shell\nMINE=5\n');

    disk.set('l.txt', 'OTHER=1\n');
    key('l');
    for(let i = 0; i < 's.txt'.length; i++) key('backspace');
    type('l.txt');
    key('enter');
    eq([...b.defines].map(([n]) => n).join(), '__linux__,__GNUC__,OTHER');
    eq(b.stack[0].inactive, false);
  },
  'a name only the compiler knows opens once its background job is done'() {
    const src = 'int main(void) {\n  return 0;\n}\n';
    const ids = findIdentifiers(src, 'bg.c');
    let polls = 0,
      cancelled = 0;
    const compileStart = name => ({
      poll() {
        if(++polls < 3) return null;

        ids.set(name, findIdentifiers('int made(void) {\n  return 1;\n}\n', 'bg.c').get('made'));

        return { value: true };
      },
      cancel: () => cancelled++,
    });
    const b = makeBrowser(ids, 'main', () => src.split('\n'), { compileStart });
    const lay = () => renderBrowser(b, 100, 14, false);
    const key = k => browserEvent(b, { type: 'key', key: k }, lay());
    const ask = () => ['g', 'm', 'a', 'd', 'e', 'enter'].forEach(key);

    ask();
    eq(b.job.label, 'asking clang for made');
    eq(b.stack.length, 1);
    jobTick(b);
    eq(b.stack.length, 1);
    jobTick(b);
    eq(b.job, null);
    eq(b.stack.length, 2);

    polls = 0;
    ids.delete('made');
    b.stack.pop();
    ask();
    ask();
    eq(cancelled, 1);
  },
  'editing a define re-dims the open frames and the outline'() {
    const src = '#ifdef WIN\nstatic int os(void) {\n  return 1;\n}\n#endif\nint main(void) {\n  return os();\n}\n';
    const b = makeBrowser(findIdentifiers(src, 'o3.c'), 'os', () => src.split('\n'), { defines: new Map([['WIN', '1']]), configs: () => [{ name: 'WIN', uses: 1, files: 1, defined: 0 }] });
    const lay = () => renderBrowser(b, 100, 14, false);
    const key = k => browserEvent(b, { type: 'key', key: k }, lay());

    eq(b.stack[0].inactive, false);
    key('d');
    key('w');
    key(' ');
    eq(b.stack[0].inactive, true);
    assert(lay().lines.some(l => l.includes('inactive')));
    eq(b.stack[0].off.map(r => r.from + '-' + r.to).join(), '2-4');
  },
  'back keys and right-click at the root frame do not quit, q does'() {
    const b = makeBrowser(cgIds(), 'main', cgRead);
    const lay = () => renderBrowser(b, 70, 12, false);

    for(const k of ['backspace', 'esc', 'h', 'u']) browserEvent(b, { type: 'key', key: k }, lay());
    browserEvent(b, { type: 'mouse', button: 'right', x: 5, y: 5, press: true }, lay());
    eq(b.done, false);
    eq(b.stack.length, 1);
    browserEvent(b, { type: 'key', key: 'q' }, lay());
    assert(b.done);
  },
  'the g prompt completes names, tab picks, enter opens the pick'() {
    const names = ['mid', 'middle', 'minus'];
    const b = makeBrowser(cgIds(), 'main', cgRead, { complete: p => names.filter(n => p.length > 1 && n.startsWith(p)) });
    const key = k => browserEvent(b, { type: 'key', key: k }, renderBrowser(b, 70, 12, false));

    key('g');
    key('m');
    eq(b.prompt.matches.length, 0);
    key('i');
    eq(b.prompt.matches.join(), 'mid,middle,minus');
    assert(renderBrowser(b, 70, 12, false).lines.some(l => l.includes('  middle')));
    key('tab');
    key('tab');
    eq(b.prompt.pick, 1);
    key('shifttab');
    key('enter');
    eq(b.stack.map(f => f.name).join(), 'main,mid');
  },
  'c lists the callers, up and enter open one, a name without callers says so'() {
    const b = makeBrowser(cgIds(), 'leaf', cgRead);
    const key = k => browserEvent(b, { type: 'key', key: k }, renderBrowser(b, 70, 12, false));

    key('c');
    eq(b.list.items.join(), 'mid');
    assert(renderBrowser(b, 70, 12, false).lines.some(l => l.includes('▶ mid')));
    key('enter');
    eq(b.stack.map(f => f.name).join(), 'leaf,mid');

    const m = makeBrowser(cgIds(), 'main', cgRead);
    browserEvent(m, { type: 'key', key: 'c' }, renderBrowser(m, 70, 12, false));
    assert(m.status.includes('no callers'));
    eq(m.list, null);
  },
  'a browser asks callersOf and shows info when it is given them'() {
    const b = makeBrowser(cgIds(), 'mid', cgRead, { callersOf: n => ['x_' + n, 'y_' + n], info: () => '3 of 9 files parsed' });
    const key = k => browserEvent(b, { type: 'key', key: k }, renderBrowser(b, 90, 12, false));

    assert(renderBrowser(b, 90, 12, false).lines.some(l => l.includes('3 of 9 files parsed')));
    key('c');
    key('down');
    eq(b.list.items.join(), 'x_mid,y_mid');
    eq(b.list.sel, 1);
  },
  'a click beside a call site does nothing; keys select, descend and quit'() {
    const b = makeBrowser(cgIds(), 'mid', cgRead);
    const lay = () => renderBrowser(b, 60, 12, false);
    const key = k => browserEvent(b, { type: 'key', key: k }, lay());
    const s = lay().sites[0];

    browserEvent(b, { type: 'mouse', button: 'left', x: s.x1 + 2, y: s.y, press: true }, lay());
    eq(b.stack.length, 1);

    key('tab');
    key('tab');
    eq(b.stack[0].sel, 2);
    key('enter');
    eq(b.stack.at(-1).name, 'helper');
    key('esc');
    key('q');
    assert(b.done);
  },
  'renderBrowser() highlights call sites at the clicked columns'() {
    const b = makeBrowser(cgIds(), 'mid', cgRead);
    const { lines, sites } = renderBrowser(b, 60, 12, false);
    for(const s of sites) {
      const row = lines[s.y - 1];
      assert(/^(leaf|helper)$/.test(row.slice(s.x0 - 1, s.x1)), `${row.slice(s.x0 - 1, s.x1)} in ${row}`);
    }
  },
  'format() lays out an identifier with its declaration, prototype and reference'() {
    const ids = findIdentifiers(SHOW_SRC, 's.c');
    const out = format(ids.get('leaf'), { color: false, read });
    assert(out.includes('function leaf  static · 1 prototype · 1 reference'), out);
    assert(out.includes('declaration  s.c:2:12'), out);
    assert(out.includes('2 │ static int leaf(void) { return 1; }'), out);
    assert(out.includes('prototype    s.c:3:5'), out);
    assert(out.includes('reference    s.c:4:25  in main'), out);
  },
  'format() flags an unreferenced identifier'() {
    const ids = findIdentifiers('static int dead(void) { return 0; }\n', 'd.c');
    assert(format(ids.get('dead'), { color: false, read: () => ['static int dead(void) { return 0; }'] }).includes('✗ unreferenced'));
  },
  'format() lists struct fields with offset and size'() {
    const [s] = findTypes(SHOW_SRC, 's.c');
    const out = format({ ...s, file: 's.c' }, { color: false, read });
    assert(out.includes('struct S  size 16 · align 8'), out);
    assert(/\+8\s+8\s+char \*\s+b/.test(out), out);
  },
  'format() with color uses xterm-256 escapes, without it none'() {
    const [s] = findTypes(SHOW_SRC, 's.c');
    const rec = { ...s, file: 's.c' };
    assert(format(rec, { color: true, read }).includes('\x1b[38;5;'));
    assert(!format(rec, { color: false, read }).includes('\x1b'));
  },
  'format() reports an unreadable source file instead of throwing'() {
    const ids = findIdentifiers(SHOW_SRC, 'gone.c');
    assert(format(ids.get('main'), { color: false, read: () => null }).includes('cannot read gone.c'));
  },
  'show.filter limits format() by file, kind and name'() {
    const ids = findIdentifiers(SHOW_SRC, 's.c');
    const list = [...ids.values()].filter(e => e.declaration);
    const fmt = () => format(list, { color: false, read });
    const { filter } = show;

    try {
      filter.name = /^lea/;
      assert(fmt().includes('(1 of ') && fmt().includes('function leaf') && !fmt().includes('function main'), fmt());

      filter.name = null;
      filter.kind = new Set(['function']);
      assert(fmt().includes('function main') && !fmt().includes('struct S'), fmt());

      filter.file = /nomatch/;
      assert(fmt().includes('(0 of ') && !fmt().includes('■'), fmt());

      filter.file = /s\.c$/;
      assert(fmt().includes('function leaf'), fmt());
    } finally {
      filter.file = filter.kind = filter.name = null;
    }

    assert(!fmt().includes('filter'));
  },
  'showable() accepts records and arrays of them, nothing else'() {
    const ids = findIdentifiers(SHOW_SRC, 's.c');
    assert(showable(ids.get('leaf')));
    assert(showable(findDefines('#define A 1\n', 'a.h').map(d => ({ ...d, file: 'a.h' }))));
    assert(!showable({}) && !showable([]) && !showable('x') && !showable(null) && !showable(ids));
    assert(!showable([ids.get('leaf'), 1]));
  },
  'findDefines() tells object-like defines from function-like macros'() {
    const d = findDefines(DEFS, 'd.h');
    eq(d.map(x => `${x.kind} ${x.name}`).join(','), 'define CONST,macro MAX,macro LOG');
    eq(byName(d, 'CONST').value, '213');
  },
  'findDefines() reports macro params, variadic as "..." and joins continuations'() {
    const d = findDefines(DEFS, 'd.h');
    eq(byName(d, 'MAX').params.join(','), 'a,b');
    eq(byName(d, 'MAX').value, '((a) > (b) ? (a) : (b))');
    eq(byName(d, 'LOG').params.join(','), 'fmt,...');
    eq(byName(d, 'MAX').endLine, 3);
  },
  'findFunctions() finds every function by name'() {
    const funcs = findFunctions(FUNCS, 'f.c');
    eq(funcs.map(f => f.name).join(','), 'add,noop,main');
  },
  'findFunctions() ends a body at a column-1 brace, not a nested one'() {
    const [add] = findFunctions(FUNCS, 'f.c');
    const text = FUNCS.slice(add.start, add.end);
    assert(text.endsWith('return b;\n}'), text);
    assert(text.includes('return a + b;'));
  },
  'findFunctions() includes the leading comment and return type'() {
    const [add] = findFunctions(FUNCS, 'f.c');
    assert(FUNCS.slice(add.start, add.end).startsWith('/* adds */\nstatic int\nadd('));
  },
  'findFunctions() looks past attributes and qualifiers'() {
    for(const src of ['int f(void) __attribute__((unused)) { return 0; }', '__declspec(dllexport) int f(void) { return 0; }', 'int f() const { return 0; }'])
      eq(findFunctions(src, 'a.c').map(f => f.name).join(), 'f');
  },
  'findFunctions() gives the declaration without its comment'() {
    const src = '/* c */\nstatic int\nf(void) {\n  return 0;\n}\n';
    const [f] = findFunctions(src, 'a.c');

    eq(f.start, 0);
    eq(f.declStart, src.indexOf('static'));
    eq(f.nameStart, src.indexOf('f(void)'));
    eq(f.declStartLine, 2);
    eq(f.endLine, 5);
  },
  'findPrototypes() lists the top level name(...); declarations'() {
    const src = 'int g(int);\nstatic int h;\nint f(void) { return 0; }\nint k(void);\n';
    const ps = findPrototypes(src, 'p.c');

    eq(ps.map(p => p.name).join(), 'g,k');
    const [g, k] = ps;
    eq(g.start, g.declStart);
    eq(g.declStart, src.indexOf('int g'));
    eq(g.nameStart, src.indexOf('g('));
    eq(g.end, src.indexOf(';', src.indexOf('g(')) + 1);
    eq(k.declStartLine, 4);
  },
  'renderBrowser() keeps the pane border in place next to wide characters'() {
    const src = 'int f(void) {\n  /* 漢字漢字 */\n  return 0; /* 漢字漢字漢字漢字漢字漢字漢字漢字漢字漢字 */\n}\n',
      b = makeBrowser(findIdentifiers(src, 'w.c'), 'f', () => src.split('\n'));
    browserEvent(b, { type: 'key', key: 'o' }, renderBrowser(b, 70, 12, false));
    const { lines, outline } = renderBrowser(b, 70, 12, false);
    for(const line of lines.slice(0, outline.h + 1)) eq(stringWidth(line.slice(0, line.lastIndexOf('│'))), outline.x0 - 2);
  },
  'renderBrowser() puts the click area of a call after wide characters on its name'() {
    const src = 'void g(void) {}\nvoid f(void) {\n  /* 漢字 */ g();\n\t/* 😀😀 */ g();\n}\n',
      b = makeBrowser(findIdentifiers(src, 'x.c'), 'f', () => src.split('\n'));
    const { lines, sites } = renderBrowser(b, 70, 12, false);
    eq(sites.length, 2);
    for(const { x0, y } of sites) eq(x0, stringWidth(lines[y - 1].slice(0, lines[y - 1].indexOf('g('))) + 1);
  },
  'findFunctions() reports the line of the name'() {
    eq(findFunctions(FUNCS, 'f.c')[1].line, 12);
  },
  'findFunctions() ignores prototypes and struct initializers'() {
    eq(findFunctions('int f(int);\nstruct s v = { 1 };\n', 'f.c').length, 0);
  },
  'findTypes() lays out a plain struct'() {
    const t = byName(findTypes('struct p { char c; int i; double d; };', 't.c'), 'p');
    eq(t.type, 'struct');
    eq(t.size, 16);
    eq(t.align, 8);
    eq(JSON.stringify(layoutOf(t)), JSON.stringify([['c', 0, 1], ['i', 4, 4], ['d', 8, 8]]));
  },
  'findTypes() splits comma-separated declarators'() {
    const t = byName(findTypes('struct p { int x, y; };', 't.c'), 'p');
    eq(JSON.stringify(layoutOf(t)), JSON.stringify([['x', 0, 4], ['y', 4, 4]]));
  },
  'findTypes() sizes pointers, arrays and function pointers'() {
    const t = byName(findTypes('struct s { char n[10]; char* p; int (*cb)(void*); };', 't.c'), 's');
    eq(JSON.stringify(layoutOf(t)), JSON.stringify([['n', 0, 10], ['p', 16, 8], ['cb', 24, 8]]));
    eq(t.fields[0].type, 'char[10]');
    eq(t.fields[1].type, 'char *');
  },
  'findTypes() lays out unions at offset 0'() {
    const u = byName(findTypes('union u { char c; double d; };', 't.c'), 'u');
    eq(u.size, 8);
    eq(JSON.stringify(layoutOf(u)), JSON.stringify([['c', 0, 1], ['d', 0, 8]]));
  },
  'findTypes() lays out anonymous nested unions'() {
    const t = byName(findTypes('struct s { char a; union { int i; float f; } u; };', 't.c'), 's');
    eq(t.size, 8);
    eq(t.fields[1].offset, 4);
    eq(t.fields[1].fields.length, 2);
  },
  'findTypes() resolves typedefs and earlier structs'() {
    const list = findTypes('typedef unsigned int u32;\nstruct p { u32 a; };\nstruct q { char c; struct p p; };', 't.c');
    eq(byName(list, 'u32').type, 'typedef');
    eq(byName(list, 'u32').size, 4);
    eq(byName(list, 'q').size, 8);
    eq(byName(list, 'q').fields[1].offset, 4);
  },
  'findTypes() names anonymous typedef structs and emits pointer typedefs'() {
    const list = findTypes('typedef struct { int a; } rec_t, *rec_p;', 't.c');
    eq(byName(list, 'rec_t').type, 'struct');
    eq(byName(list, 'rec_p').type, 'typedef');
    eq(byName(list, 'rec_p').size, 8);
    eq(byName(list, 'rec_p').target, 'struct rec_t *');
  },
  'findTypes() handles enums'() {
    const e = byName(findTypes('enum color { RED, GREEN };', 't.c'), 'color');
    eq(e.type, 'enum');
    eq(e.size, 4);
    eq(e.fields.map(f => f.name).join(','), 'RED,GREEN');
  },
  'findTypes() handles using aliases'() {
    const a = byName(findTypes('struct p { int x; };\nusing P = struct p*;', 't.cpp'), 'P');
    eq(a.type, 'typedef');
    eq(a.size, 8);
  },
  'findTypes() handles classes: access specifiers, methods, static members'() {
    const c = byName(findTypes('class C : public B {\npublic:\n  int a;\n  void m(int x) { return; }\n  static int s;\n  long l;\n};', 't.cpp'), 'C');
    eq(c.type, 'class');
    eq(c.methods.map(m => m.name).join(','), 'm');
    eq(JSON.stringify(layoutOf(c)), JSON.stringify([['a', 0, 4], ['l', 8, 8]]));
  },
  'findTypes() packs bitfields like GCC'() {
    const t = byName(findTypes('struct bf { char a; unsigned x : 3; unsigned y : 6; int : 0; char z; unsigned long w : 40; int last; };', 't.c'), 'bf');
    eq(t.size, 24);
    const f = n => t.fields.find(x => x.name == n);
    eq(f('x').offset, 1);
    eq(f('x').bitOffset, 0);
    eq(f('y').bitOffset, 3);
    eq(f('y').bits, 6);
    eq(f('z').offset, 4);
    eq(f('w').offset, 8);
    eq(f('last').offset, 16);
  },
  'findTypes() leaves sizes null for unknown types instead of guessing'() {
    const t = byName(findTypes('struct s { char a; mystery_t m; int b; };', 't.c'), 's');
    eq(t.size, null);
    eq(t.fields[0].offset, 0);
    eq(t.fields[2].offset, null);
  },
  'findTypes() ignores forward declarations, variables and function definitions'() {
    eq(findTypes('struct fwd;\nstruct s v;\nstruct s* f(void) { return 0; }\n', 't.c').length, 0);
  },
  'findIdentifiers() separates declaration, prototype and references'() {
    const ids = findIdentifiers(
      `typedef struct Foo { int a; Bar* b; } Foo;
enum E { E_A, E_B = E_A + 1 };
extern int counter;
int global = DEFAULT + 1;
int add(int a, int b);
static int helper(Foo* f) { return f->a; }
int add(int a, int b) {
  int tmp = helper(0);
  for(int i = 0; i < n; i++) { tmp += global; }
  counter++;
  return tmp + b;
}
`,
      't.c',
    );
    const kind = n => ids.get(n).declaration?.kind;

    eq(kind('Foo'), 'typedef');
    eq(kind('E_B'), 'enumerator');
    eq(kind('global'), 'data');
    eq(kind('add'), 'function');
    eq(kind('helper'), 'function');
    assert(ids.get('helper').declaration.static);
    eq(ids.get('add').prototype.length, 1);
    eq(ids.get('counter').declaration, null);
    eq(ids.get('counter').prototype.length, 1);
    eq(ids.get('helper').references.map(r => r.in).join(), 'add');
    eq(ids.get('E_A').references.length, 1);
    eq(ids.get('Bar').declaration, null);
    eq(ids.get('global').declaration.column, 5);
    eq(ids.get('helper').declaration.column, 12);
    eq(ids.get('DEFAULT').references[0].column, 14);
    eq(ids.get('DEFAULT').references.length, 1);
  },
  'findIdentifiers() lets locals and parameters shadow globals, and skips member names'() {
    const ids = findIdentifiers('int x;\nint f(int y) { int x = y; return p->y + x; }\n', 't.c');
    eq(ids.get('x').references.length, 0);
    assert(!ids.has('y'));
  },
  'findIdentifiers() tolerates malformed input'() {
    findIdentifiers('int f( { ((( int x = ;;; } } struct { enum', 't.c');
    findIdentifiers('', 't.c');
  },
  'findIdentifiers() accumulates across files'() {
    const ids = findIdentifiers('int g(void);\n', 'a.h');
    findIdentifiers('int g(void) { return 0; }\nint h(void) { return g(); }\n', 'b.c', ids);
    eq(ids.get('g').prototype[0].file, 'a.h');
    eq(ids.get('g').declaration.file, 'b.c');
    eq(ids.get('g').references[0].file, 'b.c');
  },
  'findIdentifiers() records macros, their parameters and body references'() {
    const ids = findIdentifiers(
      `#define MIN(a, b) ((a) < (b) ? (a) : (b))
#define LONG(x) \\
  helper(x) + \\
  OTHER
#  define SPACED 1 /* note */
#ifdef FEATURE
#endif
#if defined(A) && B > 1
#endif
#include <stdio.h>
`,
      't.c',
    );
    eq(ids.get('MIN').declaration.kind, 'macro');
    eq(ids.get('LONG').declaration.line, 2);
    eq(ids.get('SPACED').declaration.kind, 'macro');
    assert(!ids.has('a'));
    eq(ids.get('helper').references[0].line, 3);
    eq(ids.get('OTHER').references[0].line, 4);
    eq(ids.get('helper').references[0].in, 'LONG');
    for(const n of ['FEATURE', 'A', 'B']) eq(ids.get(n).references.length, 1);
    assert(!ids.has('defined') && !ids.has('stdio'));
  },
  'findIdentifiers() recognises labels and goto targets'() {
    const ids = findIdentifiers('int f(void) {\n  if(x) goto l_error;\n  return 0;\nl_error:\n  return -1;\n}\n', 't.c');
    eq(ids.get('l_error').declaration.kind, 'label');
    eq(ids.get('l_error').declaration.in, 'f');
    eq(ids.get('l_error').references.length, 1);
  },
  'findIdentifiers() declares struct tags, forward declarations and members'() {
    const ids = findIdentifiers('struct fwd;\nstruct node { int value; struct node* next; };\ntypedef struct node Node;\nstruct fwd* p;\n', 't.c');
    eq(ids.get('fwd').prototype.length, 1);
    eq(ids.get('node').declaration.kind, 'struct');
    eq(ids.get('node.value').declaration.kind, 'field');
    assert(!ids.has('value'));
    eq(ids.get('Node').declaration.kind, 'typedef');
  },
  'findIdentifiers() names fields <parent>.<field>'() {
    const ids = findIdentifiers('struct node { int v; union { int i; float f; }; struct Inner { int x; } inner; };\ntypedef struct { int a; } Anon;\nstruct { int g; } glob;\n', 't.c');
    const fields = [...ids.keys()].filter(n => ids.get(n).declaration?.kind == 'field').sort();
    eq(fields.join(), 'Anon.a,Inner.x,glob.g,node.f,node.i,node.inner,node.v');
  },
  'findIdentifiers() and findTypes() record character offsets for ranges'() {
    const src = '#define M(a) a\nstruct s { int a; };\nint f(int x) {\n  return M(x);\n}\n';
    const ids = findIdentifiers(src, 't.c');
    const at = p => src.slice(p.offset, p.end);
    eq(at(ids.get('M').declaration), 'M');
    eq(at(ids.get('f').declaration), 'f');
    eq(at(ids.get('M').references[0]), 'M');

    const t = byName(findTypes(src, 't.c'), 's');
    eq(src.slice(t.offset, t.end), 'struct s { int a; }');
  },
  'findIdentifiers() and findTypes() record the end line and column'() {
    const src = 'struct s {\n  int a;\n};\nint f;\n';
    const t = byName(findTypes(src, 't.c'), 's');
    eq([t.line, t.column, t.endLine, t.endColumn].join(), '1,1,3,2');

    const f = findIdentifiers(src, 't.c').get('f').declaration;
    eq([f.line, f.column, f.endLine, f.endColumn].join(), '4,5,4,6');
  },
  'findIdentifiers() skips annotation macros after a prototype'() {
    const ids = findIdentifiers('int trace(int a, const char* fmt, ...) FORMAT_STRING(2, 3);\n', 't.c');
    eq(ids.get('trace').prototype.length, 1);
    assert(!ids.get('FORMAT_STRING')?.prototype.length);
  },
  'findIdentifiers() handles annotation macros, initializer braces and stray tokens'() {
    const ids = findIdentifiers('void FORMAT(2, 3) trace(int a, const char* fmt, ...) { Rule r = {a, 1}, *prev; prev = &r; }\n/ int after(void) { return 0; }\nint m = 0b11u;\n', 't.c');
    eq(ids.get('trace').declaration.kind, 'function');
    assert(!ids.has('prev') && !ids.has('fmt') && !ids.has('b11u'));
    eq(ids.get('after').declaration.kind, 'function');
  },
  'classifyStatement() tells declarations from expressions'() {
    eq(classifyStatement('int f(int a) { return a; }'), 'function');
    eq(classifyStatement('ChildProcess* f(JSValueConst v);'), 'prototype');
    eq(classifyStatement('extern int counter;'), 'prototype');
    eq(classifyStatement('static int table[4] = { 1, 2 };'), 'data');
    eq(classifyStatement('Foo* p = NULL;'), 'data');
    eq(classifyStatement('typedef unsigned long ulong_t;'), 'typedef');
    eq(classifyStatement('typedef int (*cb_t)(int);'), 'typedef');
    eq(classifyStatement('struct S { int a; };'), 'type');
    eq(classifyStatement('x = y + 1;'), 'other');
    eq(classifyStatement('foo(a, b);'), 'other');
    eq(classifyStatement('return a * b;'), 'other');
  },
  'unimplemented() flags header prototypes no .c file defines'() {
    const dir = mkdtempSync((getenv('TMPDIR') ?? '/tmp') + '/extract-c-');
    writeFileSync(dir + '/x.h', 'struct s;\nextern int data;\nint have(int);\nint gone(int);\n#define mac(a) a\nint mac(int);\nstatic inline int inl(void) { return 0; }\nint inl(void);\n');
    writeFileSync(dir + '/x.c', 'int have(int a) { return a; }\n');
    try {
      eq(unimplemented(scan([dir + '/x.h', dir + '/x.c']), dir + '/x.h').map(m => m.name).join(), 'gone');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  'unusedFunctions() keeps same-named statics apart'() {
    const dir = mkdtempSync((getenv('TMPDIR') ?? '/tmp') + '/extract-c-');
    writeFileSync(dir + '/p.c', 'static int h(void) { return 1; }\nint main(void) { return h(); }\n');
    writeFileSync(dir + '/q.c', 'static int h(void) { return 2; }\n');
    try {
      eq(unusedFunctions(scan([dir + '/p.c', dir + '/q.c'])).map(m => m.file.slice(dir.length + 1) + ':' + m.name).join(), 'q.c:h');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  'unusedFunctions() lists functions nothing references, recursion excluded'() {
    const dir = mkdtempSync((getenv('TMPDIR') ?? '/tmp') + '/extract-c-');
    writeFileSync(dir + '/a.c', 'int used(void) { return 1; }\nint rec(int n) { return rec(n - 1); }\nint main(void) { return used(); }\n');
    try {
      eq(unusedFunctions(scan([dir + '/a.c'])).map(m => m.name).join(), 'rec');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },

  'placed() shapes a position, endPos() gives the end of an offset'() {
    const out = placed({ name: 'f', line: 2, column: 1, offset: 3, end: 9, ...endPos('ab\ncdefghij', 9) }, 'x.c', LOC_MODES);

    eq(out.loc.file, 'x.c');
    eq(out.start, 'x.c:2:1');
    eq(out.end, 'x.c:2:7');
    eq(out[SRC].offset, 3);
    eq(out.range.end, 9);
  },

  'fileInfo() caches per read function'() {
    const one = () => ['int a(void) { return 1; }'],
      two = () => ['int b(void) { return 2; }'];

    eq(fileInfo(one, 'same.c').funcs[0].name, 'a');
    eq(fileInfo(two, 'same.c').funcs[0].name, 'b');
    eq(fileInfo(one, 'same.c'), fileInfo(one, 'same.c'));
    eq(fileInfo(() => null, 'same.c'), null);
  },

  'recordInfo() gives the body lines of a function, a struct and a macro'() {
    const text = 'struct s {\n  int x;\n};\n#define M(a) \\\n  (a)\nint f(void) {\n  return M(1);\n}\n';
    const ids = findIdentifiers(text, 'r.c');
    const read = () => text.split('\n');
    const range = n => Object.values(describeRecord(ids, n, read).range).join('-');

    eq(range('s'), '1-3');
    eq(range('M'), '4-5');
    eq(range('f'), '6-8');
    eq(bodyRange(fileInfo(read, 'r.c'), 'f', { kind: 'function', line: 6 }).to, 8);
  },
});
