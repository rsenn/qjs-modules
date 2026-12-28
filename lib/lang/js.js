/* lang/js.js: JS source introspection on top of lexer/ecmascript.js.
 * exports: lex, findFunctions, findIdentifiers, findUses (one source), scan (files
 *   into one index), unusedFunctions (query over the index).
 * graph queries (callers, reachable, ...): lang/graph.js, same index.
 * rule: lexer based and tolerant, no parser, so scopes are approximate.
 *   lang/js/estree.js builds the same index from a real AST. */
import ECMAScriptLexer from 'lexer/ecmascript.js';
import { utf16Positions } from 'lexer/offsets.js';
import * as fs from 'fs';

// words the lexer reports as keywords that are plain names where a name fits
const CONTEXTUAL = new Set(['from', 'of', 'as', 'async', 'get', 'set', 'static']);
// the token before a { that makes it an object literal or a pattern
const OBJECT_AFTER = new Set(['(', ',', '=', '[', '?', '||', '&&', '??', '!', '+', '-', '*', '/', '...', 'return', 'in', 'typeof', 'void', 'await', 'yield', 'throw', 'new', ':', '<', '>', '|', '&', '==', '===', '!=', '!==', '<=', '>=', 'delete', 'case', 'const', 'let', 'var']);
// a line starting with one of these continues the statement above
const CONTINUES = new Set(['.', '?.', ',', '?', ':', '&&', '||', '??', '+', '-', '*', '/', '%', '=', '==', '===', '!=', '!==', '<', '>', '<=', '>=', '|', '&', '^', 'in', 'instanceof', '=>', '**', 'else', 'catch', 'finally']);
// a token that ends a line without ending the statement
const OPEN_END = new Set([',', '=', '(', '[', '{', '+', '-', '*', '/', '&&', '||', '??', '?', ':', '=>', '.', '?.', '!', '~', 'typeof', 'new', 'await', 'void', 'delete', 'yield', 'in', 'instanceof', '<', '>', '|', '&', 'export', 'default', 'async', 'extends']);
// the token before a function keyword that makes it an expression
const EXPR_BEFORE = new Set(['=', '(', ',', '[', '?', ':', '=>', '||', '&&', '??', '!', '+', '-', '*', '/', 'return', 'typeof', 'void', 'new', 'await', 'yield', 'in', 'instanceof', 'of', 'case', 'throw', 'delete', '|', '&', '^', '<', '>', '==', '===', '!=', '!==', '...']);

const isOpen = t => (t.type == 'punctuator' && (t.lexeme == '(' || t.lexeme == '[' || t.lexeme == '{')) || t.type == 'templateLiteralHead' || t.type == 'templateLiteralPart';
const isClose = t => (t.type == 'punctuator' && (t.lexeme == ')' || t.lexeme == ']' || t.lexeme == '}')) || t.type == 'nestedEnd';

/**
 * lex: the tokens of a JS source, whitespace and comments left out.
 * Where the lexer fails, the tokens read so far are returned and the
 * array has the lexer's exception as error.
 *
 *   string  source   JS source text
 *   string  file     file name for positions
 *   returns Token[]  type, lexeme, charPos, charLength, loc
 */
export function lex(source, file) {
  const lexer = new ECMAScriptLexer(source, undefined, file);
  const toks = [],
    utf16 = utf16Positions(source);
  let tok;

  try {
    while((tok = lexer.nextToken())) {
      if(tok.type == 'whitespace' || /comment/i.test(tok.type)) continue;

      utf16(tok);

      // the lexer splits truecolor into true and color: join them again
      const prev = toks.at(-1);

      if(prev?.type == 'booleanLiteral' && tok.type == 'identifier' && prev.charPos + prev.charLength == tok.charPos) {
        toks[toks.length - 1] = { type: 'identifier', byteRange: [prev.byteRange[0], tok.byteRange[1]], lexeme: prev.lexeme + tok.lexeme, charPos: prev.charPos, charLength: prev.charLength + tok.charLength, loc: prev.loc };
        continue;
      }

      toks.push(tok);
    }
  } catch(error) {
    toks.error = error;
  }

  return toks;
}

