/* lang/c.js: C/C++ source introspection on top of lexer/c.js.
 * exports: lex, findFunctions, findTypes, findDefines, findDirectives,
 *   evalCondition, inactiveLines, parseDefines, formatDefines,
 *   findIdentifiers, classifyStatement (one scanner each), macros, scan
 *   (files into one index), dependencies, callees, callers, reachable,
 *   unreachable (graph over the index), isDefined, unusedFunctions,
 *   unimplemented (queries), placed, placedIdentifier, endPos (records as
 *   the --loc modes of extract-c.js report them).
 * rule: lexer based and tolerant, no compiler, no terminal, no std or os. */
import CLexer from 'lexer/c.js';
import { foldDirectives } from 'lexer/cpp.js';
import { utf16Positions } from 'lexer/offsets.js';
import * as fs from 'fs';
import { progress } from './progress.js';
import { ENTRY, callees, callers, dependencies, isDefined, reachable, unreachable } from 'lang/graph.js';
import { resetGraph } from 'lang/graph.js';
export { ENTRY, callees, callers, dependencies, isDefined, reachable, unreachable };

const COMMENT = new Set(['singleLineComment', 'multiLineComment']);

/* the file names of C and C++: translation units, and those plus headers */
export const C_UNIT = /\.(c|cc|cpp|cxx)$/i,
  C_FILE = /\.(c|cc|cpp|cxx|h|hh|hpp|hxx)$/i;

/* index record -> the positions of all its function definitions */
const definitions = new WeakMap();
const definitionsOf = e => definitions.get(e) ?? definitions.set(e, []).get(e);
const AGG = new Set(['struct', 'union', 'class']);
const QUAL = new Set(['const', 'volatile', 'restrict', 'static', 'extern', 'register', 'inline', 'auto', 'typedef', 'friend', 'constexpr', 'mutable']);
const ACCESS = new Set(['public', 'private', 'protected']);
const ANNOTATION = new Set(['__attribute__', '__declspec']);
const TRAILING = new Set(['const', 'noexcept', 'override', 'final']);
const OPENERS = new Set(['(', '[', '{']);
const CLOSERS = new Set([')', ']', '}']);

// LP64 (x86_64 Linux) sizes, each entry is [size, alignment]
const PRIM = {
  char: [1, 1],
  short: [2, 2],
  'short int': [2, 2],
  int: [4, 4],
  long: [8, 8],
  'long int': [8, 8],
  'long long': [8, 8],
  'long long int': [8, 8],
  float: [4, 4],
  double: [8, 8],
  'long double': [16, 16],
  _Bool: [1, 1],
  bool: [1, 1],
  wchar_t: [4, 4],
  int8_t: [1, 1],
  uint8_t: [1, 1],
  int16_t: [2, 2],
  uint16_t: [2, 2],
  int32_t: [4, 4],
  uint32_t: [4, 4],
  int64_t: [8, 8],
  uint64_t: [8, 8],
  size_t: [8, 8],
  ssize_t: [8, 8],
  ptrdiff_t: [8, 8],
  intptr_t: [8, 8],
  uintptr_t: [8, 8],
  off_t: [8, 8],
  time_t: [8, 8],
};

export function lex(source, filename) {
  const lexer = new CLexer(source, undefined, filename);
  const toks = [],
    utf16 = utf16Positions(source);
  let tok,
    n = 0;
  while((tok = lexer.nextToken())) {
    if(!(n++ & 1023)) progress(false, n > 1 ? tok.charPos / source.length : undefined, filename && `lexing ${filename}`);
    if(tok.type != 'whitespace') toks.push(utf16(tok));
  }
  return foldDirectives(toks, source, filename);
}

/* bodyEnd: index of the brace closing the body opened at toks[j], or -1.
 *   braces match by depth, an #else or #elif branch is not counted
 *   a } in column 1 followed by a token in column 1 ends it at once */
function bodyEnd(toks, j) {
  const alt = [];
  let depth = 0,
    skipping = false;

  for(let k = j; k < toks.length; k++) {
    const t = toks[k];

    if(t.type == 'preprocessor') {
      const w = /^#\s*(\w+)/.exec(t.lexeme)?.[1];

      if(w == 'if' || w == 'ifdef' || w == 'ifndef') alt.push(false);
      else if((w == 'else' || w == 'elif' || w == 'elifdef' || w == 'elifndef') && alt.length) alt[alt.length - 1] = true;
      else if(w == 'endif') alt.pop();

      skipping = alt.includes(true);
      continue;
    }

    if(skipping) continue;

    if(t.type == 'lbrace') depth++;
    else if(t.type == 'rbrace') {
      if(--depth == 0) return k;
      if(t.loc.column == 1 && (!toks[k + 1] || toks[k + 1].loc.column == 1)) return k;
    }
  }

  return -1;
}

/**
 * findFunctions: the function definitions of a source, found by heuristic.
 * A ')' followed by '{' starts a body, see bodyEnd for its end. start and
 * end are source offsets, from the declaration start (leading comments
 * included) to the closing brace.
 */
export function findFunctions(source, filename) {
  const toks = lex(source, filename);
  const end = t => t.charPos + t.charLength;
  const funcs = [];
  let boundary = 0; // index of first token after the previous top-level declaration

  for(let i = 0; i < toks.length; i++) {
    const t = toks[i];

    if(t.type == 'preprocessor' || t.type == 'semi') {
      boundary = i + 1;
      continue;
    }

    if(t.type != 'rparen') continue;

    let j = i + 1;
    while(j < toks.length && (COMMENT.has(toks[j].type) || TRAILING.has(toks[j].lexeme))) j++;
    if(toks[j]?.type != 'lbrace') continue;

    let k = bodyEnd(toks, j);
    if(k < 0) break;

    let close = i,
      n;

    /* int f(void) __attribute__((unused)): step back to the ( ) before */
    for(;;) {
      let depth = 0,
        p = close;

      for(; p >= 0; p--) {
        if(toks[p].type == 'rparen') depth++;
        else if(toks[p].type == 'lparen' && --depth == 0) break;
      }

      n = p - 1;
      while(n >= 0 && COMMENT.has(toks[n].type)) n--;
      if(!ANNOTATION.has(toks[n]?.lexeme)) break;

      close = n - 1;
      while(close >= 0 && (COMMENT.has(toks[close].type) || TRAILING.has(toks[close].lexeme))) close--;
      if(toks[close]?.type != 'rparen') break;
    }

    if(n < boundary || toks[n]?.type != 'identifier' || ANNOTATION.has(toks[n].lexeme)) continue;

    let s = boundary;
    while(s < n && COMMENT.has(toks[s].type)) s++;

    funcs.push({
      name: toks[n].lexeme,
      line: toks[n].loc.line,
      column: toks[n].loc.column,
      start: toks[boundary].charPos,
      end: end(toks[k]),
      nameStart: toks[n].charPos,
      declStart: toks[s].charPos,
      declStartLine: toks[s].loc.line,
      endLine: toks[k].loc.line,
    });

    i = k;
    boundary = k + 1;
  }

  return funcs;
}

/**
 * findPrototypes: the top level declarations name(...); of a source, with
 * the record fields of findFunctions. start equals declStart.
 */
export function findPrototypes(source, filename) {
  const toks = lex(source, filename).filter(t => !COMMENT.has(t.type) && t.type != 'preprocessor');
  const out = [];
  let depth = 0;
  for(let i = 0; i < toks.length; i++) {
    const t = toks[i];

    if(t.type == 'lbrace') depth++;
    else if(t.type == 'rbrace') depth--;
    if(depth != 0 || t.type != 'identifier' || toks[i + 1]?.type != 'lparen') continue;

    const after = skipParens(toks, i + 1);

    if(after == -1) continue;
    if(ANNOTATION.has(t.lexeme)) {
      i = after - 1;
      continue;
    }

    const semi = skipQualifiers(toks, after);

    if(toks[semi]?.type != 'semi') continue;

    let s = i - 1;
    while(s >= 0 && toks[s].type != 'rbrace' && toks[s].type != 'semi') s--;

    const first = toks[s + 1],
      last = toks[semi],
      end = last.charPos + last.charLength;

    out.push({ name: t.lexeme, line: t.loc.line, column: t.loc.column, start: first.charPos, end, nameStart: t.charPos, declStart: first.charPos, declStartLine: first.loc.line, endLine: last.loc.line });
    i = semi;
  }

  return out;
}
/**
 * skipParens: the index past the ) matching toks[i], or -1.
 */
export function skipParens(toks, i) {
  let depth = 0;

  do {
    if(toks[i].type === 'lparen') depth++;
    else if(toks[i].type === 'rparen') depth--;
    i++;
  } while(i < toks.length && depth > 0);

  return depth === 0 ? i : -1;
}
/**
 * skipQualifiers: the index past const and __attribute__((...)) at toks[i].
 */
export function skipQualifiers(toks, i) {
  for(;;) {
    if(toks[i]?.type === 'const') {
      i++;
      continue;
    }

    if(toks[i]?.type === 'identifier' && toks[i + 1]?.type === 'lparen') {
      const j = skipParens(toks, i + 1);

      if(j === -1) break;
      i = j;
      continue;
    }

    return i;
  }

  return i;
}
function matching(ts, i) {
  let d = 0;
  for(let j = i; j < ts.length; j++) {
    if(OPENERS.has(ts[j].lexeme)) d++;
    else if(CLOSERS.has(ts[j].lexeme) && --d == 0) return j;
  }
  return ts.length - 1;
}

function splitTop(ts, sep) {
  const parts = [];
  let cur = [],
    d = 0;
  for(const t of ts) {
    if(OPENERS.has(t.lexeme)) d++;
    else if(CLOSERS.has(t.lexeme)) d--;
    if(d == 0 && t.lexeme == sep) {
      parts.push(cur);
      cur = [];
      continue;
    }
    cur.push(t);
  }
  if(cur.length) parts.push(cur);
  return parts;
}

