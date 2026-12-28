/* lang/c.js finds the functions a source declares, against fixed expectations on one source. */
import { findFunctions, findPrototypes } from '../../lib/lang/c.js';
import { eq, tests } from '../../lib/tinytest.js';

/* one definition per shape the finders must see: plain, static, macro-attribute
   prefix, macro alias; prototypes between and after the definitions. */
const src = `/* one source with every shape. */
#define WRAP __attribute__((noinline))

int f(int x) {
  return x + 1;
}

static int g(void)
{
  return 2;
}

int g(int x);

__attribute__((noreturn)) void h(void);

WRAP int i(int a, int b) {
  return a + b;
}

int j(void) {
  return j() + f(0);
}

int k(void);`;

tests({
  'definitions'() {
    const fns = findFunctions(src, 'f.c');
    eq(fns.map(f => f.name).join(), 'f,g,i,j');
    eq(fns.map(f => src.slice(f.declStart, f.end).trim().replace(/\s+/g, ' ')).join('|'),
      'int f(int x) { return x + 1; }|static int g(void) { return 2; }|WRAP int i(int a, int b) { return a + b; }|int j(void) { return j() + f(0); }');
  },
  'prototypes'() {
    const protos = findPrototypes(src, 'f.c');
    eq(protos.map(p => p.name).join(), 'g,h,k');
    eq(protos.map(p => src.slice(p.declStart, p.end)).join(), 'int g(int x);,__attribute__((noreturn)) void h(void);,int k(void);');
  },
});