function position(t, file) {
  const { line, column } = t.loc;

  return { file, line, column, offset: t.charPos, end: t.charPos + t.charLength, endLine: line, endColumn: column + t.charLength };
}

/**
 * analyze: the work of one source, the declarations it makes and the uses
 * it holds. Returns { decls, refs, exported }, every use carrying owner,
 * the module-scope binding that contains it.
 */
function analyze(source, file) {
  const toks = lex(source, file);
  const n = toks.length;
  const lx = k => toks[k]?.lexeme;
  const is = (k, s) => k >= 0 && k < n && toks[k].type != 'stringLiteral' && toks[k].lexeme == s;
  const match = new Int32Array(n).fill(-1);
  const newline = k => k > 0 && toks[k].loc.line > toks[k - 1].loc.line + (toks[k - 1].lexeme.match(/\n/g)?.length ?? 0);
  const stack = [];

  for(let k = 0; k < n; k++) {
    if(isOpen(toks[k])) stack.push(k);
    if(isClose(toks[k]) && stack.length) {
      const o = stack.pop();
      match[o] = k;
      match[k] = o;
    }
  }

  // a name where a name fits: identifiers, and contextual words used as names
  const nameAt = k => {
    const t = toks[k];

    if(!t) return false;
    if(t.type == 'identifier') return true;
    if(t.type != 'keyword' || !CONTEXTUAL.has(t.lexeme)) return false;

    const p = toks[k - 1],
      q = toks[k + 1];

    if(p && (p.type == 'identifier' || p.type == 'stringLiteral' || p.lexeme == '}' || p.lexeme == ')' || p.lexeme == ']') && !(p.type == 'punctuator' && p.lexeme == '}' && newline(k))) return false;
    if(t.lexeme == 'async') return !(q && (q.lexeme == 'function' || q.lexeme == '*' || q.type == 'identifier' || (q.lexeme == '(' && lx(match[k + 1] + 1) == '=>')));
    if(q && (q.type == 'identifier' || q.type == 'stringLiteral' || q.type == 'numericLiteral' || q.type == 'privateIdentifier' || q.lexeme == '[' || q.lexeme == '*' || (t.lexeme == 'static' && q.lexeme == '{') || (CONTEXTUAL.has(q.lexeme) && q.type == 'keyword'))) return false;

    return true;
  };

  // where the statement that starts at k ends: after a semicolon, or before
  // a line that starts a new statement
  const statementEnd = k => {
    let j = k;

    while(j < n) {
      const t = toks[j];

      if(t.type == 'punctuator' && t.lexeme == ';') return j + 1;
      if(j > k && newline(j) && !OPEN_END.has(lx(j - 1)) && !CONTINUES.has(lx(j)) && !(lx(j - 1) == ')' && /^(if|for|while|with)$/.test(lx(match[j - 1] - 1) ?? ''))) return j;
      j = isOpen(t) && match[j] > j ? match[j] + 1 : j + 1;
    }

    return n;
  };

  // kinds of the braces, to tell an object literal from a block
  const kind = new Array(n),
    classBody = new Set();

  for(let k = 0; k < n; k++)
    if(lx(k) == 'class' && toks[k].type == 'keyword' && lx(k - 1) != '.' && !is(k + 1, ':'))
      for(let j = k + 1; j < n; j++) {
        if(isOpen(toks[j]) && lx(j) != '{') j = match[j];
        else if(lx(j) == '{') {
          classBody.add(j);
          break;
        }
      }

  const open = [];

  for(let k = 0; k < n; k++) {
    const t = toks[k],
      p = lx(k - 1);

    if(t.type == 'nestedEnd') open.pop();
    if(t.type == 'templateLiteralHead' || t.type == 'templateLiteralPart') open.push('template');
    if(!(t.type == 'punctuator' && (t.lexeme == '{' || t.lexeme == '}'))) continue;

    if(t.lexeme == '}') {
      open.pop();
      continue;
    }

    let c = 'block';

    if(classBody.has(k)) c = 'class';
    else if(p == ')' && lx(match[k - 1] - 1) == 'switch') c = 'switch';
    else if((OBJECT_AFTER.has(p) || (p == 'default' && lx(k - 2) == 'export')) && !(p == ':' && open.at(-1) == 'switch') && toks[k - 1].type != 'stringLiteral') c = 'object';
    else if(p == 'import' || p == 'export') c = 'list';

    kind[k] = c;
    open.push(c);
  }

  // tokens that are not uses: keys, member names, labels, import and export
  // lists
  const skip = new Set();
  const members = (from, to, isClass) => {
    for(let k = from; k < to; ) {
      let j = k;

      if(isClass && lx(j) == 'static' && lx(j + 1) == '{') {
        k = match[j + 1] + 1;
        continue;
      }

      while((lx(j) == 'static' || lx(j) == 'get' || lx(j) == 'set' || lx(j) == 'async' || lx(j) == '*') && !(is(j + 1, '(') || is(j + 1, ':') || is(j + 1, ',') || is(j + 1, '=') || is(j + 1, '}') || is(j + 1, ';'))) skip.add(j++);

      if(is(j, '[')) j = match[j];
      else if(toks[j] && (toks[j].type == 'identifier' || toks[j].type == 'keyword' || toks[j].type == 'privateIdentifier') && (is(j + 1, '(') || is(j + 1, ':') || (isClass && (is(j + 1, '=') || is(j + 1, ';') || newline(j + 1))))) skip.add(j);

      // an entry ends at the next top-level comma (object), or after a method
      // body, a field or a semicolon (class)
      let e = j;

      if(isClass) {
        while(e < to && !is(e, '(') && !is(e, '=') && !is(e, ';') && !(e > j && newline(e))) e = isOpen(toks[e]) ? match[e] + 1 : e + 1;
        if(is(e, '(')) {
          e = match[e] + 1;
          if(is(e, '{')) e = match[e] + 1;
          else e = statementEnd(e);
        } else if(is(e, '=')) e = statementEnd(e);
        else if(is(e, ';')) e++;
      } else {
        while(e < to && !is(e, ',')) e = isOpen(toks[e]) && match[e] > e ? match[e] + 1 : e + 1;
        e++;
      }

      k = Math.max(e, j + 1);
    }
  };

  for(let k = 0; k < n; k++)
    if(toks[k].type == 'punctuator' && lx(k) == '{' && match[k] > k) {
      if(kind[k] == 'object' || kind[k] == 'pattern') members(k + 1, match[k], false);
      else if(kind[k] == 'class') members(k + 1, match[k], true);
      else if(kind[k] == 'list') for(let j = k + 1; j < match[k]; j++) skip.add(j);
    }

  for(let k = 0; k < n; k++) {
    if(toks[k].type == 'keyword' && (lx(k) == 'class' || lx(k) == 'function') && lx(k - 1) != '.') {
      const j = lx(k) == 'function' && is(k + 1, '*') ? k + 2 : k + 1;

      if(nameAt(j) && lx(j) != 'extends') skip.add(j);
    }
    if(is(k, 'import') && !is(k + 1, '(') && !is(k + 1, '.') && !is(k + 1, ':')) {
      const e = statementEnd(k);

      for(let j = k; j < e; j++) skip.add(j);
    }
    if((lx(k) == 'break' || lx(k) == 'continue') && toks[k + 1]?.type == 'identifier' && !newline(k + 1)) skip.add(k + 1);
    if(toks[k].type == 'identifier' && is(k + 1, ':') && kind[lastBrace(k)] == 'block' && (is(k - 1, ';') || is(k - 1, '}') || is(k - 1, '{') || k == 0 || newline(k)) && !is(k - 1, '?')) skip.add(k);
  }

  function lastBrace(k) {
    let depth = 0;

    for(let j = k - 1; j >= 0; j--) {
      if(toks[j].type == 'punctuator' && lx(j) == '}') depth++;
      else if(toks[j].type == 'punctuator' && lx(j) == '{') {
        if(depth == 0) return j;
        depth--;
      }
    }

    return -1;
  }

  // names bound by a pattern in [from, to), defaults skipped:
  //   a, {a, b: c}, [x, ...r]
  const bindings = (from, to) => {
    const names = [];

    for(let k = from; k < to; ) {
      const t = toks[k];

      if(is(k, '=')) {
        while(k < to && !is(k, ',')) k = isOpen(toks[k]) && match[k] > k ? match[k] + 1 : k + 1;
        continue;
      }
      if(nameAt(k) && !is(k + 1, ':') && !is(k - 1, '.')) names.push(k);
      k++;
    }

    return names;
  };

  // the function-like scopes: params and body of functions, arrows and methods
  const scopes = [];
  const addScope = (from, to, params, self) => scopes.push({ from, to, params, self, names: new Set() });

  for(let k = 0; k < n; k++) {
    const t = toks[k];

    if(t.type == 'keyword' && t.lexeme == 'function' && lx(k - 1) != '.') {
      let j = k + 1;

      if(is(j, '*')) j++;

      const named = nameAt(j) && is(j + 1, '(') ? j : -1;

      if(named >= 0) {
        skip.add(named);
        j++;
      }
      if(is(j, '(') && is(match[j] + 1, '{')) addScope(j, match[match[j] + 1], [j + 1, match[j]], EXPR_BEFORE.has(lx(k - 1)) || (lx(k - 1) == 'async' && EXPR_BEFORE.has(lx(k - 2))) ? named : -1);
    } else if(t.type == 'punctuator' && t.lexeme == '{' && is(k - 1, 'static') && match[k] > k) {
      addScope(k, match[k], [k, k], -1);
    } else if(t.type == 'punctuator' && t.lexeme == '=>') {
      let s;

      if(is(k - 1, ')')) s = [match[k - 1], k - 1];
      else if(nameAt(k - 1)) s = [k - 1, k];

      if(!s) continue;

      const pFrom = s[0] == k - 1 && !is(k - 1, ')') ? k - 1 : s[0];
      let e = k + 1;

      if(is(e, '{')) e = match[e];
      else
        while(e < n && !is(e, ',') && !is(e, ';') && !(isClose(toks[e]) && match[e] < k) && !(newline(e) && !OPEN_END.has(lx(e - 1)) && !CONTINUES.has(lx(e)))) e = isOpen(toks[e]) && match[e] > e ? match[e] + 1 : e + 1;

      addScope(pFrom, Math.max(e - 1, k), is(k - 1, ')') ? [s[0] + 1, s[1]] : [k - 1, k], -1);
    } else if(t.type == 'punctuator' && t.lexeme == '(' && match[k] > 0 && is(match[k] + 1, '{') && k > 0) {
      const p = toks[k - 1];

      if(p.type == 'identifier' || p.type == 'keyword' || p.type == 'privateIdentifier' || p.type == 'stringLiteral' || p.type == 'numericLiteral' || (p.lexeme == ']' && match[k - 1] >= 0)) {
        let m = p.lexeme == ']' && p.type == 'punctuator' ? match[k - 1] : k - 1;

        while(is(m - 1, 'static') || is(m - 1, 'get') || is(m - 1, 'set') || is(m - 1, 'async') || is(m - 1, '*')) m--;
        if(is(m - 1, '{') || is(m - 1, ',') || is(m - 1, ';') || is(m - 1, '}') || m == 0) if (kind[lastBrace(k)] == 'object' || kind[lastBrace(k)] == 'class') addScope(k, match[match[k] + 1], [k + 1, match[k]], -1);
      }
    }
  }

  // names a function declares: params, const, let and var, function and
  // class declarations, catch params
  scopes.sort((a, b) => a.from - b.from || b.to - a.to);

  const scopeAt = new Int32Array(n).fill(-1),
    open2 = [];

  scopes.forEach((s, i) => {
    while(open2.length && scopes[open2.at(-1)].to < s.from) open2.pop();
    s.parent = open2.length ? open2.at(-1) : -1;
    open2.push(i);
    for(let k = s.from; k <= s.to && k < n; k++) scopeAt[k] = i;
  });

  for(const s of scopes) {
    for(const b of bindings(s.params[0], s.params[1])) s.names.add(lx(b));
    if(s.self >= 0) s.names.add(lx(s.self));
  }

  const declaredHere = (k, set) => {
    const kw = lx(k);

    if(toks[k].type != 'keyword') return;

    if(kw == 'const' || kw == 'let' || kw == 'var') {
      let j = k + 1;

      for(;;) {
        const from = j;

        j = is(j, '{') || is(j, '[') ? match[j] + 1 : j + 1;
        for(const b of bindings(from, j)) set.add(lx(b));
        if(is(j, '=')) while(j < n && !is(j, ',') && !is(j, ';') && !(newline(j) && !OPEN_END.has(lx(j - 1)) && !CONTINUES.has(lx(j))) && !(isClose(toks[j]) && match[j] < j)) j = isOpen(toks[j]) && match[j] > j ? match[j] + 1 : j + 1;
        if(!is(j, ',')) break;
        j++;
      }
    } else if((kw == 'class' || kw == 'function') && lx(k - 1) != '.' && !EXPR_BEFORE.has(lx(k - 1))) {
      const j = is(k + 1, '*') ? k + 2 : k + 1;

      if(nameAt(j)) set.add(lx(j));
    } else if(kw == 'catch' && lx(k - 1) != '.' && is(k + 1, '(')) for(const b of bindings(k + 2, match[k + 1])) set.add(lx(b));
  };

  for(let k = 0; k < n; k++) if(scopeAt[k] >= 0) declaredHere(k, scopes[scopeAt[k]].names);

  // the module-scope statements: what each declares, and who owns the
  // tokens in it
  const decls = [],
    exported = new Set(),
    owner = new Array(n),
    hidden = new Array(n),
    declTok = new Set();

  const declare = (k, kindName, stmt, extra = {}) => {
    declTok.add(k);
    decls.push({ name: lx(k), tok: toks[k], kind: kindName, stmt, extra });
  };

  const valueKind = (from, to) => {
    let j = from;

    if(lx(j) == 'async' && toks[j].type == 'keyword' && (lx(j + 1) == 'function' || is(j + 1, '(') || nameAt(j + 1))) j++;
    // the function or class has to be the whole initializer:
    //   async function() {}.constructor  is data
    const body = (from, kw) => {
      let b = from;

      while(b < to && !is(b, '{')) b = isOpen(toks[b]) && match[b] > b ? match[b] + 1 : b + 1;

      const after = b < to ? match[b] + 1 : to;

      return b < to && (after >= to || (is(after, ';') && after + 1 >= to)) ? kw : 'data';
    };

    if(lx(j) == 'function') return body(j, 'function');
    if(lx(j) == 'class') return body(j, 'class');
    if(nameAt(j) && is(j + 1, '=>')) return is(j + 2, '{') ? body(j + 2, 'function') : 'function';
    if(is(j, '(') && match[j] > 0 && is(match[j] + 1, '=>')) return is(match[j] + 2, '{') ? body(match[j] + 2, 'function') : 'function';

    return 'data';
  };

  for(let k = 0; k < n; ) {
    const e = Math.max(statementEnd(k), k + 1);
    const stmt = [toks[k].charPos, toks[e - 1].charPos + toks[e - 1].charLength];
    let h = k,
      isExport = false;

    if(lx(h) == 'export' && toks[h].type == 'keyword') {
      isExport = true;
      h++;
      if(lx(h) == 'default') h++;
    }
    if(lx(h) == 'async' && lx(h + 1) == 'function') h++;

    const before = decls.length;
    const kw = toks[h]?.type == 'keyword' || toks[h]?.type == 'identifier' ? lx(h) : '';

    if(kw == 'function' || (kw == 'class' && nameAt(h + 1) && lx(h + 1) != 'extends')) {
      const j = kw == 'function' && is(h + 1, '*') ? h + 2 : h + 1;

      if(nameAt(j) && (kw == 'class' || is(j + 1, '('))) {
        declare(j, kw == 'function' ? 'function' : 'class', stmt);
        for(let i = k; i < e; i++) owner[i] = lx(j);
        if(isExport) exported.add(lx(j));
      }
    } else if(kw == 'const' || kw == 'let' || kw == 'var') {
      let j = h + 1;

      for(;;) {
        const from = j;

        j = is(j, '{') || is(j, '[') ? match[j] + 1 : j + 1;

        const names = bindings(from, j);
        let initFrom = -1,
          end = e;

        if(is(j, '=')) {
          initFrom = j + 1;
          for(j = initFrom; j < e && !is(j, ','); ) j = isOpen(toks[j]) && match[j] > j ? match[j] + 1 : j + 1;
          end = j;
        }

        const vk = initFrom >= 0 ? valueKind(initFrom, end) : 'data';

        for(const b of names) {
          declare(b, vk, stmt);
          if(isExport) exported.add(lx(b));
        }
        for(let i = from; i < end; i++) owner[i] = names.length ? lx(names[0]) : undefined;
        if(!is(j, ',') || j >= e) break;
        j++;
      }
    } else if(kw == 'import' && !is(h + 1, '(') && !is(h + 1, '.') && !is(h + 1, ':')) {
      let j = h + 1;
      const module = toks[e - 1]?.type == 'stringLiteral' || toks.slice(h, e).some(t => t.type == 'stringLiteral') ? toks.slice(h, e).find(t => t.type == 'stringLiteral').lexeme.slice(1, -1) : '';

      while(j < e && lx(j) != 'from' && toks[j].type != 'stringLiteral') {
        if(is(j, '{')) {
          for(let i = j + 1; i < match[j]; i++) {
            if(!nameAt(i) && toks[i].type != 'stringLiteral' && toks[i].type != 'keyword') continue;
            if(is(i + 1, ',') || is(i + 1, '}') || i + 1 == match[j]) declare(i, 'import', stmt, { module, imported: lx(i) });
            else if(lx(i + 1) == 'as') {
              declare(i + 2, 'import', stmt, { module, imported: lx(i) });
              i += 2;
            }
          }
          j = match[j] + 1;
        } else if(is(j, '*') && lx(j + 1) == 'as') {
          declare(j + 2, 'import', stmt, { module, imported: '*' });
          j += 3;
        } else if(nameAt(j) && lx(j) != 'from') {
          declare(j, 'import', stmt, { module, imported: 'default' });
          j++;
        } else j++;
      }
    } else if(isExport && is(h, '{') && !is(h - 1, 'default') && !toks.slice(h, e).some(t => t.lexeme == 'from' && t.type == 'keyword')) {
      for(let i = h + 1; i < match[h]; i++) if(nameAt(i) && lx(i - 1) != 'as' && !(lx(i - 1) == 'as')) {
        exported.add(lx(i));
        if(lx(i + 1) == 'as') i += 2;
      }
    } else {
      // another statement: what it declares hides module names inside it
      const names = new Set();

      if(isExport && nameAt(h) && (e == h + 1 || (e == h + 2 && is(h + 1, ';')))) exported.add(lx(h));
      for(let i = k; i < e; i++) if(scopeAt[i] < 0) declaredHere(i, names);
      for(let i = k; i < e; i++) hidden[i] = names;
    }

    k = e;
  }

  const refs = [],
    shadowed = new Set();

  // the bracket that directly encloses token k, -1 at the top level
  const enclosing = k => {
    let i = k - 1;

    while(i >= 0 && !isOpen(toks[i])) i = isClose(toks[i]) && match[i] >= 0 ? match[i] - 1 : i - 1;
    return i;
  };

  for(let k = 0; k < n; k++) {
    if(!nameAt(k) || skip.has(k) || declTok.has(k) || is(k - 1, '.') || is(k - 1, '?.')) continue;

    const name = lx(k);
    let sc = scopeAt[k],
      hide = hidden[k]?.has(name);

    for(; sc >= 0 && !hide; sc = scopes[sc].parent) hide = scopes[sc].names.has(name);
    if(hide) {
      shadowed.add(name);
      continue;
    }

    const shorthand = (is(k - 1, '{') || is(k - 1, ',')) && (is(k + 1, ',') || is(k + 1, '}')) && kind[enclosing(k)] == 'object';

    refs.push({ tok: toks[k], owner: owner[k], shorthand });
  }

  return { decls, refs, exported, shadowed, toks };
}

