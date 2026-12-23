import { eq, tests } from '../../lib/tinytest.js';
import { findFunctions } from '../../lib/lang/c.js';

const spans = src => findFunctions(src, 'f.c').map(f => `${f.name}:${src.slice(f.start, f.end).trim().replace(/\s+/g, ' ')}`);

tests({
  'one-line bodies end at their own brace'() {
    eq(spans('int a(void) { return 1; }\nint b(void) { return 2; }\n').join('|'), 'a:int a(void) { return 1; }|b:int b(void) { return 2; }');
  },
  'one-line definitions in the two branches of an #if stay two functions'() {
    const src = '#ifdef WIN\nstatic int os(void) { return 1; }\n#else\nstatic int os(void) { return 2; }\n#endif\nint main(void) {\n  return os();\n}\n';
    eq(findFunctions(src, 'f.c').map(f => f.name + '@' + f.line).join(), 'os@2,os@4,main@6');
  },
  'a body that opens the same block in both branches of an #if is balanced'() {
    const src = 'int f(int x) {\n#ifdef A\n  if(x) {\n#else\n  if(!x) {\n#endif\n    x++;\n  }\n  return x;\n}\nint g(void) {\n  return 0;\n}\n';
    eq(findFunctions(src, 'f.c').map(f => f.name).join(), 'f,g');
    eq(spans(src)[0].endsWith('return x; }'), true);
  },
  'a flush-left } inside a body does not end it when code follows'() {
    const src = 'int f(int x) {\n  if(x) {\n    x++;\n}\n  /* still f */\n  x--;\n  return x;\n}\nint g(void) {\n  return 0;\n}\n';
    eq(findFunctions(src, 'f.c').map(f => f.name).join(), 'f,g');
    eq(spans(src)[0].endsWith('return x; }'), true);
  },
  'a block closed by a macro leaves the body unbalanced, a flush-left } before the next declaration ends it'() {
    const src = 'int f(int a) {\n  if(a) {\n    a++;\n  END_IF\n}\nint g(void) {\n  return 2;\n}\n';
    eq(findFunctions(src, 'f.c').map(f => f.name).join(), 'f,g');
    eq(spans(src)[1], 'g:int g(void) { return 2; }');
  },
  'an unterminated body gives no function and no hang'() {
    eq(findFunctions('int f(void) {\n  return 1;\n', 'f.c').length, 0);
  },
});
