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