/**
 * findUses: where the module-scope names of one JS source are used, for
 * rewriting them.
 *
 *   string  source   JS source text
 *   string  file     file name in errors
 *
 *   returns { refs, exported, shadowed, toks }
 *           refs      { tok, shorthand }, shorthand for the a of { a }
 *           exported  Set of names an export list or declaration exports
 *           shadowed  Set of names a local declaration hides somewhere
 *
 * throws the lexer's exception on a source it cannot read.
 */
export function findUses(source, file) {
  const { refs, exported, shadowed, toks } = analyze(source, file);

  if(toks.error) throw toks.error;

  return { refs, exported, shadowed, toks };
}

/**
 * findIdentifiers: adds the declarations, imports, exports and uses of one
 * JS source to an identifier index, the same records as lang/c.js.
 *
 * Only module-scope names are declared, with kind function (also a const
 * bound to a function or arrow), class, data or import. A use has in set
 * to the module-scope binding that contains it. Lexer based, so the scopes
 * are approximate: parameters and local declarations hide a module name
 * for the whole function that holds them.
 *
 *   string  source   JS source text
 *   string  file     file name in the records
 *   Map     ids      index to add to, default a new one
 *   returns Map      name to { declaration, prototype, references }
 */
export function findIdentifiers(source, file, ids = new Map()) {
  const entry = name => ids.get(name) ?? ids.set(name, { name, declaration: null, prototype: [], references: [] }).get(name);
  const { decls, refs, exported } = analyze(source, file);

  for(const d of decls) {
    const e = entry(d.name);

    if(!e.declaration) e.declaration = { kind: d.kind, ...position(d.tok, file), ...d.extra };
  }
  for(const r of refs) entry(r.tok.lexeme).references.push({ ...position(r.tok, file), ...(r.owner ? { in: r.owner } : {}) });
  for(const name of exported) if(ids.get(name)?.declaration) ids.get(name).declaration.exported = true;

  return ids;
}

