import { eq, tests } from '../../lib/tinytest.js';
import { findDirectives, findFunctions, findIdentifiers } from '../../lib/lang/c.js';
import { findFunctionDefinitions, findFunctionPrototypes, skipParens, skipQualifiers } from '../../lib/c-functions.js';
import CLexer from '../../lib/lexer/c.js';

const spans = src => findFunctions(src, 'f.c').map(f => `${f.name}:${src.slice(f.start, f.end).trim().replace(/\s+/g, ' ')}`);

const tokens = src => {
  const lexer = new CLexer(src, undefined, 'f.c'),
    out = [];

  let tok;
  while((tok = lexer.nextToken())) if(tok.type !== 'whitespace') out.push(tok);
  return out;
};

/* outside the BMP: one code point, two UTF-16 units */
const EMOJI = '\u{1f600}'.repeat(4);

tests({
  'offsets after astral characters are string indices'() {
    const fn = 'int f(void) { puts("' + EMOJI + '"); return 0; }',
      src = '/* ' + EMOJI + ' */\n' + fn + '\nint g(void);\n';

    eq(src.slice(findFunctions(src, 'f.c')[0].start, findFunctions(src, 'f.c')[0].end).trim().endsWith(fn), true);

    const [d] = findFunctionDefinitions(src, 'f.c'),
      [p] = findFunctionPrototypes(src, 'f.c');

    eq(src.slice(d.declStartOffset, d.endOffset), fn);
    eq(src.slice(p.declStartOffset, p.endOffset), 'int g(void);');
  },
  'a directive after astral characters keeps its text'() {
    const src = '/* ' + EMOJI + ' */\n#define N 1\nint x = N;\n';
    const [d] = findDirectives(src, 'f.c');

    eq(src.slice(d.offset, d.end), '#define N 1');
    const n = findIdentifiers(src, 'f.c').get('N').declaration;
    eq(src.slice(n.offset, n.end), 'N');
  },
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
  'skipParens and skipQualifiers return the index past what they skip'() {
    const toks = tokens('f(a(b)) __attribute__((x)) const {'),
      after = toks.findIndex(t => t.lexeme === '__attribute__');

    eq(skipParens(toks, 1), after);
    eq(skipQualifiers(toks, after), toks.length - 1);
    eq(skipParens(tokens('f(('), 1), -1);
  },
});
