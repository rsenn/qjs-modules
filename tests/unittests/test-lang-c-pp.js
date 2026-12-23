import { eq, assert, tests } from '../../lib/tinytest.js';
import { findDirectives, findIdentifiers, macros, unusedFunctions } from '../../lib/lang/c.js';

const SRC = `#include <stdio.h>
#ifdef WIN32
#define SEP '\\\\'
static int only_win(void) { return 1; }
#elif defined(POSIX) && X > 1
#define SEP '/'
static int only_posix(void) { return 2; }
#else
#define SEP 0
#endif
#define MAX(a, b) ((a) > (b) ? (a) : (b)) + LIM
#undef LIM
#if 0
int dead_branch(void) { return only_else(); }
#else
int only_else(void) { return SEP; }
#endif
int main(void) { return MAX(1, 2) + only_win() + only_posix(); }
`;

tests({
  'declarations carry the conditions of the branch they sit in'() {
    const ids = findIdentifiers(SRC, 'a.c');
    eq(ids.get('only_win').declaration.cond.join(), 'defined(WIN32)');
    eq(ids.get('only_posix').declaration.cond.join(), '!defined(WIN32) && (defined(POSIX) && X > 1)');
    eq(ids.get('dead_branch').declaration.cond.join(), '0');
    eq(ids.get('only_else').declaration.cond.join(), '!0');
    assert(ids.get('main').declaration.cond === undefined);
  },
  'both branches count: a use inside an #if 0 branch marks the function used'() {
    const ids = findIdentifiers(SRC, 'a.c');
    eq(ids.get('only_else').references.length, 1);
    eq(ids.get('only_else').references[0].in, 'dead_branch');
    assert(!unusedFunctions(ids).some(f => f.name == 'only_win' || f.name == 'only_posix'));
  },
  'every #define of a macro in every branch is kept, with its condition'() {
    const m = macros(findIdentifiers(SRC, 'a.c')).get('SEP');
    eq(m.kind, 'define');
    eq(m.definitions.length, 3);
    eq(m.definitions.map(d => d.cond.join()).join(' | '), 'defined(WIN32) | !defined(WIN32) && (defined(POSIX) && X > 1) | !defined(WIN32) && !(defined(POSIX) && X > 1)');
  },
  'macro dependencies are the names of the body besides the parameters'() {
    const m = macros(findIdentifiers(SRC, 'a.c')).get('MAX');
    eq(m.kind, 'macro');
    eq([...m.dependencies].join(), 'LIM');
    eq(m.definitions[0].params.join(), 'a,b');
  },
  '#undef is recorded on the macro'() {
    const ids = findIdentifiers(SRC, 'a.c');
    eq(ids.get('LIM').macro.length, 1);
    assert(ids.get('LIM').macro[0].undef);
    eq(macros(ids).get('LIM').undefs.length, 1);
  },
  'findDirectives lists every # line with its operand and conditions'() {
    const d = findDirectives(SRC, 'a.c');
    eq(d.map(x => x.directive).join(), 'include,ifdef,define,elif,define,else,define,endif,define,undef,if,else,endif');
    eq(d[0].text, '<stdio.h>');
    eq(d[3].text, 'defined(POSIX) && X > 1');
    assert(d[2].cond.join() == 'defined(WIN32)');
    assert(d[3].cond === undefined);
    assert(d[0].cond === undefined);
  },
  'nested conditionals stack outermost first'() {
    const d = findDirectives('#ifdef A\n#ifndef B\nint x;\n#endif\n#endif\n', 'n.c');
    eq(d[1].cond.join(), 'defined(A)');
    const ids = findIdentifiers('#ifdef A\n#ifndef B\nint x;\n#endif\n#endif\nint y;\n', 'n.c');
    eq(ids.get('x').declaration.cond.join(' / '), 'defined(A) / !defined(B)');
    assert(ids.get('y').declaration.cond === undefined);
  },
});

import { evalCondition, inactiveLines } from '../../lib/lang/c.js';

const D = (o = {}) => new Map(Object.entries(o));

tests({
  'evalCondition evaluates defined, operators and macro values'() {
    eq(evalCondition('defined(A) && B > 1', D({ A: '1', B: '2' })), true);
    eq(evalCondition('defined A', D()), false);
    eq(evalCondition('!defined(A) || B', D({ B: '0' })), true);
    eq(evalCondition('A == 3 ? 1 : 0', D({ A: '3' })), true);
    eq(evalCondition('(1 << 4) + 0x10 == 32', D()), true);
    eq(evalCondition('X', D()), false);
    eq(evalCondition('V >= 2', D({ V: 'W + 1', W: '2' })), true);
    eq(evalCondition('10 / 0', D()), null);
  },
  'evalCondition is unknown for macro calls, __has_include and maybe names'() {
    eq(evalCondition('FN(1)', D({ FN: null })), null);
    eq(evalCondition('__has_include(<x.h>)', D()), null);
    eq(evalCondition('CFG_X', D(), n => n == 'CFG_X'), null);
    eq(evalCondition('defined(CFG_X)', D(), n => n == 'CFG_X'), null);
    eq(evalCondition('0 && CFG_X', D(), n => n == 'CFG_X'), false);
    eq(evalCondition('1 || CFG_X', D(), n => n == 'CFG_X'), true);
    eq(evalCondition('1 +', D()), null);
  },
  'inactiveLines gives the ranges switched off, following #define and #undef'() {
    const src = '#ifdef A\nint a;\n#else\nint b;\n#endif\n#define Z 1\n#if Z\nint z;\n#else\nint nz;\n#endif\n#undef Z\n#if Z\nint gone;\n#endif\n';
    eq(JSON.stringify(inactiveLines(src, 'a.c', D({ A: '1' }))), '[{"from":4,"to":4},{"from":10,"to":10},{"from":14,"to":14}]');
    eq(JSON.stringify(inactiveLines(src, 'a.c', D())), '[{"from":2,"to":2},{"from":10,"to":10},{"from":14,"to":14}]');
  },
  'inactiveLines keeps unknown branches active, nested and elif chains work'() {
    const src = '#if CFG\na\n#elif 1\nb\n#else\nc\n#endif\n#if 0\n#if 1\nin\n#endif\n#endif\n';
    eq(JSON.stringify(inactiveLines(src, 'a.c', D(), n => n == 'CFG')), '[{"from":9,"to":11}]');
    eq(JSON.stringify(inactiveLines(src, 'a.c', D())), '[{"from":2,"to":2},{"from":6,"to":6},{"from":9,"to":11}]');
  },
});

