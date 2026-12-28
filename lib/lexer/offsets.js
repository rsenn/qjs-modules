/* offsets.js: lexer and compiler positions as JS string indices.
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

/* byteMap: lookups from a UTF-8 byte offset of a file.
 *
 *   const { index, point } = byteMap(bytes);
 *   index[off]  // the JS string index of that byte
 *   point[off]  // the code points before it
 *
 *   Uint8Array  bytes  the file contents
 *
 *   returns object  two Uint32Array, null for pure ASCII where all agree
 */
export function byteMap(bytes) {
  if(bytes.every(b => b < 0x80)) return null;

  const index = new Uint32Array(bytes.length + 1),
    point = new Uint32Array(bytes.length + 1);
  let i = 0,
    p = 0;

  for(let b = 0; b < bytes.length; b++) {
    index[b] = i;
    point[b] = p;

    if((bytes[b] & 0xc0) != 0x80) {
      i += bytes[b] >= 0xf0 ? 2 : 1;
      p++;
    }
  }

  index[bytes.length] = i;
  point[bytes.length] = p;
  return { index, point };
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