/**
 * findFunctions: the module-scope functions of a JS source, function
 * declarations and consts bound to a function or arrow.
 *
 *   returns { name, line, column, start, end }[]
 *           start and end are the offsets of the statement
 */
export function findFunctions(source, file) {
  return analyze(source, file)
    .decls.filter(d => d.kind == 'function')
    .map(d => ({ name: d.name, line: d.tok.loc.line, column: d.tok.loc.column, start: d.stmt[0], end: d.stmt[1] }));
}

/**
 * scan: one identifier index over many JS files.
 *
 *   string[]  files   JS sources, read with fs
 *   returns   Map     see findIdentifiers()
 */
export function scan(files) {
  const ids = new Map();

  for(const f of files) findIdentifiers(fs.readFileSync(f, 'utf8'), f, ids);

  return ids;
}

/**
 * unusedFunctions: module-scope functions that are not exported and that
 * nothing in the index references, a call to themselves excepted.
 *
 *   Map     ids       index from scan() or lang/js/estree.js
 *   returns { name, file, line, column }[]  sorted by position
 */
export function unusedFunctions(ids) {
  const out = [];

  for(const e of ids.values()) {
    const d = e.declaration;

    if(d?.kind == 'function' && !d.exported && !e.references.some(r => r.in != e.name)) out.push({ name: e.name, file: d.file, line: d.line, column: d.column });
  }

  return out.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
}