function isFuncBrace(ts, j) {
  let p = j - 1;
  while(p >= 0 && ['const', 'noexcept', 'override', 'final'].includes(ts[p].lexeme)) p--;
  return ts[p]?.lexeme == ')';
}

/* statements: yields the statements at depth 0 that end in a semicolon.
 * A function definition yields its signature with fn set to true and the
 * tokens between the braces as body. */
function* statements(ts) {
  let i = 0;

  while(i < ts.length) {
    const l = ts[i].lexeme;

    if(l == '}' || l == ';') {
      i++;
      continue;
    }

    if(l == 'namespace' || (l == 'extern' && ts[i + 1]?.type == 'string_literal' && ts[i + 2]?.lexeme == '{')) {
      while(i < ts.length && ts[i].lexeme != '{') i++;
      i++;
      continue;
    }

    let j = i,
      done = false;
    for(; j < ts.length; j++) {
      const t = ts[j].lexeme;
      if(t == '(' || t == '[') j = matching(ts, j);
      else if(t == '{') {
        const fn = isFuncBrace(ts, j);
        const sig = ts.slice(i, j);
        const open = j;
        j = matching(ts, j);
        if(fn) {
          sig.fn = true;
          sig.body = ts.slice(open + 1, j);
          yield sig;
          i = j + 1;
          done = true;
          break;
        }
      } else if(t == ';') {
        yield ts.slice(i, j);
        i = j + 1;
        done = true;
        break;
      }
    }

    if(!done) {
      yield ts.slice(i);
      break;
    }
  }
}

const num = ts => {
  if(!ts.length) return 0;
  if(ts.length > 1) return null;
  const v = Number(ts[0].lexeme.replace(/[uUlL]+$/, ''));
  return isNaN(v) ? null : v;
};

const alignUp = (n, a) => Math.ceil(n / a) * a;

/* endOf: { endLine, endColumn }, the position just past the last token
 * of toks. */
const endOf = toks => {
  const last = toks.reduce((a, t) => (t.charPos > a.charPos ? t : a));
  return { endLine: last.loc.line, endColumn: last.loc.column + last.charLength };
};

const mk = (name, type, size, align, line, extra) => {
  const desc = { name, type, size, align, line, methods: [], getters: [], setters: [], fields: [], prototypeChain: [], ...extra };
  for(const key of ['methods', 'getters', 'setters', 'fields', 'prototypeChain']) if(!desc[key]?.length) delete desc[key];
  return desc;
};

const leading = ts => {
  const set = new Set();
  let i = 0;
  while(i < ts.length && QUAL.has(ts[i].lexeme)) set.add(ts[i++].lexeme);
  return { i, set };
};

function baseOf(spec, reg, text) {
  const words = spec.map(t => t.lexeme).filter(w => !QUAL.has(w) && w != 'signed' && w != 'unsigned');
  const key = words.join(' ') || 'int';
  const hit = PRIM[key] ? { size: PRIM[key][0], align: PRIM[key][1] } : reg.get(key);
  return { size: hit?.size ?? null, align: hit?.align ?? null, text: text(spec) };
}

function parseDeclarator(part) {
  let t = part,
    bits;
  const dims = [];

  const c = t.findIndex(x => x.lexeme == ':');
  if(c >= 0) {
    bits = num(t.slice(c + 1));
    t = t.slice(0, c);
  }

  while(t.at(-1)?.lexeme == ']') {
    const o = t.findLastIndex(x => x.lexeme == '[');
    dims.unshift(num(t.slice(o + 1, -1)));
    t = t.slice(0, o);
  }

  const p = t.findIndex(x => x.lexeme == '(');
  if(p >= 0 && t[p + 1]?.lexeme == '*') return { name: t.slice(p + 2).find(x => x.type == 'identifier')?.lexeme ?? null, stars: 1, dims, bits, fnptr: true };

  const last = t.at(-1);
  return { name: last?.type == 'identifier' ? last.lexeme : null, stars: t.filter(x => x.lexeme == '*').length, dims, bits, fnptr: false };
}

function sized(base, d) {
  const ptr = d.fnptr || d.stars > 0;
  let size = ptr ? 8 : base.size;
  for(const n of d.dims) size = size == null || n == null ? null : size * n;

  const type = base.text + (d.fnptr ? ' (*)()' : d.stars ? ' ' + '*'.repeat(d.stars) : '') + d.dims.map(n => `[${n || ''}]`).join('');
  return { name: d.name, type, size, align: ptr ? 8 : base.align, bits: d.bits };
}

// bitfields follow SysV x86_64 (GCC) packing: none may cross a boundary
// of the size of its declared type
function layout(kind, members) {
  const fields = [];
  let cursor = 0, // bit position
    maxSize = 0,
    maxAlign = 1,
    known = true;

  for(const m of members) {
    const isBits = m.bits !== undefined;
    if(m.align && !(isBits && m.name == null)) maxAlign = Math.max(maxAlign, m.align);

    const field = { name: m.name, type: m.type, offset: null, size: m.size };

    if(isBits) field.bits = m.bits;
    if(m.fields) field.fields = m.fields;

    if(m.size == null || m.align == null || (isBits && m.bits == null)) known = false;

    if(known) {
      if(isBits) {
        const unit = m.size * 8;
        if(m.bits == 0) cursor = alignUp(cursor, unit);
        else {
          if(kind == 'union') cursor = 0;
          else if(Math.floor(cursor / unit) != Math.floor((cursor + m.bits - 1) / unit)) cursor = alignUp(cursor, unit);
          field.offset = Math.floor(cursor / 8);
          field.bitOffset = cursor % 8;
          cursor += m.bits;
          if(kind == 'union') {
            maxSize = Math.max(maxSize, Math.ceil(m.bits / 8));
            cursor = 0;
          }
        }
        if(m.bits == 0) delete field.bits;
      } else if(kind == 'union') {
        field.offset = 0;
        maxSize = Math.max(maxSize, m.size);
      } else {
        field.offset = alignUp(Math.ceil(cursor / 8), m.align);
        cursor = (field.offset + m.size) * 8;
      }
    }
    fields.push(field);
  }

  return { fields, align: maxAlign, size: known ? alignUp(kind == 'union' ? maxSize : Math.ceil(cursor / 8), maxAlign) : null };
}

/**
 * parseAggregate: parses struct, union, class or enum, an optional tag
 * and bases, then a body in braces, starting at ts[k]. desc is null when
 * there is no body (a forward declaration, or struct X var), the caller
 * then falls back.
 */
function parseAggregate(ts, k, reg, text) {
  const kind = ts[k].lexeme;
  let i = k + 1;

  if(kind == 'enum' && (ts[i]?.lexeme == 'class' || ts[i]?.lexeme == 'struct')) i++;
  while(ts[i]?.lexeme == '__attribute__') i = matching(ts, i + 1) + 1;

  let tag = null;
  if(ts[i]?.type == 'identifier') tag = ts[i++].lexeme;

  if(ts[i]?.lexeme == ':') while(i < ts.length && ts[i].lexeme != '{') i++;
  if(ts[i]?.lexeme != '{') return { tag, desc: null, next: i };

  const close = matching(ts, i);
  const body = ts.slice(i + 1, close);
  const { line, column } = ts[k].loc;
  const offset = ts[k].charPos,
    end = ts[close].charPos + ts[close].charLength,
    endLine = ts[close].loc.line,
    endColumn = ts[close].loc.column + ts[close].charLength;
  let desc;

  if(kind == 'enum') {
    desc = mk(tag, kind, 4, 4, line, { column, offset, end, endLine, endColumn, fields: splitTop(body, ',').map(p => ({ name: p[0].lexeme })) });
  } else {
    const members = [],
      methods = [];

    for(let s of statements(body)) {
      while(ACCESS.has(s[0]?.lexeme) && s[1]?.lexeme == ':') s = s.slice(2);
      if(!s.length || s[0].lexeme == 'using' || leading(s).set.has('static') || leading(s).set.has('typedef') || leading(s).set.has('friend')) continue;

      const d = parseDeclaration(s, reg, text);

      if(d.method) {
        methods.push({ name: d.method });
        continue;
      }

      if(!d.decls.length && d.base.desc && !d.base.desc.name) d.decls.push({ name: null, stars: 0, dims: [], bits: undefined, fnptr: false });

      for(const dd of d.decls) {
        const m = sized(d.base, dd);
        if(d.base.desc && !dd.stars) m.fields = d.base.desc.fields;
        members.push(m);
      }
    }

    const l = layout(kind, members);
    desc = mk(tag, kind, l.size, l.align, line, { column, offset, end, endLine, endColumn, fields: l.fields, methods });
  }

  if(tag) {
    reg.set(`${kind} ${tag}`, desc);
    if(kind != 'enum') reg.set(tag, desc);
  }

  return { tag, desc, next: close + 1 };
}

/**
 * parseDeclaration: splits a declaration into its base type and its
 * declarators. Returns { method } for a C++ member function, else
 * { base, decls }. An aggregate defined inline is pushed to out if given.
 */
