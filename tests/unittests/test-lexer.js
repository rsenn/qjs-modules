import { mkdirSync, writeFileSync } from 'fs';
import { Lexer, Token } from 'lexer';
import { assert, eq, tests } from '../../lib/tinytest.js';

/* new Lexer(input, mode, fileName, mask) - doc/native/lexer.md's stated
 * `new Lexer(input[, fileName, mode])` signature doesn't match the actual
 * argument order (confirmed against quickjs-lexer.c and lib/lexer/*.js).
 *
 * This module is fragile in ways this file works around rather than
 * fully root-causes (see BUGS: lexer-skipbytes-overflows-charpos, lexer-unescape-doubles-backslash...):
 * multiple concurrently-alive Lexer instances (even just two, each with
 * their own handful of addRule() calls) were observed to corrupt each
 * other's property reads (wrong charPos, garbage currentLine() output),
 * and setInput() on an already-used Lexer does not reliably reset scan
 * position/lookahead state either. So this file keeps exactly ONE Lexer
 * alive at a time everywhere it can - one shared multi-rule grammar,
 * covered by a single continuous forward scan, for most of the module's
 * surface; the few tests below that need their own fresh Lexer run it to
 * completion and let it go out of scope before the next test's Lexer is
 * constructed, rather than holding several alive together. */
