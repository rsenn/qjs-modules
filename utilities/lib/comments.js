/* the comment above a function: find the existing one, ask a local model
 * for a new one, build it in the project style. pure (no node: or Bun
 * imports), so qjsm tests can load it. network: ./ollama.js
 *
 * the block it builds (CLAUDE.md, "Comments"):
 *
 * ```js
 * /* drops the turn that began with turnMsg.
 *  *
 *  *   Array   messages  the conversation, changed in place
 *  *   Object  turnMsg   the user message that started the turn
 *  *
 *  *   returns  how many messages were cut
 *  *\/
 * ```
 */

const WIDTH = 75;
const TYPES = new Set(['string', 'number', 'boolean', 'array', 'object', 'function', 'map', 'set', 'promise', 'any', 'regexp', 'date', 'error']);
const TYPE_NAME = { array: 'Array', map: 'Map', set: 'Set', promise: 'Promise', regexp: 'RegExp', date: 'Date', error: 'Error', object: 'object' };

/* the comment directly above the declaration that starts at `start`.
 *
 *   string  source  the file text
 *   number  start   offset of the declaration (anywhere on its first line)
 *
 *   returns  { from, to, text, lines, indent } or null: from..to is the
 *   comment with its line break, text its words without the markers,
 *   lines how many non-empty lines of words it has
 */
export function leadingComment(source, start) {
  const lineStart = source.lastIndexOf('\n', start - 1) + 1;
  const before = source.slice(0, lineStart);
  const indent = source.slice(lineStart).match(/^[ \t]*/)[0];
  let from = -1;
  let raw = '';

  const block = /\/\*(?:(?!\*\/)[\s\S])*\*\/[ \t]*\n$/.exec(before);
  if(block) {
    from = block.index;
    raw = block[0].replace(/^\/\*+/, '').replace(/\*\/[ \t]*\n$/, '');
  } else {
    const rows = before.split('\n');
    rows.pop();
    let n = 0;
    while(n < rows.length && /^\s*\/\/(?!\/\/)/.test(rows[rows.length - 1 - n])) n++;
    if(n) {
      from = before.length - rows.slice(rows.length - n).join('\n').length - 1;
      raw = rows.slice(rows.length - n).map(r => r.replace(/^\s*\/\/+/, '')).join('\n');
    }
  }
  if(from < 0) return null;

  const text = raw
    .split('\n')
    .map(l => l.replace(/^\s*\*+ ?/, '').trim())
    .filter(Boolean)
    .join('\n');
  return { from, to: lineStart, text, lines: text ? text.split('\n').length : 0, indent };
}

/* whether a function needs a comment: none at all, or at most one line
 * of words (lines that are only a tag do not count as words).
 *
 *   returns  true to generate; `all` makes it true for any comment too
 */
export function needsComment(c, all = false) {
  if(all || !c) return true;
  return c.text.split('\n').filter(l => l && !l.startsWith('@')).length <= 1;
}

/* chat messages that ask for the comment of one function.
 *
 *   object  f  { file, name, kind, code, params: [names], existing: '' }
 */