function parseDeclaration(s, reg, text, out) {
  const i = leading(s).i;
  let base = null,
    rest;

  if(AGG.has(s[i]?.lexeme) || s[i]?.lexeme == 'enum') {
    const r = parseAggregate(s, i, reg, text);
    if(r.desc) {
      base = { size: r.desc.size, align: r.desc.align, text: `${r.desc.type} ${r.desc.name ?? '<anonymous>'}`, desc: r.desc };
      rest = s.slice(r.next);
      out?.push(r.desc);
    }
  }

  if(!base) {
    const p0 = splitTop(s.slice(i), ',')[0] ?? [];
    const paren = p0.findIndex(t => t.lexeme == '(');

    if(paren >= 0 && p0[paren + 1]?.lexeme != '*') return { method: p0[paren - 1]?.lexeme ?? '' };

    let e = p0.length;
    if(paren >= 0) e = paren;
    else {
      const c = p0.findIndex(t => t.lexeme == ':');
      if(c >= 0) e = c;
      while(p0[e - 1]?.lexeme == ']') e = p0.slice(0, e).findLastIndex(t => t.lexeme == '[');
      if(p0[e - 1]?.type == 'identifier') e--;
      while(e > 0 && (p0[e - 1].lexeme == '*' || p0[e - 1].lexeme == '&' || QUAL.has(p0[e - 1].lexeme))) e--;
    }

    base = baseOf(s.slice(i, i + e), reg, text);
    rest = s.slice(i + e);
  }

  return { base, decls: splitTop(rest, ',').map(parseDeclarator) };
}

/* findTypes: the struct, union, class and enum definitions, typedefs and
 * using aliases at file scope, with member offsets and sizes. */
export function findTypes(source, filename) {
  const ts = lex(source, filename).filter(t => !COMMENT.has(t.type) && t.type != 'preprocessor');
  const text = toks => (toks.length ? source.slice(toks[0].charPos, toks.at(-1).charPos + toks.at(-1).charLength).replace(/\s+/g, ' ') : '');
  const reg = new Map(),
    out = [];

  for(let s of statements(ts)) {
    if(s.fn || !s.length) continue;

    const isUsing = s[0].lexeme == 'using' && s[1]?.lexeme != 'namespace' && s[2]?.lexeme == '=';
    if(isUsing) s = [...s.slice(3), s[1]];

    const q = leading(s);
    const isTypedef = isUsing || q.set.has('typedef');

    if(!isTypedef && !AGG.has(s[q.i]?.lexeme) && s[q.i]?.lexeme != 'enum') continue;

    const d = parseDeclaration(s, reg, text, out);
    if(d.method || !isTypedef) continue;

    const named = d.base.desc && !d.base.desc.name ? d.decls.find(x => x.name && !x.stars && !x.fnptr) : null;
    if(named) {
      d.base.desc.name = named.name;
      d.base.text = `${d.base.desc.type} ${named.name}`;
      reg.set(named.name, d.base.desc);
    }

    for(const dd of d.decls) {
      if(!dd.name || dd === named) continue;
      const m = sized(d.base, dd);
      reg.set(dd.name, m);
      out.push(
        mk(dd.name, 'typedef', m.size, m.align, s[0].loc.line, {
          column: s[0].loc.column,
          offset: Math.min(...s.map(t => t.charPos)),
          end: Math.max(...s.map(t => t.charPos + t.charLength)),
          ...endOf(s),
          target: m.type,
        }),
      );
    }
  }

  return out;
}

const TYPE_START = new Set(['void', 'char', 'short', 'int', 'long', 'float', 'double', 'signed', 'unsigned', '_Bool', 'struct', 'union', 'enum', ...QUAL]);
const TAG_KINDS = new Set(['struct', 'union', 'class', 'enum']);
const CAST_PREFIX = new Set(['const', 'volatile', 'struct', 'union', 'enum', 'unsigned', 'signed']);
const HEADS = new Set(['if', 'while', 'for', 'switch', 'sizeof']);
const WEAK_KINDS = new Set([...TAG_KINDS, 'field']); // may be overridden by a later real declaration of the same name
const ATTRIBUTE = /^__(attribute|declspec|asm)/;

const isIdent = t => t?.type == 'identifier';

/* isDeclShape: type tokens then a name, followed by something a declarator
 * can continue with, so the C ambiguity a * b resolves to a declaration.
 * An open paren only counts at file scope, in a body a * b(c) is an
 * expression. */
function isDeclShape(ts, top) {
  // leading run of type tokens: identifiers (typedef names, macros), type
  // keywords and asterisks
  let i = 0;
  while(ts[i] && (isIdent(ts[i]) || ts[i].lexeme == '*' || TYPE_START.has(ts[i].lexeme))) i++;

  // a function pointer declarator after a type, as in Type (*fn)(...)
  if(i >= 1 && ts[i]?.lexeme == '(' && ts[i + 1]?.lexeme == '*' && (isIdent(ts[i - 1]) || ts[i - 1].lexeme == '*')) return true;

  return i >= 2 && isIdent(ts[i - 1]) && (ts[i] == undefined || ['=', ',', ';', '[', ':', ...(top ? ['('] : [])].includes(ts[i].lexeme));
}

/* parseParams: splits the inner tokens of a parameter list into the
 * parameter name tokens and the remaining type tokens. */
function parseParams(inner) {
  const names = [],
    types = [];

  for(const p of splitTop(inner, ',')) {
    // function pointer parameter: int (*fn)(int) is named by the identifier
    // inside the (*...) group
    const fp = p.findIndex((t, i) => t.lexeme == '(' && p[i + 1]?.lexeme == '*');
    if(fp >= 0) {
      const close = matching(p, fp);
      const nameTok = p.slice(fp + 2, close).find(isIdent);
      // the pointed-to function's own parameter names are not references either
      const inner = p[close + 1]?.lexeme == '(' ? parseParams(p.slice(close + 2, matching(p, close + 1))) : { names: [] };
      for(const t of p) (t === nameTok || inner.names.includes(t) ? names : types).push(t);
      continue;
    }

    let last = p.length - 1;
    while(p[last]?.lexeme == ']') last = p.slice(0, last).findLastIndex(t => t.lexeme == '[') - 1;

    const k = p.findLastIndex((t, i) => i <= last && isIdent(t));
    // the last identifier names the parameter unless it is the whole type,
    // as in Foo or struct Foo
    const named = k > 0 && k == last && !AGG.has(p[k - 1].lexeme) && p[k - 1].lexeme != 'enum';

    p.forEach((t, i) => {
      if(i == k && named) names.push(t);
      else types.push(t);
    });
  }

  return { names, types };
}

/* topGroups: the (...) groups at depth 0 of ts, as [openIndex, closeIndex]
 * pairs. */
function topGroups(ts) {
  const groups = [];
  for(let i = 0; i < ts.length; i++) {
    if(ts[i].lexeme == '(') {
      const e = matching(ts, i);
      groups.push([i, e]);
      i = e;
    } else if(ts[i].lexeme == '[' || ts[i].lexeme == '{') i = matching(ts, i);
  }
  return groups;
}

/* the lexer does not know every literal form (0b11u, 9ll): an identifier
 * glued to a number token is its tail. */
const isNumberSuffix = (prev, t) => /^(decimal|hexadecimal|octal|binary|float)/.test(prev?.type) && prev.charPos + prev.charLength == t.charPos;

/* refTokens: the identifier tokens of ts that are uses, not member names
 * after a dot or an arrow and not a leading label. */
function refTokens(ts) {
  const out = [];

  for(let i = 0; i < ts.length; i++) {
    const t = ts[i];

    // __attribute__((...)) and __declspec(...): annotations, not uses
    if(isIdent(t) && ATTRIBUTE.test(t.lexeme)) {
      if(ts[i + 1]?.lexeme == '(') i = matching(ts, i + 1);
      continue;
    }

    if(isIdent(t) && !isNumberSuffix(ts[i - 1], t) && ts[i - 1]?.lexeme != '.' && ts[i - 1]?.lexeme != '->' && !(i == 0 && ts[1]?.lexeme == ':')) out.push(t);
  }

  return out;
}

/* castTokens: the type names of the casts in ts, known from the tokens alone,
 * as in (T *)p, (T)x and struct T. */
