import { assert, eq, tests } from '../../lib/tinytest.js';
import { scan as lexScan } from '../../lib/lang/c.js';
import { dump, functions, memberReferences, prune, redeclarations, references, scan, types, unusedTypes } from '../../lib/lang/c/clang.js';
import { spawnSync } from 'child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { getenv } from 'std';

const SRC = `struct pt { int x; int y; };
typedef struct pt pt_t;
enum color { RED, GREEN };
int g = 3;
int add(int a, int b);
static int twice(int v) { return add(v, v) + g; }
int main(void) {
  pt_t p = { 1, 2 };
  enum color c = RED;
  return twice(p.x) + c;
}
`;

const SRC2 = `struct pt { int x; int y; };
struct unused_s { int a; };
struct node { struct node* next; int v; };
typedef struct { int w; } anon_t;
typedef struct pt pt_t;
int add(int a, int b);
int add(int a, int b) { return a + b; }
int main(void) {
  struct pt p = { 1, 2 };
  pt_t* q = &p;
  anon_t z;
  struct node n;
  z.w = 1; n.v = 2;
  return add(p.x, q->y);
}
`;

const node = (name, loc, extra = {}) => ({ kind: 'FunctionDecl', name, loc, ...extra });

const haveClang = spawnSync('sh', ['-c', 'command -v clang >/dev/null']).status == 0;
const brief = ids => [...ids.values()].filter(e => e.declaration || e.prototype.length).map(e => `${e.name}:${e.declaration?.kind ?? '-'}@${e.declaration?.line ?? '-'}:p${e.prototype.length}:${e.references.map(r => r.in ?? '_').join()}`);

function withSource(fn, text = SRC) {
  const dir = mkdtempSync((getenv('TMPDIR') ?? '/tmp') + '/lang-clang-');
  writeFileSync(dir + '/p.c', text);
  try {
    return fn(dir + '/p.c');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

tests({
  'scan() finds what the lexer backend finds'() {
    if(!haveClang) return;
    withSource(f => {
      const keep = n => !/^(pt|pt_t|color)$/.test(n.split(':')[0]);
      eq(brief(scan([f])).filter(keep).sort().join(' '), brief(lexScan([f])).filter(keep).filter(s => !s.startsWith('pt.')).sort().join(' '));
    });
  },
  'scan() marks a function without a body as prototype and a static function'() {
    if(!haveClang) return;
    withSource(f => {
      const ids = scan([f]);
      eq(ids.get('add').prototype.length, 1);
      eq(ids.get('add').declaration, null);
      eq(ids.get('twice').declaration.static, true);
      eq(ids.get('g').references[0].in, 'twice');
    });
  },
  'scan() positions are string indices after non-ASCII text'() {
    if(!haveClang) return;
    const text = '/* \u00e9\u20ac\u{1f600} */\n/* \u00e9\u{1f600} */ int f(void) { return 0; }\nint g(void) { return /* \u00e9 */ f(); }\n';

    withSource(file => {
      const pick = p => [p.line, p.column, p.offset, p.end, p.endColumn].join();
      const of = ids => [ids.get('f').declaration, ids.get('g').declaration, ids.get('f').references[0]].map(pick);
      const got = scan([file]);

      eq(of(got).join(' '), of(lexScan([file])).join(' '));
      eq(text.slice(got.get('f').declaration.offset, got.get('f').declaration.end), 'f');
    }, text);
  },
  'types() lists struct, typedef and enum'() {
    if(!haveClang) return;
    withSource(f => {
      const t = types(dump(f), { include: file => file == f });
      eq(t.map(r => r.kind + ':' + r.name).join(), 'struct:pt,typedef:pt_t,enum:color');
      eq(t[0].fields.map(x => x.name + ':' + x.type).join(), 'x:int,y:int');
    });
  },
  'functions() lists signatures with parameters and body flag'() {
    if(!haveClang) return;
    withSource(f => {
      const fns = functions(dump(f), { include: file => file == f });
      eq(fns.map(x => x.name + ':' + x.returnType + ':' + x.params.map(a => a.type + ' ' + a.name).join('|') + ':' + x.body + ':' + x.line).join(' '), 'add:int:int a|int b:false:5 twice:int:int v:true:6 main:int::true:7');
      eq(fns[1].static, true);
    });
  },
  'references() finds the uses of an id'() {
    if(!haveClang) return;
    withSource(f => {
      const ast = dump(f);
      const add = functions(ast, { include: file => file == f }).find(x => x.name == 'add' && x.body);
      eq(references(ast, add.id).map(r => r.property + '@' + r.line).join(), 'referencedDecl@14');
    }, SRC2);
  },
  'redeclarations() follows previousDecl, newest first'() {
    if(!haveClang) return;
    withSource(f => {
      const ast = dump(f);
      const add = functions(ast, { include: file => file == f }).find(x => x.name == 'add' && x.body);
      eq(redeclarations(ast, add.id).length, 2);
      eq(redeclarations(ast, add.id)[0], add.node);
    }, SRC2);
  },
  'memberReferences() resolves a field through tag and typedef names'() {
    if(!haveClang) return;
    withSource(f => {
      const ast = dump(f);
      eq(memberReferences(ast, 'pt', 'x').map(r => r.line + ':' + r.column).join(), '14:14');
      eq(memberReferences(ast, 'pt_t', 'y').length, 1);
      eq(memberReferences(ast, 'anon_t', 'w').length, 1);
      eq(memberReferences(ast, 'node', 'v').length, 1);
      eq(memberReferences(ast, 'pt', 'nope').length, 0);
      eq(memberReferences(ast, 'nope', 'x').length, 0);
    }, SRC2);
  },
  'unusedTypes() leaves out a type used as a type string or by id'() {
    if(!haveClang) return;
    withSource(f => {
      eq(unusedTypes(dump(f), { include: file => file == f }).map(r => r.kind + ':' + r.name).join(), 'struct:unused_s');
    }, SRC2);
  },
  'dump() throws when clang prints no AST'() {
    if(!haveClang) return;
    let msg = '';
    try {
      dump('/nonexistent/none.c');
    } catch(e) {
      msg = String(e.message);
    }
    assert(msg.includes('none.c'));
  },
  'prune() keeps a header declaration of the first unit only and fills in file and line'() {
    const seen = new Set(),
      unit = file => ({
        inner: [node('h', { offset: 5, file: '/p/x.h', line: 1, col: 1 }), node('i', { offset: 30, col: 1 }), node(file, { offset: 0, file: `/p/${file}.c`, line: 1, col: 1 })],
      });

    eq(prune(unit('a'), { seen }).inner.map(n => n.name).join(), 'h,i,a');

    const b = prune(unit('b'), { seen });

    eq(b.inner.map(n => n.name).join(), 'b');
    eq(b.inner[0].loc.file, '/p/b.c');
    eq(prune(unit('c'), { include: f => f.endsWith('.h') }).inner.map(n => `${n.name}:${n.loc.file}:${n.loc.line}`).join(), 'h:/p/x.h:1,i:/p/x.h:1');
  },
});
