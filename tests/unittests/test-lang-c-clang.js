import { assert, eq, tests } from '../../lib/tinytest.js';
import { scan as lexScan } from '../../lib/lang/c.js';
import { dump, functions, scan, types } from '../../lib/lang/c/clang.js';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as std from 'std';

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

const haveClang = spawnSync('sh', ['-c', 'command -v clang >/dev/null']).status == 0;
const brief = ids => [...ids.values()].filter(e => e.declaration || e.prototype.length).map(e => `${e.name}:${e.declaration?.kind ?? '-'}@${e.declaration?.line ?? '-'}:p${e.prototype.length}:${e.references.map(r => r.in ?? '_').join()}`);

function withSource(fn) {
  const dir = fs.mkdtempSync((std.getenv('TMPDIR') ?? '/tmp') + '/lang-clang-');
  fs.writeFileSync(dir + '/p.c', SRC);
  try {
    return fn(dir + '/p.c');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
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
});