function castTokens(ts) {
  const out = new Set();

  for(let i = 0; i < ts.length; i++) {
    const t = ts[i];

    if(!isIdent(t)) continue;

    let open = i - 1,
      close = i + 1,
      stars = 0;

    if(AGG.has(ts[open]?.lexeme) || ts[open]?.lexeme == 'enum') out.add(t);

    while(CAST_PREFIX.has(ts[open]?.lexeme)) open--;
    if(ts[open]?.lexeme != '(') continue;

    for(; ts[close]?.lexeme == '*' || CAST_PREFIX.has(ts[close]?.lexeme); close++) if(ts[close].lexeme == '*') stars++;
    if(ts[close]?.lexeme != ')') continue;

    /* (T *) is no expression, a bare (x) is a cast only before an operand
     * and not as the condition of a statement */
    const before = ts[open - 1],
      after = ts[close + 1];

    if(stars || (after && (isIdent(after) || /^[0-9"']/.test(after.lexeme)) && !isIdent(before) && !HEADS.has(before?.lexeme))) out.add(t);
  }

  return out;
}

/**
 * parseDecl: analyses one declaration-shaped statement, without its
 * trailing semicolon. Returns null if s is not a declaration, else
 * { declared, refs, params, types }. Never throws, an unrecognised shape adds
 * its identifiers to refs.
 *
 *   declared  [{ tok, kind }], kind prototype (function-ish), data,
 *             typedef or enumerator
 *   refs      every other identifier token used: types, initializers,
 *             array sizes, enumerator values, struct member types
 *   params    the parameter name tokens of a function declarator
 *   types     the tokens of refs that name a type
 */
function parseDecl(s, top) {
  const q = leading(s);
  if(!s.length || !(q.i > 0 || TYPE_START.has(s[0].lexeme) || isDeclShape(s, top))) return null;

  const declared = [],
    refs = [],
    params = [],
    types = new Set(),
    // declarations of an aggregate body, named once its own name is known
    members = [];
  let rest = s.slice(q.i),
    tag = null;

  if(AGG.has(rest[0]?.lexeme) || rest[0]?.lexeme == 'enum') {
    const isEnum = rest[0].lexeme == 'enum';
    let k = 1;
    tag = isIdent(rest[k]) ? rest[k++] : null;

    // struct S { ... } defines the tag, a lone struct S forward-declares it,
    // anything else uses it
    if(tag) {
      if(rest[k]?.lexeme == '{') declared.push({ tok: tag, kind: rest[0].lexeme });
      else if(k == rest.length) declared.push({ tok: tag, kind: 'prototype' });
      else refs.push(tag), types.add(tag);
    }

    if(rest[k]?.lexeme == '{') {
      const e = matching(rest, k);
      const inner = rest.slice(k + 1, e);

      for(const item of splitTop(inner, isEnum ? ',' : ';')) {
        if(isEnum) {
          if(isIdent(item[0])) declared.push({ tok: item[0], kind: 'enumerator' });
          refs.push(...refTokens(item.slice(1)));
        } else {
          const f = parseDecl(item);
          if(f) {
            refs.push(...f.refs);
            for(const t of f.types) types.add(t);
            members.push(...f.declared);
          } else refs.push(...refTokens(item));
        }
      }

      rest = rest.slice(e + 1);
    } else rest = rest.slice(k);
  }

  const isTypedef = q.set.has('typedef');

  for(const part of splitTop(rest, ',')) {
    const eq = part.findIndex(t => t.lexeme == '=');
    const decl = eq >= 0 ? part.slice(0, eq) : part;
    if(eq >= 0) refs.push(...refTokens(part.slice(eq + 1)));

    // a bitfield's width is not a declarator
    const colon = decl.findIndex(t => t.lexeme == ':');
    const dd = colon >= 0 ? decl.slice(0, colon) : decl;
    if(colon >= 0) refs.push(...refTokens(decl.slice(colon + 1)));

    const groups = topGroups(dd);
    const fnptr = groups.find(([o]) => dd[o + 1]?.lexeme == '*' && !isIdent(dd[o - 1]));
    // the function's own name(...) group, not an annotation macro before or
    // after it. Prefer a name that is not all caps, then the last group:
    //   FORMAT_STRING(2, 3) name(...)     name(...) FORMAT_STRING(3, 4)
    const candidates = groups.filter(([o]) => isIdent(dd[o - 1]) && !ATTRIBUTE.test(dd[o - 1].lexeme));
    const fnGroup = candidates.findLast(([o]) => !/^[A-Z_0-9]+$/.test(dd[o - 1].lexeme)) ?? candidates.at(-1);

    let name = null,
      kind = isTypedef ? 'typedef' : 'data',
      paramGroup = null;

    if(fnptr) {
      name = dd.slice(fnptr[0] + 1, fnptr[1]).find(isIdent) ?? null;
      paramGroup = groups[groups.indexOf(fnptr) + 1];
    } else if(fnGroup) {
      name = dd[fnGroup[0] - 1];
      if(!isTypedef) kind = 'prototype';
      paramGroup = fnGroup;
    } else {
      // last identifier outside any bracket: int *p, char buf[16], Foo bar
      for(let i = 0; i < dd.length; i++) {
        if(dd[i].lexeme == '[' || dd[i].lexeme == '(') i = matching(dd, i);
        else if(isIdent(dd[i])) name = dd[i];
      }
    }

    let params2 = null;
    if(paramGroup) {
      params2 = parseParams(dd.slice(paramGroup[0] + 1, paramGroup[1]));
      if(kind == 'prototype' || fnptr) params.push(...params2.names);
    }

    // extern int x declares without defining, like a prototype
    if(kind == 'data' && q.set.has('extern') && eq < 0) kind = 'prototype';

    if(name) declared.push({ tok: name, kind });

    for(const t of refTokens(dd)) {
      if(t === name) continue;
      if(params2 && params2.names.includes(t)) continue;
      refs.push(t);
      /* sizes and initializers follow the name, type names precede it */
      if(name && (t.charPos < name.charPos || params2?.types.includes(t))) types.add(t);
    }
  }

  // fields are named parent.field: the tag, else the typedef or variable
  // the aggregate is declared as
  if(members.length) {
    const parent = tag?.lexeme ?? declared.find(x => !TAG_KINDS.has(x.kind) && x.kind != 'enumerator')?.tok.lexeme ?? null;

    for(const x of members) {
      if(x.kind == 'enumerator' || TAG_KINDS.has(x.kind)) declared.push(x);
      else if(x.kind == 'field') declared.push(x.orphan && parent ? { ...x, name: `${parent}.${x.name}`, orphan: false } : x);
      else declared.push({ tok: x.tok, kind: 'field', name: parent ? `${parent}.${x.tok.lexeme}` : x.tok.lexeme, orphan: !parent });
    }
  }

  return { declared, refs, params, types };
}

/**
 * classifyStatement: classifies one statement, as source text or as tokens
 * without the trailing semicolon (or a signature carrying fn). Returns:
 *   function  has a body           prototype  declaration without a body
 *   typedef                        data       a variable
 *   type      a bare struct, union or enum definition, no declarator
 *   other     an expression or control statement
 */
export function classifyStatement(s) {
  if(typeof s == 'string') s = statements(lex(s, '<statement>').filter(t => !COMMENT.has(t.type) && t.type != 'preprocessor')).next().value ?? [];

  if(s.fn) return 'function';

  let d;
  try {
    d = parseDecl(s, true);
  } catch(e) {
    return 'other';
  }

  if(!d) return 'other';

  const first = d.declared.find(x => x.kind != 'enumerator' && x.kind != 'field');
  return !first || TAG_KINDS.has(first.kind) ? 'type' : first.kind;
}

const PP_IDENTS = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\b\d[\w.]*|([A-Za-z_]\w*)/g;
const PP_EXPR = new Set(['if', 'elif', 'ifdef', 'ifndef', 'elifdef', 'elifndef', 'undef']);

/* posAt: the position of character off of a multi-line token, line
 * continuations included. */
function posAt(tok, off) {
  const before = tok.lexeme.slice(0, off);
  const nl = before.lastIndexOf('\n');
  return nl < 0 ? { line: tok.loc.line, column: tok.loc.column + off } : { line: tok.loc.line + before.split('\n').length - 1, column: off - nl };
}

/* ppToken: a pseudo-token for text found off characters into the
 * preprocessor token tok. */
function ppToken(tok, off, lexeme, extra) {
  return { lexeme, loc: posAt(tok, off), charPos: tok.charPos + off, charLength: lexeme.length, ...extra };
}

/* ppWords: the identifier-like words of text, outside comments, strings
 * and numbers, as { lexeme, loc, off } pseudo-tokens positioned relative
 * to tok. */
function* ppWords(tok, text, base) {
  for(const m of text.matchAll(PP_IDENTS)) if(m[1]) yield ppToken(tok, base + m.index, m[1], { off: base + m.index });
}

/**
 * parseDirective: parses one preprocessor directive token. A #define
 * yields the macro name (define), its parameter names (params) and its
 * body tokens (body). A conditional or #undef yields its identifiers as
 * refs. Anything else, such as #include or #pragma, yields nothing.
 */
function parseDirective(tok) {
  const d = /^#\s*(\w+)/.exec(tok.lexeme);
  if(!d) return null;

  if(d[1] == 'define') {
    const m = /^(?:[ \t]|\\\n)*([A-Za-z_]\w*)(\([^)]*\))?/.exec(tok.lexeme.slice(d[0].length));
    if(!m) return null;

    const nameOff = d[0].length + m[0].indexOf(m[1]);
    const bodyOff = d[0].length + m[0].length;
    const params = m[2] ? [...ppWords(tok, m[2], d[0].length + m[0].indexOf(m[2]))] : [];
    if(m[2]?.includes('...')) params.push({ lexeme: '__VA_ARGS__' });

    // blank out line continuations (keeping offsets), lex the body as code
    const body = tok.lexeme.slice(bodyOff).replace(/\\\r?\n/g, m => ' '.repeat(m.length));
    const toks = lex(body, tok.loc.filename).filter(t => !COMMENT.has(t.type));

    return { define: ppToken(tok, nameOff, m[1]), fnlike: !!m[2], params, body: toks.map(t => ppToken(tok, bodyOff + t.charPos, t.lexeme, { type: t.type, charLength: t.charLength })), refs: [] };
  }

  if(PP_EXPR.has(d[1])) return { define: null, params: [], refs: [...ppWords(tok, tok.lexeme.slice(d[0].length), d[0].length)].filter(t => t.lexeme != 'defined' && !t.lexeme.startsWith('__has_')) };

  return null;
}

/* directiveText: the operand of a directive on one line, without
 * comments and line continuations. */
function directiveText(tok, head) {
  return tok.lexeme
    .slice(head.length)
    .replace(/\\\r?\n/g, ' ')
    .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const BRANCH_WORDS = new Set(['elif', 'elifdef', 'elifndef', 'else', 'endif']);
const SIMPLE = /^!?(?:\w+|defined\(\w+\)|defined \w+)$/;
const wrap = x => (SIMPLE.test(x) ? x : `(${x})`);
const negate = x => (/^!(?:\w+|defined\(\w+\))$/.test(x) ? x.slice(1) : `!${wrap(x)}`);

/* branchExpr: the condition of the branch opened by an #if, #ifdef or
 * #ifndef (or the #elif forms) with operand text e. */
function branchExpr(word, e) {
  const name = /^\w+/.exec(e)?.[0] ?? e;
  if(word.endsWith('ifdef')) return `defined(${name})`;
  if(word.endsWith('ifndef')) return `!defined(${name})`;
  return e;
}

/**
 * conditionMap: the #if nesting of a token list as a lookup from a source
 * offset to the active conditions, outermost first, or undefined at the
 * top level. #else and #elif negate the branches before them:
 *
 *   #ifdef A  ->  defined(A)
 *   #elif B   ->  !defined(A) && B
 *   #else     ->  !defined(A) && !B
 *
 * Both branches are walked by the scanners, the condition only labels
 * what is found in each.
 */
function conditionMap(tokens) {
  const regions = [{ at: -1, cond: undefined }];
  const stack = [];
  const note = at => regions.push({ at, cond: stack.length ? stack.map(l => l.cur) : undefined });

  for(const tok of tokens) {
    if(tok.type != 'preprocessor') continue;

    const d = /^#\s*(\w+)/.exec(tok.lexeme);
    if(!d) continue;

    const word = d[1];
    const e = directiveText(tok, d[0]);
    const at = tok.charPos + tok.charLength;

    if(word == 'if' || word == 'ifdef' || word == 'ifndef') {
      const x = branchExpr(word, e);
      stack.push({ prior: [], raw: x, cur: x });
    }
    else if((word == 'elif' || word == 'elifdef' || word == 'elifndef' || word == 'else') && stack.length) {
      const top = stack.at(-1);
      top.prior.push(top.raw);
      top.raw = word == 'else' ? null : branchExpr(word, e);
      top.cur = [...top.prior.map(negate), ...(top.raw === null ? [] : [wrap(top.raw)])].join(' && ');
    } else if(word == 'endif' && stack.length) stack.pop();
    else continue;

    note(at);
  }

  return offset => {
    let lo = 0,
      hi = regions.length - 1;
    while(lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if(regions[mid].at <= offset) lo = mid;
      else hi = mid - 1;
    }
    return regions[lo].cond;
  };
}

/**
 * findDirectives: every preprocessor line of a source: #include, #define,
 * #undef, the conditionals, #pragma, #error and the rest.
 *
 *   const [inc] = findDirectives('#include <stdio.h>\n', 'a.c');
 *   // { directive: 'include', text: '<stdio.h>', line: 1, ... }
 *
 *   string  source    C source text
 *   string  filename  file name in the records
 *   returns [{ directive, text, line, column, offset, end, endLine,
 *              endColumn, cond? }]  text is the operand on one line, cond
 *              the conditions the line sits under, see conditionMap()
 */
export function findDirectives(source, filename) {
  const tokens = lex(source, filename);
  const condAt = conditionMap(tokens);
  const out = [];

  for(const tok of tokens) {
    if(tok.type != 'preprocessor') continue;

    const d = /^#\s*(\w*)/.exec(tok.lexeme);
    const { line, column } = tok.loc;
    const { line: endLine, column: endColumn } = posAt(tok, tok.lexeme.length);
    // a branch directive belongs to the level it switches, not its branch
    const inner = condAt(tok.charPos);
    const cond = BRANCH_WORDS.has(d[1]) ? inner?.slice(0, -1) : inner;

    out.push({ directive: d[1], text: directiveText(tok, d[0]), line, column, offset: tok.charPos, end: tok.charPos + tok.charLength, endLine, endColumn, ...(cond?.length ? { cond } : {}) });
  }

  return out;
}

const UNK = Symbol('unknown');
const COND_TOKEN = /\s*(?:(0[xX][0-9a-fA-F]+|\d+)[uUlL]*|([A-Za-z_]\w*)|(<<|>>|<=|>=|==|!=|&&|\|\||[-+*\/%<>!~&|^?:(),]))/y;
const BINARY = [['||'], ['&&'], ['|'], ['^'], ['&'], ['==', '!='], ['<', '<=', '>', '>='], ['<<', '>>'], ['+', '-'], ['*', '/', '%']];

/* tokensOf: the tokens of a #if expression, null if it has a character the
 * evaluator does not know. */
function tokensOf(expr) {
  const out = [];
  COND_TOKEN.lastIndex = 0;

  for(;;) {
    const at = COND_TOKEN.lastIndex;
    if(/^\s*$/.test(expr.slice(at))) return out;

    const m = COND_TOKEN.exec(expr);
    if(!m) return null;
    out.push(m[1] !== undefined ? { num: Number(m[1]) } : m[2] !== undefined ? { id: m[2] } : { op: m[3] });
  }
}

/* binaryOp: applies operator op to two known numbers. */
function binaryOp(op, a, b) {
  switch (op) {
    case '*': return a * b;
    case '/': return b ? Math.trunc(a / b) : UNK;
    case '%': return b ? a % b : UNK;
    case '+': return a + b;
    case '-': return a - b;
    case '<<': return a * 2 ** b;
    case '>>': return Math.floor(a / 2 ** b);
    case '<': return +(a < b);
    case '<=': return +(a <= b);
    case '>': return +(a > b);
    case '>=': return +(a >= b);
    case '==': return +(a == b);
    case '!=': return +(a != b);
    case '&': return Number(BigInt(a) & BigInt(b));
    case '^': return Number(BigInt(a) ^ BigInt(b));
    case '|': return Number(BigInt(a) | BigInt(b));
  }
}

function evalTokens(ts, defines, maybe, depth) {
  let i = 0;
  const peek = () => ts[i];
  const eat = op => ts[i]?.op == op && ++i;

  const known = n => defines.has(n);

  const primary = () => {
    const t = ts[i++];
    if(!t) throw UNK;
    if(t.num !== undefined) return t.num;
    if(t.op == '(') {
      const v = ternary();
      if(!eat(')')) throw UNK;
      return v;
    }
    if(!t.id) throw UNK;

    if(t.id == 'defined') {
      const paren = eat('(');
      const n = ts[i++]?.id;
      if(!n || (paren && !eat(')'))) throw UNK;
      return known(n) ? 1 : maybe(n) ? UNK : 0;
    }

    if(peek()?.op == '(' || t.id.startsWith('__has_')) {
      if(known(t.id) || t.id.startsWith('__has_') || maybe(t.id)) throw UNK;
    }

    if(known(t.id)) {
      const text = defines.get(t.id);
      if(text === null || depth > 8) return UNK;

      const sub = tokensOf(text);
      return sub?.length ? evalTokens(sub, defines, maybe, depth + 1) : UNK;
    }

    return maybe(t.id) ? UNK : 0;
  };

  const unary = () => {
    if(eat('!')) {
      const v = unary();
      return v === UNK ? UNK : +!v;
    }
    if(eat('~')) {
      const v = unary();
      return v === UNK ? UNK : ~v;
    }
    if(eat('-')) {
      const v = unary();
      return v === UNK ? UNK : -v;
    }
    if(eat('+')) return unary();
    return primary();
  };

  const level = n => {
    if(n == BINARY.length) return unary();

    let a = level(n + 1);

    while(ts[i]?.op && BINARY[n].includes(ts[i].op)) {
      const op = ts[i++].op;
      const b = level(n + 1);

      if(op == '&&') a = a === 0 || b === 0 ? 0 : a === UNK || b === UNK ? UNK : 1;
      else if(op == '||') a = (a !== UNK && a !== 0) || (b !== UNK && b !== 0) ? 1 : a === UNK || b === UNK ? UNK : 0;
      else a = a === UNK || b === UNK ? UNK : binaryOp(op, a, b);
    }

    return a;
  };

  function ternary() {
    const c = level(0);
    if(!eat('?')) return c;

    const a = ternary();
    if(!eat(':')) throw UNK;
    const b = ternary();

    return c === UNK ? UNK : c ? a : b;
  }

  const v = ternary();
  if(i < ts.length) throw UNK;

  return v;
}

/**
 * evalCondition: the truth of a #if expression, given the macros known
 * to be defined.
 *
 *   evalCondition('defined(A) && B > 1', new Map([['A', '1'], ['B', '2']]))
 *   // true
 *
 *   string  expr      the text after #if
 *   Map     defines   name to replacement text, null for a function-like
 *                     macro, as -D NAME=VALUE gives them
 *   function maybe    name to true if the name may be defined somewhere
 *                     unseen: its value is then unknown, not 0
 *   returns boolean   or null if the result cannot be known: a macro call,
 *                     __has_include, a name from maybe, a syntax the
 *                     evaluator does not read
 *
 * Names that are neither defined nor maybe are 0, as in C. Short-circuit
 * holds: 0 && X is false whatever X is.
 */
export function evalCondition(expr, defines = new Map(), maybe = () => false) {
  const ts = tokensOf(expr);
  if(!ts?.length) return null;

  try {
    const v = evalTokens(ts, defines, maybe, 0);
    return v === UNK ? null : v !== 0;
  } catch(e) {
    if(e === UNK) return null;
    throw e;
  }
}

/* walkDirectives: follows the conditionals and the #define, #undef and
 * #include lines of one file's directives in order. The macros go into
 * st.defs. With ranges, the switched-off line ranges are added to it. */
function walkDirectives(dirs, filename, st, ranges, nlines) {
  const stack = [];
  let open = null;
  const on = () => (stack.length ? stack.at(-1).on : true);
  const test = (word, text) => {
    const name = /^\w+/.exec(text)?.[0] ?? '';
    if(word.endsWith('ifdef')) return st.defs.has(name) ? true : st.maybe(name) ? null : false;
    if(word.endsWith('ifndef')) return st.defs.has(name) ? false : st.maybe(name) ? null : true;
    return evalCondition(text, st.defs, st.maybe);
  };

  for(const d of dirs) {
    const w = d.directive;

    if(w == 'define' && on()) {
      const m = /^(\w+)(\()?\s*/.exec(d.text);
      if(m) st.defs.set(m[1], m[2] ? null : d.text.slice(m[0].length));
      continue;
    }
    if(w == 'undef' && on()) {
      st.defs.delete(/^\w+/.exec(d.text)?.[0]);
      continue;
    }
    if((w == 'include' || w == 'include_next' || w == 'import') && on()) {
      const m = /^"([^"]+)"|^<([^>]+)>/.exec(d.text);
      const r = m && st.include && st.depth < 8 ? st.include(m[1] ?? m[2], m[1] === undefined, filename, w == 'include_next') : null;

      if(r) {
        if(!st.cache.has(r.file)) st.cache.set(r.file, findDirectives(r.text, r.file));
        walkDirectives(st.cache.get(r.file), r.file, { ...st, depth: st.depth + 1 }, null, 0);
      }
      continue;
    }

    if(w == 'if' || w == 'ifdef' || w == 'ifndef') {
      const parent = on();
      const v = parent ? test(w, d.text) : false;
      stack.push({ parent, on: parent && v !== false, taken: v !== false, unk: v === null });
    } else if((w == 'elif' || w == 'elifdef' || w == 'elifndef') && stack.length) {
      const top = stack.at(-1);

      if(top.taken && !top.unk) top.on = false;
      else if(top.unk) top.on = top.parent;
      else {
        const v = top.parent ? test(w, d.text) : false;
        top.on = top.parent && v !== false;
        top.taken = v !== false;
        top.unk = v === null;
      }
    } else if(w == 'else' && stack.length) {
      const top = stack.at(-1);
      top.on = top.parent && (top.unk || !top.taken);
      top.taken = true;
    } else if(w == 'endif' && stack.length) stack.pop();
    else continue;

    if(!ranges) continue;

    if(!on() && open === null) open = d.endLine + 1;
    else if(on() && open !== null) {
      ranges.push({ from: open, to: d.line - 1 });
      open = null;
    }
  }

  if(ranges && open !== null) ranges.push({ from: open, to: nlines });
}

/**
 * parseDefines: the macros of a define-set file as a Map from name to value.
 *
 *   # comment
 *   HAVE_X
 *   LEVEL=2
 *   -D FEATURE=on      (-D and -DNAME forms from a compiler line work too)
 *   -U HAVE_X          (removes a name set earlier)
 *   #define V 4        (the output of cc -dM -E works as it is)
 *   #define F(x) x     (a function-like macro is NAME(), value null)
 *
 *   string  text     the file contents
 *   returns Map      name to replacement text, a bare NAME is 1
 */
export function parseDefines(text) {
  const out = new Map();

  for(const raw of text.split('\n')) {
    const line = raw.trim();
    if(!line || (line.startsWith('#') && !/^#\s*(?:define|undef)\b/.test(line))) continue;

    const u = /^(?:-U\s*|#\s*undef\s+)(\w+)/.exec(line);
    if(u) {
      out.delete(u[1]);
      continue;
    }

    const d = /^#\s*define\s+(\w+)(\()?\s*(.*)$/.exec(line);
    if(d) {
      out.set(d[1], d[2] ? null : d[3]);
      continue;
    }

    const f = /^(?:-D\s*)?([A-Za-z_]\w*)\(\)$/.exec(line);
    if(f) {
      out.set(f[1], null);
      continue;
    }

    const m = /^(?:-D\s*)?([A-Za-z_]\w*)(?:=(.*))?$/.exec(line);
    if(m) out.set(m[1], m[2] === undefined ? '1' : m[2]);
  }

  return out;
}

/** formatDefines: a define-set file for a Map of macros, sorted, one per line. */
export function formatDefines(defines) {
  const lines = [...defines].sort(([a], [b]) => (a < b ? -1 : 1)).map(([n, v]) => (v === null ? `${n}()` : v == '1' ? n : `${n}=${v}`));
  return ['# defines for extract-c.js --shell', ...lines, ''].join('\n');
}

/**
 * inactiveLines: the line ranges of a source that are switched off by its
 * #if, #ifdef, #elif and #else lines, given the defined macros. The
 * source's own #define and #undef lines are followed in order.
 *
 *   inactiveLines('#if X\na\n#else\nb\n#endif\n', 'a.c', new Map())
 *   // [{ from: 2, to: 2 }]
 *
 *   string    source    C source text
 *   string    filename  file name for the directives
 *   Map       defines   macros defined at the start, see evalCondition
 *   function  maybe     name to true if it may be defined elsewhere
 *   object    opts      { include, cache }, see below
 *   returns   [{ from, to }]  1-based, inclusive, directive lines excluded
 *
 * With opts.include, an active #include is followed: include(name,
 * system, from, next) returns { file, text } or null, and the macros of that
 * header (and of what it includes, to depth 8) are defined for the lines
 * after the #include. opts.cache, a Map, keeps each header's directives.
 *
 * A branch whose condition cannot be known (see evalCondition) counts as
 * active, and so does every branch after it in the same #if. Only the
 * display uses this, the index still holds every branch.
 */
export function inactiveLines(source, filename, defines = new Map(), maybe = () => false, opts = {}) {
  const out = [];
  const st = { defs: new Map(defines), maybe, include: opts.include, cache: opts.cache ?? new Map(), depth: 0 };

  walkDirectives(findDirectives(source, filename), filename, st, out, source.split('\n').length);

  return out;
}

/**
 * findDefines: the #define directives of a source, kind define for a
 * constant (#define CONST 213) and macro for a function-like one
 * (#define MAX(a, b) ...) with params its parameter names. value is the
 * replacement text on one line, offset and end cover the directive.
 */
export function findDefines(source, filename) {
  const out = [];

  for(const tok of lex(source, filename)) {
    if(tok.type != 'preprocessor') continue;

    const pp = parseDirective(tok);
    if(!pp?.define) continue;

    const { line, column } = tok.loc;
    const value = pp.body.length
      ? source
          .slice(pp.body[0].charPos, pp.body.at(-1).charPos + pp.body.at(-1).charLength)
          .replace(/\\\r?\n/g, ' ')
          .replace(/\s+/g, ' ')
      : '';
    const { line: endLine, column: endColumn } = posAt(tok, tok.lexeme.length);

    out.push({
      name: pp.define.lexeme,
      kind: pp.fnlike ? 'macro' : 'define',
      line,
      column,
      offset: tok.charPos,
      end: tok.charPos + tok.charLength,
      endLine,
      endColumn,
      ...(pp.fnlike ? { params: pp.params.map(t => (t.lexeme == '__VA_ARGS__' ? '...' : t.lexeme)) } : {}),
      value,
    });
  }

  return out;
}

/**
 * findIdentifiers: adds the identifiers of one C source to an index. Pass
 * the returned Map back in as ids to accumulate across files.
 *
 *   declaration  the first definition { kind, file, line, column, ... }
 *                kind: function data typedef enumerator macro label
 *                field struct union enum, in is the function of a label
 *   prototype    declarations without a body, in headers or forward
 *   references   every use { file, line, column, in?, type? } in a function
 *                body or a variable initializer, in is the enclosing
 *                function, type marks a use as a type name
 *
 * Locals and parameters hide same-named globals in their function and are
 * not entered. Matching is by bare name, so same-named statics in
 * different files share one record. Tolerant: unbalanced brackets, macros
 * and unknown constructs make every identifier a use, nothing throws.
 *
 *   string  source    C source text
 *   string  filename  file name in the records
 *   Map     ids       index to add to, default a new one
 *   string  pre       preprocessed source, #defines and conditionals are
 *                     still read from source, the rest from pre
 *   returns Map       name to { name, declaration, prototype, references,
 *                     macro? }
 *
 * A position under an #if carries cond, the conditions it sits under (see
 * conditionMap). Both branches are scanned, so a function used only in the
 * #else branch is used. A macro name also has macro, one record for every
 * #define and #undef of it, in source order:
 *
 *   { ...position, fnlike, params, deps }   a #define, deps the names its
 *                                           body uses besides params
 *   { ...position, undef: true }            an #undef
 */
export function findIdentifiers(source, filename, ids = new Map(), pre) {
  const all = lex(source, filename).filter(t => !COMMENT.has(t.type));
  const ts = (pre === undefined ? all : lex(pre, filename).filter(t => !COMMENT.has(t.type))).filter(t => t.type != 'preprocessor');
  const entry = name => ids.get(name) ?? ids.set(name, { name, declaration: null, prototype: [], references: [] }).get(name);
  const condAt = pre === undefined ? conditionMap(all) : () => undefined;
  const pos = t => {
    const cond = condAt(t.charPos);
    return { file: filename, line: t.loc.line, column: t.loc.column, offset: t.charPos, end: t.charPos + t.charLength, endLine: t.loc.line, endColumn: t.loc.column + t.charLength, ...(cond ? { cond } : {}) };
  };

  const types = castTokens(ts);
  const ref = (t, fn, locals) => {
    if(locals?.has(t.lexeme)) return;
    entry(t.lexeme).references.push({ ...pos(t), ...(fn ? { in: fn } : {}), ...(types.has(t) ? { type: true } : {}) });
  };

  const declare = (d, isStatic, isFn) => {
    const e = entry(d.name ?? d.tok.lexeme);
    if(isFn) definitionsOf(e).push({ ...pos(d.tok), ...(isStatic ? { static: true } : {}) });

    if(d.kind == 'prototype' && !isFn) e.prototype.push(pos(d.tok));
    else if(!e.declaration || (WEAK_KINDS.has(e.declaration.kind) && !WEAK_KINDS.has(d.kind)))
      e.declaration = { kind: isFn ? 'function' : d.kind, ...pos(d.tok), ...(isStatic ? { static: true } : {}), ...(d.in ? { in: d.in } : {}) };
  };

  const scanBody = (body, fn, locals) => {
    const stmt = st => {
      for(;;) {
        const l = st[0]?.lexeme;
        if(l == 'else' || l == 'do') st = st.slice(1);
        else if(l == 'default') st = st.slice(2);
        else if(isIdent(st[0]) && st[1]?.lexeme == ':') {
          declare({ tok: st[0], kind: 'label', in: fn }, false, false);
          st = st.slice(2);
        } else if(l == 'case') {
          const c = st.findIndex(t => t.lexeme == ':');
          const e = c < 0 ? st.length : c;
          for(const t of refTokens(st.slice(1, e))) ref(t, fn, locals);
          st = st.slice(e + 1);
        } else break;
      }

      if(!st.length) return;

      if(['if', 'while', 'for', 'switch'].includes(st[0].lexeme) && st[1]?.lexeme == '(') {
        const e = matching(st, 1);
        const parts = st[0].lexeme == 'for' ? splitTop(st.slice(2, e), ';') : [st.slice(2, e)];
        for(const p of parts) stmt(p);
        stmt(st.slice(e + 1));
        return;
      }

      const d = parseDecl(st);

      if(d) {
        // a declarator is in scope for its own initializer and for later declarators
        for(const x of [...d.declared.filter(x => x.kind != 'field').map(x => x.tok), ...d.params]) locals.add(x.lexeme);
        for(const t of d.types) types.add(t);
        for(const t of d.refs) ref(t, fn, locals);
      } else for(const t of refTokens(st)) ref(t, fn, locals);
    };

    let cur = [],
      depth = 0;
    const flush = () => {
      if(cur.length) {
        try {
          stmt(cur);
        } catch(e) {
          for(const t of refTokens(cur)) ref(t, fn, locals);
        }
      }
      cur = [];
    };

    for(let n = 0; n < body.length; n++) {
      const t = body[n];

      // = { ... } is an initializer, not a block: keep it in the declaration
      if(t.lexeme == '{' && cur.at(-1)?.lexeme == '=') {
        const e = matching(body, n);
        cur.push(...body.slice(n, e + 1));
        n = e;
        continue;
      }

      if(t.lexeme == '(' || t.lexeme == '[') depth++;
      else if(t.lexeme == ')' || t.lexeme == ']') depth--;

      if(depth <= 0 && (t.lexeme == ';' || t.lexeme == '{' || t.lexeme == '}')) flush();
      else cur.push(t);
    }

    flush();
  };

  for(const tok of all) {
    if(tok.type != 'preprocessor') continue;

    const pp = parseDirective(tok);
    if(!pp) continue;

    const name = pp.define?.lexeme;
    const params = new Set(pp.params.map(t => t.lexeme));

    if(pp.define) {
      declare({ tok: pp.define, kind: 'macro' }, false, false);
      (entry(name).macro ??= []).push({
        ...pos(pp.define),
        fnlike: pp.fnlike,
        params: pp.params.map(t => (t.lexeme == '__VA_ARGS__' ? '...' : t.lexeme)),
        deps: [...new Set(refTokens(pp.body).map(t => t.lexeme))].filter(n => !params.has(n) && n != name),
      });
    } else if(/^#\s*undef\b/.test(tok.lexeme) && pp.refs[0]) (entry(pp.refs[0].lexeme).macro ??= []).push({ ...pos(pp.refs[0]), undef: true });
    for(const t of pp.refs) ref(t, name, params);
    if(pp.body) scanBody(pp.body, name, params);
  }

  let n = 0;

  for(let s of statements(ts)) {
    if(!s.length) continue;

    if(!(++n & 255)) progress(false, s[0].charPos / source.length, `indexing ${filename}`);

    try {
      const isStatic = s.some(t => t.lexeme == 'static');
      let d = parseDecl(s, true);

      // stray tokens in front of a declaration, such as the tail of a comment
      // the lexer ended early
      if(!d) {
        let k = 0;
        while(s[k] && !isIdent(s[k]) && !TYPE_START.has(s[k].lexeme)) k++;
        if(k && k < s.length) {
          const rest = Object.assign(s.slice(k), { fn: s.fn, body: s.body });
          d = parseDecl(rest, true);
          if(d) s = rest;
        }
      }

      // MACRO(args) lines end in no semicolon and run into the declaration
      // after them: peel them off
      if(!d) {
        let k = 0;
        while(isIdent(s[k]) && s[k + 1]?.lexeme == '(' && matching(s, k + 1) < s.length - 1) {
          const e = matching(s, k + 1);
          for(const t of refTokens(s.slice(k, e + 1))) ref(t);
          k = e + 1;
        }

        if(k) {
          const rest = Object.assign(s.slice(k), { fn: s.fn, body: s.body });
          d = parseDecl(rest, true);
          if(d) s = rest;
        }
      }

      if(!d) {
        for(const t of refTokens(s)) ref(t);
        continue;
      }

      const fnName = s.fn ? d.declared.find(x => x.kind == 'prototype')?.tok.lexeme : undefined;

      /* what the declaration's own uses belong to: the function, else the
       * typedef or variable, else the one tag */
      let owner = fnName;
      if(owner === undefined) {
        const names = d.declared.filter(x => x.kind == 'typedef' || x.kind == 'data');
        const tags = d.declared.filter(x => TAG_KINDS.has(x.kind));
        owner = names.length == 1 ? names[0].tok.lexeme : !names.length && tags.length == 1 ? tags[0].tok.lexeme : undefined;
      }

      for(const x of d.declared) declare(x, isStatic, s.fn && x.tok.lexeme == fnName);
      for(const t of d.types) types.add(t);
      for(const t of d.refs) ref(t, owner);

      if(s.fn) scanBody(s.body, fnName, new Set(d.params.map(t => t.lexeme)));
    } catch(e) {
      for(const t of refTokens(s)) ref(t);
      if(s.body) for(const t of refTokens(s.body)) ref(t);
    }
  }

  return ids;
}

/**
 * macros: the macros of an index as a Map from name to what defines them
 * and what they depend on, across every branch of every #if.
 *
 *   const m = macros(ids).get('MAX');
 *   // { name, kind, definitions, undefs, dependencies: Set of names }
 *
 *   Map  ids      index of findIdentifiers() or scan()
 *   returns Map   kind is macro for a function-like definition, define for
 *                 a constant, definitions lists every #define with its
 *                 cond, dependencies is the union over all definitions
 */
export function macros(ids) {
  const out = new Map();

  for(const e of ids.values()) {
    if(!e.macro) continue;

    const definitions = e.macro.filter(m => !m.undef);
    const dependencies = new Set();

    for(const d of definitions) for(const n of d.deps) dependencies.add(n);

    out.set(e.name, { name: e.name, kind: definitions.some(d => d.fnlike) ? 'macro' : 'define', definitions, undefs: e.macro.filter(m => m.undef), dependencies });
  }

  return out;
}

/**
 * scan: one identifier index over many files, to feed the queries and the
 * graph.
 *
 *   const ids = scan(['lib/str.h', 'lib/str/str_len.c']);
 *
 *   string[]  files   C/C++ sources and headers, read with fs
 *   returns   Map     see findIdentifiers()
 */
export function scan(files, read = f => fs.readFileSync(f, 'utf8')) {
  const ids = new Map();

  for(const f of files) findIdentifiers(read(f), f, ids);

  return ids;
}

/* a position without its file, and with the fields of most positions as an
 * array: a large tree has millions of references */
const packPos = ({ file, line, column, offset, end, endLine, endColumn, ...rest }) => {
  const a = [line, column, offset, end, endLine, endColumn];

  for(const key in rest) return [...a, rest];

  return a;
};
const unpackPos = ([line, column, offset, end, endLine, endColumn, rest], file) => ({ file, line, column, offset, end, endLine, endColumn, ...rest });

/**
 * packIdentifiers: the index of one file as plain arrays, for JSON.
 * addIdentifiers() brings it back.
 *
 *   returns [name, declaration, prototype, references, definitions, macro][]
 */
export function packIdentifiers(ids) {
  return [...ids.values()].map(e => [e.name, e.declaration && packPos(e.declaration), e.prototype.map(packPos), e.references.map(packPos), definitions.get(e)?.map(packPos), e.macro?.map(packPos)]);
}

/**
 * addIdentifiers: adds the packed index of file to ids, which is then what
 * findIdentifiers(source, file, ids) would have made of it.
 */
export function addIdentifiers(ids, packed, file) {
  const unpack = a => unpackPos(a, file);

  for(const [name, declaration, prototype, references, defs, macro] of packed) {
    let e = ids.get(name);

    if(!e) ids.set(name, (e = { name, declaration: null, prototype: [], references: [] }));

    if(declaration) {
      const d = unpack(declaration);

      if(!e.declaration || (WEAK_KINDS.has(e.declaration.kind) && !WEAK_KINDS.has(d.kind))) e.declaration = d;
    }

    for(const p of prototype) e.prototype.push(unpack(p));
    for(const r of references) e.references.push(unpack(r));
    if(defs) for(const d of defs) definitionsOf(e).push(unpack(d));
    if(macro) for(const m of macro) (e.macro ??= []).push(unpack(m));
  }

  resetGraph(ids);
  return ids;
}

/**
 * unusedFunctions: the functions defined in a C or C++ unit that nothing in ids
 * references, apart from a call to themselves. Entries (default main) are
 * never reported.
 *
 *   returns { name, file, line, column, static }[] sorted by position
 */
export function unusedFunctions(ids, entries = ['main']) {
  const out = [];

  for(const e of ids.values()) {
    if(e.declaration?.kind != 'function' || entries.includes(e.name)) continue;

    /* one definition per file, a name defined in several files is several functions */
    const defs = new Map((definitions.get(e) ?? [e.declaration]).map(d => [d.file, d]));
    const uses = e.references.filter(r => r.in != e.name);
    const shadowed = file => defs.get(file)?.static;

    for(const d of defs.values()) {
      if(!C_UNIT.test(d.file)) continue;

      /* a single definition may be used from anywhere, such as through an #include */
      if(defs.size == 1 ? uses.length : uses.some(r => (d.static ? r.file == d.file : !shadowed(r.file)))) continue;

      out.push({ name: e.name, file: d.file, line: d.line, column: d.column, static: !!d.static });
    }
  }

  return out.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
}

/**
 * unimplemented: the function prototypes of header that nothing in ids
 * defines, the candidates for removal from the header.
 *
 * A definition in any scanned file (a static inline in the header too) or
 * a #define of the name counts as implemented. Forward declarations and
 * extern data are not prototypes.
 *
 *   returns { name, file, line, column }[] in header order
 */
export function unimplemented(ids, header) {
  const text = fs.readFileSync(header, 'utf8');
  const out = [];

  for(const e of ids.values()) {
    if(e.declaration?.kind == 'function' || e.declaration?.kind == 'macro') continue;

    // a function prototype has its name followed by '('
    const p = e.prototype.find(p => p.file == header && /^\s*\(/.test(text.slice(p.end, p.end + 40)));

    if(p) out.push({ name: e.name, file: p.file, line: p.line, column: p.column });
  }

  return out.sort((a, b) => a.line - b.line || a.column - b.column);
}

export const LOC_MODES = ['line', 'offset', 'loc', 'range', 'file', 'start', 'end'];

/* hidden full position of a placed record: { file, line, column, offset, end, endLine, endColumn } */
export const SRC = Symbol('src');

/**
 * Rewrites the position properties of `rec` (`line`, `column`, `offset`, `end`, as the
 * finders record them) into the requested shapes: `line` -> .line + .column, `offset` ->
 * .offset, `loc` -> .loc { line, column, file }, `range` -> .range { start, end, file },
 * `file` -> .file, `start` -> .start "<file>:<line>:<column>", `end` -> .end
 * "<file>:<line>:<column>" (just past the last character).
 */
export function placed(rec, file, modes) {
  const { line, column, offset, end, endLine, endColumn, file: own, ...rest } = rec;
  const f = own ?? file;
  const out = { ...rest };

  if(modes.includes('line')) Object.assign(out, { line, column });
  if(modes.includes('offset')) out.offset = offset;
  if(modes.includes('loc')) out.loc = { line, column, file: f };
  if(modes.includes('range')) out.range = { start: offset, end, file: f };
  if(modes.includes('file')) out.file = f;
  if(modes.includes('start')) out.start = `${f}:${line}:${column}`;
  if(modes.includes('end')) out.end = `${f}:${endLine}:${endColumn}`;

  Object.defineProperty(out, SRC, { value: { file: f, line, column, offset, end, endLine, endColumn } });
  return out;
}

/** placed() on every record of the index entry e, count: references as a number. */
export function placedIdentifier(e, modes, count, ids) {
  const deps = ids ? dependencies(ids, e.name) : [];
  return {
    ...e,
    ...(count ? { references: e.references.length } : {}),
    declaration: e.declaration && placed(e.declaration, undefined, modes),
    prototype: e.prototype.map(p => placed(p, undefined, modes)),
    ...(count ? {} : { references: e.references.map(r => placed(r, undefined, modes)) }),
    dependencies: count ? deps.length : deps.map(d => placed(d, undefined, modes)),
  };
}

/** `{ endLine, endColumn }` of character offset `off` in `source`. */
export function endPos(source, off) {
  const before = source.slice(0, off),
    nl = before.lastIndexOf('\n');
  return { endLine: before.split('\n').length, endColumn: off - nl };
}

/* read function -> Map of file name to its fileInfo() */
const fileInfos = new WeakMap();

/**
 * fileInfo: a source file as the browser needs it, cached per read and file.
 *
 *   function  read   file name to an array of lines, null if unreadable
 *   string    file
 *
 *   returns { lines, funcs, types, defines, lineOf(offset) } or null, types
 *   and defines are parsed when first asked for
 */
export function fileInfo(read, file) {
  const cache = fileInfos.get(read) ?? fileInfos.set(read, new Map()).get(read);

  if(!cache.has(file)) {
    const lines = read(file);
    let info = null;

    if(lines) {
      const text = lines.join('\n'),
        starts = [];
      let at = 0,
        types,
        defines;

      for(const l of lines) {
        starts.push(at);
        at += l.length + 1;
      }

      info = {
        lines,
        funcs: findFunctions(text, file),
        get types() {
          return (types ??= findTypes(text, file));
        },
        get defines() {
          return (defines ??= findDefines(text, file));
        },
        lineOf: off => Math.max(1, starts.findLastIndex(s => s <= off) + 1),
      };
    }

    cache.set(file, info);
  }

  return cache.get(file);
}

/* declaration kinds that have a body to show */
export const OPENABLE = new Set(['function', 'macro', 'struct', 'union', 'enum', 'class', 'typedef', 'data']);

/** The first and last source line of the body of declaration `d` named `name`, or null. */
export function bodyRange(info, name, d) {
  if(d.kind == 'function') {
    const f = info.funcs.find(f => f.name == name && f.line == d.line) ?? info.funcs.find(f => f.name == name);
    return { from: f ? info.lineOf(f.start) : d.line, to: f ? info.lineOf(f.end - 1) : Math.min(info.lines.length, d.line + 30) };
  }
  if(d.kind == 'data') return { from: d.line, to: Math.max(d.line, d.endLine ?? d.line) };
  if(d.kind == 'macro') {
    const m = info.defines.find(m => m.name == name && m.line == d.line) ?? info.defines.find(m => m.name == name);
    return { from: m?.line ?? d.line, to: m?.endLine ?? d.line };
  }
  const t = info.types.find(t => t.name == name && t.line <= d.line && (t.endLine ?? t.line) >= d.line) ?? info.types.find(t => t.name == name);
  return { from: t?.line ?? d.line, to: t?.endLine ?? t?.line ?? d.line };
}

/**
 * recordInfo: what is known about name, kind, where it is declared, the
 * lines of its body and counts. read as for fileInfo().
 */
export function recordInfo(ids, name, read) {
  const e = ids.get(name),
    d = e?.declaration;
  const info = {
    name,
    kind: d?.kind ?? null,
    static: !!d?.static,
    file: d?.file,
    line: d?.line,
    column: d?.column,
    range: null,
    references: e?.references.length ?? 0,
    prototypes: e?.prototype.length ?? 0,
    dependencies: dependencies(ids, name).length,
  };

  if(d && OPENABLE.has(d.kind) && d.file) {
    const fi = fileInfo(read, d.file);
    if(fi) info.range = bodyRange(fi, name, d);
  }

  return info;
}

/* identAtColumn: the identifier under column col of one source line, or null. */
export function identAtColumn(text, col) {
  try {
    const lexer = new CLexer(text, undefined, '<ident>');
    let t;

    while((t = lexer.nextToken())) {
      if(t.loc.line != 1 || t.loc.column > col) break;
      if(t.type == 'identifier' && col < t.loc.column + t.lexeme.length) return t.lexeme;
    }
  } catch(e) {}

  return null;
}

/* declarationsIn: the declarations an index has in file, in source order, as { name, kind, line }. */
export function declarationsIn(ids, file, wanted = () => true) {
  const out = [];

  for(const e of ids.values()) {
    const d = e.declaration;

    if(d && d.file == file && wanted(d.kind)) out.push({ name: e.name, kind: d.kind, line: d.line });
  }

  return out.sort((a, b) => a.line - b.line || (a.name < b.name ? -1 : 1));
}

/* findLayout: the struct or union name stands for in a source, a typedef followed to its tag,
 * with member offsets as findTypes() gives them, null if the source has none. */
export function findLayout(source, file, name) {
  let types = [];

  try {
    types = findTypes(source, file);
  } catch(e) {}

  let t = types.find(x => x.name == name && x.fields?.length && x.type != 'enum');

  if(!t) {
    const target = types.find(x => x.name == name && x.type == 'typedef')?.target;
    const tag = target?.replace(/^(struct|union|class) /, '');

    if(tag && tag != target) t = types.find(x => x.name == tag && x.fields?.length);
  }

  return t ?? null;
}

/* paddedFields: the members of a layout with the padding between them, as { f } or { pad } in bytes. */
export function paddedFields(t) {
  const rows = [];
  let end = 0;

  for(const f of t.fields) {
    if(t.type != 'union' && f.offset != null && f.offset > end) rows.push({ pad: f.offset - end });
    rows.push({ f });
    if(f.offset != null && f.size != null) end = Math.max(end, f.offset + f.size);
  }

  if(t.size != null && t.size > end) rows.push({ pad: t.size - end });

  return rows;
}

/* typeNameIn: the declared type a type text such as "struct node *" names, or null. */
export function typeNameIn(ids, type) {
  const m = /(?:struct |union |enum |class )?([A-Za-z_]\w*)\s*[*\[]?[^A-Za-z_]*$/.exec(type);

  return m && ids.get(m[1])?.declaration ? m[1] : null;
}

/* sourceRecords: the functions, #defines and types of one source whose kind is in kinds, in
 * source order. code is the text functions and types are read from, source the one for
 * #defines, they differ after preprocessing. */
export function sourceRecords(code, source, file, kinds) {
  const recs = [];

  if(kinds.includes('function'))
    for(const f of findFunctions(code, file))
      recs.push({ name: f.name, kind: 'function', line: f.line, column: f.column, offset: f.start, end: f.end, ...endPos(code, f.end), text: code.slice(f.start, f.end) });
  for(const d of findDefines(source, file)) if(kinds.includes(d.kind)) recs.push(d);
  for(const { type, ...d } of findTypes(code, file)) if(kinds.includes(type)) recs.push({ kind: type, ...d });

  return recs.sort((a, b) => a.line - b.line || a.column - b.column);
}