tests({
  'inactiveLines follows #include: a header #define decides a later #if'() {
    const files = { 'config.h': '#ifndef CONFIG_H\n#define CONFIG_H\n#define HAVE_X 1\n#include "deep.h"\n#endif\n', 'deep.h': '#define DEEP 2\n' };
    const include = name => (files[name] ? { file: name, text: files[name] } : null);
    const src = '#include "config.h"\n#if HAVE_X\na\n#else\nb\n#endif\n#if DEEP == 2\nc\n#else\nd\n#endif\n';
    const r = x => JSON.stringify(inactiveLines(src, 'a.c', new Map(), () => false, x));

    eq(r({}), '[{"from":3,"to":3},{"from":8,"to":8}]');
    eq(r({ include }), '[{"from":5,"to":5},{"from":10,"to":10}]');
  },
  'a header included twice is walked twice, its guard keeps the second one quiet, an inactive #include is skipped'() {
    let walked = 0;
    const files = { 'g.h': '#ifndef G_H\n#define G_H\n#define V 5\n#endif\n' };
    const include = name => {
      walked++;
      return files[name] ? { file: name, text: files[name] } : null;
    };
    const src = '#include "g.h"\n#include "g.h"\n#if V == 5\nyes\n#endif\n#ifdef NOPE\n#include "g.h"\n#endif\n#if 0\n#include "g.h"\n#endif\n';

    eq(JSON.stringify(inactiveLines(src, 'a.c', new Map(), () => false, { include })), '[{"from":7,"to":7},{"from":10,"to":10}]');
    eq(walked, 2);
  },
  'include_next is passed to the resolver as next, and a system name as system'() {
    const calls = [];
    const files = { 'a.h': '#include_next <a.h>\n', 'b.h': '#define FROM_NEXT 1\n' };
    const include = (name, system, from, next) => {
      calls.push(`${name}:${system}:${from}:${next}`);
      return next ? { file: 'b.h', text: files['b.h'] } : files[name] ? { file: name, text: files[name] } : null;
    };
    const src = '#include <a.h>\n#include "x.h"\n#if FROM_NEXT\nyes\n#endif\n';

    eq(JSON.stringify(inactiveLines(src, 'm.c', new Map(), () => false, { include })), '[]');
    eq(calls.join(' '), 'a.h:true:m.c:false a.h:true:a.h:true x.h:false:m.c:false');
  },
  'an include cycle stops at depth 8'() {
    const files = { 'a.h': '#include "b.h"\n', 'b.h': '#include "a.h"\n#define LOOP 1\n' };
    const include = name => ({ file: name, text: files[name] });
    eq(JSON.stringify(inactiveLines('#include "a.h"\n#if LOOP\nx\n#endif\n', 'm.c', new Map(), () => false, { include })), '[]');
  },
});

import { formatDefines, parseDefines } from '../../lib/lang/c.js';

tests({
  'parseDefines reads NAME, NAME=VALUE, compiler-style -D and -U lines, comments and blanks'() {
    const m = parseDefines('# set\nHAVE_X\n\nLEVEL=2\n-D FEATURE=on\n-DOTHER\n  SPACED = 1 \n-U HAVE_X\nA=b=c\nbad line\n');
    eq([...m].map(([n, v]) => `${n}:${v}`).join(), 'LEVEL:2,FEATURE:on,OTHER:1,A:b=c');
  },
  'parseDefines reads the output of cc -dM -E: #define lines, function-like macros, #undef'() {
    const m = parseDefines('#define __GNUC__ 12\n#define __VERSION__ "12.2.0"\n#define __linux__ 1\n#define __has_x(a) 1\n#define EMPTY \n#define GONE 1\n#undef GONE\nF()\n');
    eq([...m].map(([n, v]) => `${n}:${v}`).join('|'), '__GNUC__:12|__VERSION__:"12.2.0"|__linux__:1|__has_x:null|EMPTY:|F:null');
    eq(evalCondition('defined(__linux__) && __GNUC__ >= 4', m), true);
    eq(evalCondition('__has_x(1)', m), null);
    eq(formatDefines(new Map([['F', null], ['A', '2']])), '# defines for extract-c.js --shell\nA=2\nF()\n');
  },
  'formatDefines writes sorted lines and round-trips'() {
    const m = new Map([['ZED', '1'], ['LEVEL', '2'], ['A', 'x=y']]);
    const text = formatDefines(m);
    eq(text, '# defines for extract-c.js --shell\nA=x=y\nLEVEL=2\nZED\n');
    eq([...parseDefines(text)].join('|'), 'A,x=y|LEVEL,2|ZED,1');
  },
});