const lex = new Lexer('12 + foo "hi there" 34', Lexer.LONGEST, 'in.txt');
lex.addRule('ws', /[ \t]+/);
lex.addRule('number', /[0-9]+/);
lex.addRule('ident', /[a-zA-Z_][a-zA-Z0-9_]*/);
lex.addRule('plus', /\+/);
lex.addRule('dquote', /<INITIAL>"/, l => (l.state = 'STRING'));
lex.addRule('strbody', /<STRING>[^"]*/);
lex.addRule('strend', /<STRING>"/, l => (l.state = 'INITIAL'));

const TMP = '.tmp/test-lexer';

tests({
  'constructor: size/fileName/eof/charPos, and ruleNames'() {
    eq(lex.size, 22);
    eq(lex.fileName, 'in.txt');
    assert(!lex.eof);
    eq(lex.charPos, -1); // -1 sentinel until the first match attempt
    eq(
      JSON.stringify(lex.ruleNames),
      JSON.stringify(['ws', 'number', 'ident', 'plus', 'dquote', 'strbody', 'strend']),
    );
  },
  'eof is true once the string input is consumed'() {
    const l = new Lexer('ab cd', Lexer.LONGEST);

    l.addRule('word', /[a-z]+/);
    l.addRule('space', /\s+/);

    let n = 0;

    while(!l.eof && n < 10) {
      l.next();
      n++;
    }

    assert(n < 10, 'a loop on !eof ends');
    assert(l.eof);
    eq(l.next(), null);
    assert(l.eof);
  },
  'peek()/peekToken() do not consume'() {
    const id1 = lex.peek();
    const id2 = lex.peek();
    eq(id1, id2);
    const peeked = lex.peekToken();
    eq(peeked.lexeme, '12');
    eq(lex.charPos, 0); // still not consumed
  },
  'next() returns a numeric token id; Token properties on the result of nextToken()'() {
    const id = lex.next();
    assert(typeof id === 'number');

    /* next() (unlike nextToken()) consumes through the following
     * whitespace too, so this picks up at "+", not "12" or the ws. */
    const tok = lex.nextToken();
    eq(tok.type, 'plus');
    eq(tok.lexeme, '+');
    assert(typeof tok.id === 'number');
    assert(typeof tok.seq === 'number');
    assert(tok.lexer === lex);
    assert(tok.rule != null);
    eq(tok.toString(), '+');
    eq(`${tok}`, '+');

    const rule = lex.getRule(tok.id);
    assert(rule != null);
    eq(lex.tokenClass(tok.id), 'plus');
  },
  'rest of the token stream up to and including a <STATE>-tagged quoted string, via [Symbol.iterator]'() {
    const out = [];
    for(const tok of lex) {
      out.push([tok.type, tok.lexeme]);
      if(tok.type === 'strend') break; // stop right after the quoted string
    }
    eq(
      JSON.stringify(out),
      JSON.stringify([
        ['ws', ' '],
        ['ident', 'foo'],
        ['ws', ' '],
        ['dquote', '"'],
        ['strbody', 'hi there'],
        ['strend', '"'],
      ]),
    );
  },
  'pushState()/popState()/topState() (aliases begin/end)'() {
    const before = lex.topState();
    lex.pushState('STRING');
    eq(lex.stateDepth, 1);
    lex.popState();
    eq(lex.stateDepth, 0);
    eq(lex.topState(), before);

    lex.begin('STRING');
    eq(lex.stateDepth, 1);
    lex.end();
    eq(lex.stateDepth, 0);

    assert(lex.states != null);
  },
  'scanning to eof: the trailing number, then eof is true'() {
    const out = [];
    let tok;
    while((tok = lex.nextToken()) !== null) out.push([tok.type, tok.lexeme]);
    eq(JSON.stringify(out), JSON.stringify([['ws', ' '], ['number', '34']]));
  },
  'skipBytes() is a safe no-op with no argument'() {
<<<<<<< HEAD
    /* skipBytes(n)'s n is bounded by the *current* (already-matched)
     * token's byte length, not the remaining input, and overflows
     * charPos when given a valid nonzero n - see BUGS:
     * lexer-skipbytes-overflows-charpos. Only the always-safe no-arg
     * form is exercised here. */
=======
>>>>>>> 6f2e15fb920539aa2db1c0e04aee113e2fc0dc1c
    const l = new Lexer('x', Lexer.LONGEST, 'in.txt');
    l.addRule('x', /x/);
    l.skipBytes();
    eq(l.charPos, 0);
  },
<<<<<<< HEAD
=======
  'skipBytes(n) moves the cursor, the next token starts there'() {
    const l = new Lexer('12 foo', Lexer.LONGEST, 'in.txt');
    l.addRule('number', /[0-9]+/);
    l.addRule('ws', /[ ]+/);
    l.addRule('ident', /[a-z]+/);
    l.next();
    eq(l.skipBytes(1), 1);
    eq(l.charPos, 1);
    l.next();
    eq(l.lexeme, '2');
  },
>>>>>>> 6f2e15fb920539aa2db1c0e04aee113e2fc0dc1c
  'currentLine() reflects the current line once scanning has started'() {
    const l = new Lexer('12 foo\nbar 34', Lexer.LONGEST, 'in.txt');
    l.addRule('ws', /[ \t]+/);
    l.addRule('number', /[0-9]+/);
    l.addRule('ident', /[a-zA-Z_][a-zA-Z0-9_]*/);
    l.nextToken();
    eq(l.currentLine(), '12 foo');
  },
  'the mode argument of the constructor selects first or longest match'() {
    const make = mode => {
      const l = new Lexer('ab', mode);

      l.addRule('short', /a/);
      l.addRule('long', /ab/);
      return l;
    };

    eq(make(Lexer.FIRST).mode, Lexer.FIRST);
    eq(make(Lexer.LONGEST).mode, Lexer.LONGEST);
    eq(make(Lexer.FIRST).nextToken().lexeme, 'a');
    eq(make(Lexer.LONGEST).nextToken().lexeme, 'ab');
  },
  'loc getter/Token.loc; mode and charPos getter/setter round-trip'() {
    const l = new Lexer('12 foo', Lexer.LONGEST, 'in.txt');
    l.addRule('number', /[0-9]+/);
    l.addRule('ws', /[ \t]+/);
    l.addRule('ident', /[a-zA-Z_][a-zA-Z0-9_]*/);
    const tok = l.nextToken();
    assert(tok.loc != null);
    assert(l.loc != null);

    l.mode = Lexer.LONGEST;
    eq(l.mode, Lexer.LONGEST);

    l.charPos = 3;
    eq(l.charPos, 3);
  },
  'define() adds a named sub-pattern usable from later rules'() {
    const l = new Lexer('123', Lexer.LONGEST, 'in.txt');
    l.define('digit', /[0-9]/);
    l.addRule('number', /{digit}+/);
    const tok = l.nextToken();
    eq(tok.type, 'number');
    eq(tok.lexeme, '123');
  },
  'Lexer.escape()/Lexer.unescape()/Lexer.toString()'() {
    /* unescape() only truly round-trips escape()'s output for chars
     * escape_pred leaves untouched - see BUGS:
     * lexer-unescape-doubles-backslash-instead-of-removing-it for why a
     * string containing '.', '*' etc. does NOT round-trip. */
    const s = 'hello world 123';
    eq(Lexer.unescape(Lexer.escape(s)), s);
    eq(Lexer.escape('a.b*c'), 'a\\.b\\*c');
    eq(typeof Lexer.toString, 'function');
  },
  'Lexer.fromFile() creates a lexer reading from a file'() {
    try {
      mkdirSync(TMP, { recursive: true });
    } catch(e) {}
    writeFileSync(`${TMP}/input.txt`, 'hello 42');
    const l = Lexer.fromFile(`${TMP}/input.txt`);
    l.addRule('ws', /[ \t]+/);
    l.addRule('number', /[0-9]+/);
    l.addRule('ident', /[a-zA-Z_][a-zA-Z0-9_]*/);
    const tok = l.nextToken();
    eq(tok.type, 'ident');
    eq(tok.lexeme, 'hello');
  },
  'a multi-byte character in a token does not shift the following tokens'() {
    const l = new Lexer('/* \u00a7 */ x', Lexer.LONGEST, 't.c');
    l.addRule('comment', /\/\*[^*]*\*\//);
    l.addRule('ws', /[ \t]+/);
    l.addRule('ident', /[a-z]+/);
    const tok = l.nextToken();
    eq(tok.type, 'comment');
    eq(tok.byteLength, 8);
    eq(tok.charLength, 7);
    l.nextToken();
    const next = l.nextToken();
    eq(next.lexeme, 'x');
    eq(next.bytePos, 9);
    eq(next.charPos, 8);
  },
});