export function commentPrompt(f) {
  const system = [
    'You write the comment above one JavaScript function. Return strict JSON only, no prose.',
    'Keys: summary (string), params ([{name, type, desc}]), returns (string or null).',
    'summary: ONE line of at most 90 characters, lowercase, what the function does in plain words, a fragment like "drops the turn that began with turnMsg". Never start with "the function", "this function" or the function name.',
    'params: one entry per parameter, in the order given. type is one word: string, number, boolean, Array, object, function, Map, Set, Promise or any. desc is at most 8 words: what the argument is or controls.',
    'returns: at most 10 words on what the return value means, or null when nothing is returned.',
    'Describe only what the code shows. When unsure, say less.',
  ].join('\n');
  const user = [
    `file: ${f.file}`,
    `${f.kind} ${f.name}`,
    `parameters: ${f.params.length ? f.params.join(', ') : '(none)'}`,
    ...(f.existing ? [`its current one-line comment: ${f.existing}`] : []),
    '',
    'code:',
    f.code,
  ].join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/* lowercase first word unless it is an identifier (an uppercase letter
 * after the first, a digit, _ or $): "True if" -> "true if", "OllamaClient" stays */
const lowerFirst = t => t.replace(/^([A-Z])([a-z]*)(?![\w$])/, (m, c, rest) => c.toLowerCase() + rest);

/* the model's answer checked against the parameter names the AST found.
 *
 *   object    raw    parsed answer
 *   string[]  names  parameter names, in order ('_' for a pattern)
 *
 *   returns  { spec } or { error }
 */
export function checkComment(raw, names) {
  if(!raw || typeof raw !== 'object') return { error: 'no answer' };
  let summary = String(raw.summary ?? '').trim().replace(/\s+/g, ' ').replace(/[.]+$/, '');
  summary = summary.replace(/^(the|this) function\s+/i, '');
  if(!summary) return { error: 'no summary' };
  if(summary.length > 150) return { error: 'summary too long' };

  const given = new Map((Array.isArray(raw.params) ? raw.params : []).map(p => [String(p?.name), p]));
  const params = [];
  for(const n of names) {
    if(n === '_') continue;
    const p = given.get(n);
    const desc = String(p?.desc ?? '').trim().replace(/\s+/g, ' ').replace(/[.]+$/, '');
    if(!desc) return { error: `no description of ${n}` };
    const t = String(p?.type ?? '').trim();
    params.push({ name: n, type: TYPES.has(t.toLowerCase()) ? TYPE_NAME[t.toLowerCase()] ?? t.toLowerCase() : '', desc });
  }
  const r = String(raw.returns ?? '').trim().replace(/\s+/g, ' ').replace(/[.]+$/, '');
  return { spec: { summary: lowerFirst(summary), params, returns: r && !/^(null|nothing|none|undefined)$/i.test(r) ? r : null } };
}

/* a row of the columns: `head` then the text, the text wrapped to the
 * width with continuation lines indented under it */
function column(head, text) {
  const room = WIDTH - head.length;
  const out = [];
  let cur = '';
  for(const w of text.split(' ')) {
    if(cur && cur.length + 1 + w.length > room) {
      out.push(cur);
      cur = w;
    } else cur = cur ? `${cur} ${w}` : w;
  }
  out.push(cur);
  return out.map((l, i) => ` *${i ? ' '.repeat(head.length) : head}${l}`);
}

/* the comment block in the project style.
 *
 *   object  spec    { summary, params: [{ name, type, desc }], returns }
 *   string  indent  the declaration's indentation
 *   string  keep    the words of an existing one-liner: they stay the
 *                   summary and the model's are dropped
 *
 *   returns  the block with a final line break
 */
export function renderComment(spec, { indent = '', keep = '' } = {}) {
  const summary = keep ? lowerFirst(keep) : spec.summary;
  const rows = [];
  const hasCols = spec.params.length > 0 || spec.returns;

  if(!hasCols && summary.length <= WIDTH - 6) return `${indent}/* ${summary} */\n`;

  const words = summary.split(' ');
  let cur = '';
  const lines = [];
  for(const w of words) {
    if(cur && cur.length + 1 + w.length > WIDTH) {
      lines.push(cur);
      cur = w;
    } else cur = cur ? `${cur} ${w}` : w;
  }
  lines.push(cur);
  rows.push(`/* ${lines[0]}`, ...lines.slice(1).map(l => ` * ${l}`));

  if(spec.params.length) {
    const tw = Math.max(0, ...spec.params.map(p => p.type.length));
    const nw = Math.max(...spec.params.map(p => p.name.length));
    rows.push(' *');
    for(const p of spec.params) {
      const head = `   ${tw ? p.type.padEnd(tw) + '  ' : ''}${p.name.padEnd(nw)}  `;
      rows.push(...column(head, p.desc));
    }
  }
  if(spec.returns) {
    rows.push(' *', ...column('   returns  ', spec.returns));
  }
  rows.push(' */');
  return rows.map(r => indent + r).join('\n') + '\n';
}
