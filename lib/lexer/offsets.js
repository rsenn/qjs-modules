/* offsets.js: lexer positions as JS string indices.
 * depends on: nothing.
 * rule: the native lexer counts code points, a JS string UTF-16 units, so
 * charPos and charLength are converted once, right after tokenizing. */

const ASTRAL = /[\ud800-\udbff][\udc00-\udfff]/;

/* indexMap: a lookup from a code point offset of source to its string index.
 *
 *   string  source  the lexed text
 *
 *   returns function  cp => index, the identity without surrogate pairs
 */
export function indexMap(source) {
  if(!ASTRAL.test(source)) return cp => cp;

  const map = [];
  let idx = 0;

  for(const ch of source) {
    map.push(idx);
    idx += ch.length;
  }

  map.push(idx);
  return cp => map[cp];
}

/* utf16Positions: rewrites charPos and charLength of a lexer's tokens to
 * string indices of source, byteRange and loc keep their units.
 *
 *   source.slice(tok.charPos, tok.charPos + tok.charLength) == tok.lexeme
 *
 * Returns the function that does it for one token, in place.
 *
 *   string  source  the lexed text
 */
export function utf16Positions(source) {
  if(typeof source != 'string' || !ASTRAL.test(source)) return tok => tok;

  const at = indexMap(source);

  return tok => {
    const start = at(tok.charPos),
      length = at(tok.charPos + tok.charLength) - start;

    return Object.defineProperties(tok, { charPos: { value: start }, charLength: { value: length } });
  };
}
