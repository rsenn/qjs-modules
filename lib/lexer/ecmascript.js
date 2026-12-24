import { define, declare, isString, enumerable } from 'util';
import { Lexer, Location, Token } from 'lexer';
export { Location, Token } from 'lexer';

/* each pattern below matches a given text in one way only: an alternative
 * that overlaps another one, or a + inside a *, backtracks exponentially
 * when a rule fails after it.
 */
export const ECMAScriptDefines = enumerable({
  DecimalDigit: /[0-9]/,
  DecimalDigits: /[0-9](_?[0-9])*/,
  NonZeroDigit: /[1-9]/,
  OctalDigit: /[0-7]/,
  OctalDigits: /{OctalDigit}(_?{OctalDigit})*/,
  HexDigit: /[0-9a-fA-F]/,
  HexDigits: /{HexDigit}(_?{HexDigit})*/,
  BinaryDigit: /[01]/,
  BinaryDigits: /{BinaryDigit}(_?{BinaryDigit})*/,
  /* the lexer matches bytes, so these spell out UTF-8 sequences:
   * U+00A0 U+1680 U+2000-U+200A U+2028 U+2029 U+202F U+205F U+3000 U+FEFF,
   * and any other non-ascii character is taken as part of an identifier */
  UnicodeWhitespace: /\xc2\xa0|\xe1\x9a\x80|\xe2\x80[\x80-\x8a\xa8\xa9\xaf]|\xe2\x81\x9f|\xe3\x80\x80|\xef\xbb\xbf/,
  UnicodeIdentifier: /(?!{UnicodeWhitespace})[\xc2-\xf4][\x80-\xbf]+/,
  IdentifierStart: /[$_a-zA-Z]|{UnicodeIdentifier}|\\u{HexDigit}{4}|\\u\{{HexDigit}+\}/,
  IdentifierPart: /{IdentifierStart}|[0-9]/,
  Identifier: /({IdentifierStart})({IdentifierPart})*/,
  ExponentIndicator: /[eE]/,
  SignedInteger: /[+-]?[0-9]+/,
  DecimalIntegerLiteral: /([0]|{NonZeroDigit}(_?{DecimalDigit})*)/,
  ExponentPart: /{ExponentIndicator}{SignedInteger}/,
  OctalIntegerLiteral: /[0]o?{OctalDigits}/,
  HexIntegerLiteral: /[0][xX]{HexDigits}/,
  BinaryIntegerLiteral: /[0][bB]{BinaryDigits}/,
  DecimalLiteral: /{DecimalIntegerLiteral}\.({DecimalDigits}|)({ExponentPart})?|\.{DecimalDigits}({ExponentPart})?|{DecimalIntegerLiteral}({ExponentPart})?/,
  LineContinuation: /\\(\r\n|\r|\n)/,
  OctalEscapeSequence: /(?:[1-7][0-7]{0,2}|[0-7]{1,3})/,
  HexEscapeSequence: /[x]{HexDigit}{2}/,
  UnicodeEscapeSequence: /[u]{HexDigit}{4}/,
  SingleEscapeCharacter: /[\'\"\"\\abfnrtv]/,
  NonEscapeCharacter: /[^\'\"\"\\abfnrtv0-9xu]/,
  CharacterEscapeSequence: /({SingleEscapeCharacter}|{NonEscapeCharacter})/,
  EscapeSequence: /\\{SingleEscapeCharacter}|\\{OctalEscapeSequence}|\\{HexEscapeSequence}|\\{UnicodeEscapeSequence}/,
  DoubleStringCharacter: /([^\"\\\n\r]|\\[^\n\r]|{LineContinuation})/,
  SingleStringCharacter: /([^\'\\\n\r]|\\[^\n\r]|{LineContinuation})/,
  TemplateStringCharacter: /([^\`\\\n\r\$]+|{EscapeSequence}|{LineContinuation})/,
  StringLiteral: /("{DoubleStringCharacter}*")|('{SingleStringCharacter}*')/,
  RegularExpressionNonTerminator: /[^\n\r]/,
  RegularExpressionBackslashSequence: /\\{RegularExpressionNonTerminator}/,
  RegularExpressionClassChar: /[^\n\r\]\\]|{RegularExpressionBackslashSequence}/,
  RegularExpressionClass: /\[({RegularExpressionClassChar})*\]/,
  RegularExpressionFlags: /({IdentifierPart})*/,
  RegularExpressionFirstChar: /[^\n\r\*\\\/\[]|{RegularExpressionBackslashSequence}|{RegularExpressionClass}/,
  RegularExpressionChar: /[^\n\r\\\[\/]|{RegularExpressionBackslashSequence}|{RegularExpressionClass}/,
  RegularExpressionBody: /({RegularExpressionFirstChar})({RegularExpressionChar})*/,
  RegularExpressionLiteral: /\/{RegularExpressionBody}\/{RegularExpressionFlags}/,
  BooleanValue: /(true|false)/,
  NullValue: /null\b/,
  LineTerminators: /[\r\n\u2028\u2029]/,
  TemplateElement: /(\\[\s\S]|[^\`\\\$]|\$(?!\{))/,
  SingleLineComment: /\/\/[^\r\n]*/,
  MultiLineComment: '/\\*([^\\*]|\\*+[^\\*/])*\\*+/',
});

/* states: a regex literal only lexes where no operand just ended.
 *
 *   state           where                       next /
 *   INITIAL         code                        starts a regex
 *   NOREGEX         code, after an operand      is division
 *   NESTED          a template substitution     starts a regex
 *   NESTED_NOREGEX  substitution, after operand is division
 *   TEMPLATE        template text between ${ }
 *
 * ECMAScriptLexer switches them from the rule actions, see steer().
 */
export const ECMAScriptRules = [
  ['shebang', '<SHEBANG>#![^\\r\\n]*', lex => lex.popState()],
  ['comment', '<INITIAL,NOREGEX,NESTED,NESTED_NOREGEX>{SingleLineComment}|{MultiLineComment}'],
  ['regexpLiteral', '<INITIAL,NESTED>{RegularExpressionLiteral}'],
  ['templateLiteral', /<INITIAL,NOREGEX,NESTED,NESTED_NOREGEX>`{TemplateElement}*`/],
  ['templateLiteralHead', /<INITIAL,NOREGEX,NESTED,NESTED_NOREGEX>`{TemplateElement}*\${/, lex => (lex.pushState('TEMPLATE'), lex.pushState('NESTED'))],
  ['templateLiteralPart', /<TEMPLATE>{TemplateElement}*\${/, lex => lex.pushState('NESTED')],
  ['templateLiteralTail', /<TEMPLATE>{TemplateElement}*`/, lex => lex.popState()],
  ['nestedEnd', /<NESTED,NESTED_NOREGEX>\}/, lex => (lex.popState(), true)],
  [
    'punctuator',
    '<INITIAL,NOREGEX,NESTED,NESTED_NOREGEX>(-->>=|>>>=|\\?\\?=|&&=|\\|\\|=|\\*\\*=|\\.\\.\\.|<<=|-->>|>>=|>>>|===|!==|\\?\\?|\\*\\*|\\?\\.|$\\{|=>|%=|-=|>=|\\^=|\\+=|--|<=|\\|=|\\+\\+|==|&=|>>|\\|\\||\\/=|<<|&&|\\*=|!=|@|\\{|\\^|\\+|:|\\)|\\||\\?|;|\\(|&|~|\\]|\\/|!|<|\\[|\\*|,|>|\\}|%|-|\\.|=)',
  ],
  ['numericLiteral', '<INITIAL,NOREGEX,NESTED,NESTED_NOREGEX>({OctalIntegerLiteral}|{HexIntegerLiteral}|{BinaryIntegerLiteral}|{DecimalLiteral})[lmn]?'],
  ['stringLiteral', '<INITIAL,NOREGEX,NESTED,NESTED_NOREGEX>{StringLiteral}'],
  ['booleanLiteral', '<INITIAL,NOREGEX,NESTED,NESTED_NOREGEX>{BooleanValue}(?!{IdentifierPart})'],
  ['nullLiteral', '<INITIAL,NOREGEX,NESTED,NESTED_NOREGEX>{NullValue}(?!{IdentifierPart})'],
  [
    'keyword',
    '<INITIAL,NOREGEX,NESTED,NESTED_NOREGEX>(instanceof|debugger|function|continue|finally|extends|default|static|export|switch|import|typeof|return|delete|async|yield|await|throw|super|const|class|catch|while|break|from|enum|case|with|void|this|else|let|try|var|new|for|as|of|do|in|if)(?!{IdentifierPart})',
  ],
  ['identifier', '<INITIAL,NOREGEX,NESTED,NESTED_NOREGEX>{Identifier}'],
  ['privateIdentifier', '<INITIAL,NOREGEX,NESTED,NESTED_NOREGEX>#{Identifier}'],
  ['whitespace', '<INITIAL,NOREGEX,NESTED,NESTED_NOREGEX,WS>({LineTerminators}|{UnicodeWhitespace}|[ \\t\\v\\f]|\\\\\\n)+'],
];

/* sets the current state after a token: ended is true when the token ends
 * an operand, so that a following / is division.
 */
function operand(lex, ended) {
  switch (lex.topState()) {
    case 'INITIAL':
    case 'NOREGEX':
      lex.state = ended ? 'NOREGEX' : 'INITIAL';
      break;
    case 'NESTED':
    case 'NESTED_NOREGEX':
      lex.state = ended ? 'NESTED_NOREGEX' : 'NESTED';
      break;
  }
}

/* the action of rule name: the rule's own action, then the state switch.
 *
 *   {  pushes INITIAL, so a } inside ${ } closes the brace, not the ${
 *   }  pops what { pushed, a regex may follow
 *   )  ends an operand, unless it closes if( while( for( with(
 *   ] ++ -- this super and literals end an operand
 *
 * lex.parens holds one flag per open (, true after if while for with.
 */
function steer(name, action) {
  switch (name) {
    case 'shebang':
    case 'comment':
    case 'whitespace':
    case 'templateLiteralHead':
    case 'templateLiteralPart':
    case 'nestedEnd':
      return action;
    case 'templateLiteralTail':
      return lex => (action(lex), operand(lex, true));
    case 'keyword':
      return lex => {
        const s = lex.lexeme;

        lex.keyword = s;
        operand(lex, s == 'this' || s == 'super');
      };
    case 'punctuator':
      return lex => {
        const s = lex.lexeme;

        if(s == '{' || s == '${') {
          lex.pushState('INITIAL');
        } else if(s == '}') {
          if(lex.stateDepth > 0 && (lex.topState() == 'INITIAL' || lex.topState() == 'NOREGEX')) lex.popState();

          operand(lex, false);
        } else if(s == '(') {
          lex.parens.push(/^(if|while|for|with)$/.test(lex.keyword));
          operand(lex, false);
        } else if(s == ')') {
          operand(lex, !lex.parens.pop());
        } else {
          operand(lex, s == ']' || s == '++' || s == '--');
        }

        lex.keyword = undefined;
      };
    default:
      return lex => ((lex.keyword = undefined), operand(lex, true));
  }
}

/* input is a string, an ArrayBuffer or a view on one (typed array, Buffer) */
function startsWithShebang(input) {
  if(isString(input)) return input.startsWith('#!');

  if(input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
    const u8 = ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);

    return u8.length >= 2 && u8[0] == 0x23 && u8[1] == 0x21;
  }

  return false;
}

export class ECMAScriptLexer extends Lexer {
  constructor(input, fileName) {
    super(input, Lexer.FIRST, fileName);

    //console.log('ECMAScriptLexer.constructor', { fileName });

    if(isString(fileName)) declare(this, { fileName });

    this.parens = [];
    this.addRules();
    this.addDefines();

    /* a `#!` line is a token only at the very start of the input */
    if(startsWithShebang(input)) this.pushState('SHEBANG');
  }

  addDefines() {
    for(const name of Object.getOwnPropertyNames(ECMAScriptDefines)) this.define(name, ECMAScriptDefines[name]);
  }

  addRules() {
    for(const [name, expr, action] of ECMAScriptRules) this.addRule(name, expr, steer(name, action));
  }
}

declare(ECMAScriptLexer.prototype, { /*fileName: null,*/ [Symbol.toStringTag]: 'ECMAScriptLexer' });

export default ECMAScriptLexer;
