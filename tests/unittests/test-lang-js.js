import { assert, eq, tests } from '../../lib/tinytest.js';
import { findFunctions, findIdentifiers, lex, unusedFunctions } from '../../lib/lang/js.js';
import { index, scan, scanExternal } from '../../lib/lang/js/estree.js';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { unreachable } from '../../lib/lang/graph.js';
import { getenv } from 'std';

const SRC = `import { a as b, c } from 'm';
const k = 1, f = x => x + k + b;
export function g(p) { const k = 2; return p + k + h(c) + other; }
function h(v) { return v * f(1); }
export const o = { m() { return k; }, k: 1, shorthand };
class K extends Base { static s = k; get gg() { return h; } meth(q) { return q + o.k; } }
function dead() { return dead(); }
export default K;
`;

const refs = (ids, name) => (ids.get(name)?.references ?? []).map(r => r.in ?? '_').join();
const kinds = ids => [...ids.values()].filter(e => e.declaration).map(e => `${e.name}:${e.declaration.kind}${e.declaration.exported ? '!' : ''}`).sort().join(' ');
const KINDS = 'K:class! b:import c:import dead:function f:function g:function! h:function k:data o:data!';

// the same checks run on both backends
function check(ids) {
  eq(kinds(ids), KINDS);
  eq(ids.get('b').declaration.module, 'm');
  eq(ids.get('b').declaration.imported, 'a');
  eq(refs(ids, 'k'), 'f,o,K');
  eq(refs(ids, 'h'), 'g,K');
  eq(refs(ids, 'f'), 'h');
  eq(refs(ids, 'shorthand'), 'o');
  eq(refs(ids, 'other'), 'g');
  eq(refs(ids, 'p'), '');
  eq(refs(ids, 'dead'), 'dead');
  eq(unreachable(ids).map(e => e.name).filter(n => n == 'dead' || n == 'h' || n == 'g').join(), 'dead');
}

function parser() {
  const path = getenv('MERIYAH');

  return path ? import(path).then(m => src => m.parseModule(src, { next: true, ranges: true, loc: true })) : null;
}

tests({
  'offsets after astral characters are string indices'() {
    const fn = "function f() { return '\u{1f600}'; }",
      src = '// \u{1f600}\u{1f600}\n' + fn + '\n';
    const [r] = findFunctions(src, 'a.js'),
      { offset, end } = findIdentifiers(src, 'a.js').get('f').declaration;

    eq(src.slice(r.start, r.end), fn);
    eq(src.slice(offset, end), 'f');
  },
  'findIdentifiers() declares kinds, imports and exports'() {
    check(findIdentifiers(SRC, 'x.js'));
  },
  'findIdentifiers() leaves out keys, members and shadowed names'() {
    const ids = findIdentifiers(SRC, 'x.js');
    eq(ids.get('k').references.length, 3);
    eq(refs(ids, 'o'), 'K');
    assert(!ids.has('s') && !ids.has('gg') && !ids.has('m'));
  },
  'findFunctions() lists function declarations and arrows'() {
    eq(findFunctions(SRC, 'x.js').map(f => f.name).join(), 'f,g,h,dead');
  },
  'unusedFunctions() skips exports and calls to itself'() {
    eq(unusedFunctions(findIdentifiers(SRC, 'x.js')).map(f => f.name).join(), 'dead');
  },
  'lex() joins identifiers that start with true or false'() {
    eq(lex('truecolor = falsey', 'x.js').map(t => t.lexeme).join(' '), 'truecolor = falsey');
  },
  'a template literal holds uses'() {
    eq(refs(findIdentifiers('function h() {}\nconst t = `a ${h()} b`;\n', 'x.js'), 'h'), 't');
  },
  'a contextual word is a name where a name fits'() {
    const ids = findIdentifiers('const from = 1, of = 2;\nfunction f() { return from + of; }\n', 'x.js');
    eq(refs(ids, 'from'), 'f');
    eq(refs(ids, 'of'), 'f');
  },
  'estree scan() falls back to the lexer when the parser rejects a file'() {
    const dir = mkdtempSync((getenv('TMPDIR') ?? '/tmp') + '/lang-js-');
    writeFileSync(dir + '/a.js', SRC);
    try {
      check(scan([dir + '/a.js'], { parse: () => { throw new Error('no'); } }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  async 'index() gives the same records from an ESTree'() {
    const parse = await parser();
    if(!parse) return;
    check(index(parse(SRC), { file: 'x.js' }));
  },
  async 'both backends agree on position, kind and owner'() {
    const parse = await parser();
    if(!parse) return;

    const flat = ids => [...ids.values()].flatMap(e => [...(e.declaration ? [`d ${e.name} ${e.declaration.kind} ${e.declaration.line}:${e.declaration.column}`] : []), ...e.references.map(r => `r ${e.name} ${r.line}:${r.column} ${r.in ?? '_'}`)]).sort();
    eq(flat(findIdentifiers(SRC, 'x.js')).join('\n'), flat(index(parse(SRC), { file: 'x.js' })).join('\n'));
  },
  'scanExternal() reads the JSON of acorn, meriyah and seafox run in another runtime'() {
    const dir = getenv('ESTREE_PARSERS');
    if(!dir) return;

    const tmp = mkdtempSync((getenv('TMPDIR') ?? '/tmp') + '/lang-js-');
    const flat = ids => [...ids.values()].flatMap(e => [...(e.declaration ? [`d ${e.name} ${e.declaration.kind} ${e.declaration.line}:${e.declaration.column}`] : []), ...e.references.map(r => `r ${e.name} ${r.line}:${r.column} ${r.in ?? '_'}`)]).sort();

    writeFileSync(tmp + '/a.js', SRC);
    try {
      for(const parser of ['acorn', 'meriyah', 'seafox']) {
        const ids = scanExternal([tmp + '/a.js'], { parser, runtime: getenv('ESTREE_RUNTIME') ?? 'node', cwd: dir });
        check(ids);
        eq(flat(ids).join('\n'), flat(findIdentifiers(SRC, tmp + '/a.js')).join('\n'));
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  },
  'a member name after ?. is not a use in any of the three parsers'() {
    const dir = getenv('ESTREE_PARSERS');
    if(!dir) return;

    const src = 'function t(o, x, y) { return o?.name.size(1)?.[x]?.(y).tail; }\nfunction u() { return t(); }\n';
    const tmp = mkdtempSync((getenv('TMPDIR') ?? '/tmp') + '/lang-js-');

    writeFileSync(tmp + '/a.js', src);
    try {
      for(const parser of ['acorn', 'meriyah', 'seafox']) {
        const ids = scanExternal([tmp + '/a.js'], { parser, runtime: getenv('ESTREE_RUNTIME') ?? 'node', cwd: dir });
        eq([...ids.keys()].sort().join(), 't,u', parser);
        eq(refs(ids, 't'), 'u');
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  },
});
