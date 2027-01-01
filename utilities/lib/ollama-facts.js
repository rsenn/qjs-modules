/* pure helpers for the local-model analysis of a function: prompt,
 * answer parsing, AST cross-check, JSDoc text. no node: or Bun imports,
 * so qjsm tests can load it too. network and fs: ./ollama.js */

const PREFER = ['qwen2.5-coder:latest', 'qwen3.5:9b', 'codegeex4:latest'];

/* the model to use: wanted when installed, else the first preferred,
 * else any coder model, else the first installed, else null.
 *
 *   string[]  installed  names from /api/tags
 *   string    wanted     --ollama-model
 *
 *   returns  model name or null
 */
export function pickModel(installed = [], wanted = '') {
  if(wanted && installed.includes(wanted)) return wanted;
  return PREFER.find(m => installed.includes(m)) ?? installed.find(m => /coder/i.test(m)) ?? installed[0] ?? null;
}

/* chat messages that ask for the analysis of one function.
 *
 *   object  f  { file, name, kind, code, scope: [decl lines],
 *                topDeps: [names], imports: [names] }
 *
 *   returns  [{ role: 'system', content }, { role: 'user', content }]
 */
export function analysisPrompt(f) {
  const system = [
    'You analyse one JavaScript function. Return strict JSON only, no prose.',
    'Keys: pure (true|false|"unknown"), purityReasons [string], writes [{target, kind, binding, line, reassignedBinding, mutatesValue}],',
    'externalCalls [{name, known, pure, line}], closureCaptures [{name, binding, mutatedInTarget, line}], summary (one paragraph), jsdoc (string or null).',
    'kind is one of property|array|map|set|closureVar|global|argMutation. binding is the declaration kind you SEE: const|let|var|param|import.',
    'Do NOT assume a function you cannot see is pure: its pure is "unknown". reassignedBinding and mutatesValue are separate facts.',
    'Line numbers are relative to the code shown (first line = 1).',
  ].join('\n');
  const user = [
    `file: ${f.file}`,
    `${f.kind} ${f.name}`,
    '',
    'code:',
    f.code,
    '',
    'enclosing declarations it uses:',
    ...(f.scope.length ? f.scope : ['(none)']),
    '',
    `top-level names it uses: ${f.topDeps.join(', ') || '(none)'}`,
    `imports it uses: ${f.imports.join(', ') || '(none)'}`,
  ].join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/* strict JSON, a ```json fence around it is tolerated.
 *
 *   returns  object, or null when it is not a JSON object
 */
export function parseAnalysis(text) {
  const t = String(text ?? '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');
  try {
    const o = JSON.parse(t);
    return o && typeof o === 'object' ? o : null;
  } catch(e) {
    return null;
  }
}

/* checks the model's answer against the AST; the AST wins.
 *
 *   object  a    parsed analysis
 *   object  ast  { externalWrites: [names], closures: [names] }
 *
 *   returns  { analysis, disagreements: [{ field, model, ast }] }
 */
export function crossCheck(a, ast) {
  const out = { ...a, purityReasons: [...(a.purityReasons ?? [])] };
  const dis = [];
  const base = t => String(t ?? '').split(/[.[]/)[0];
  const claimed = new Set((a.writes ?? []).map(w => base(w.target)));
  for(const n of ast.externalWrites) if(!claimed.has(n)) dis.push({ field: 'writes', model: 'no write of ' + n, ast: `assigns ${n}` });
  for(const c of a.closureCaptures ?? []) if(!ast.closures.includes(c.name)) dis.push({ field: 'closureCaptures', model: c.name, ast: 'not a closure variable' });
  out.closureCaptures = (a.closureCaptures ?? []).filter(c => ast.closures.includes(c.name));
  if(ast.externalWrites.length && a.pure !== false) {
    dis.push({ field: 'pure', model: String(a.pure), ast: `assigns ${ast.externalWrites.join(', ')}` });
    out.pure = false;
    out.purityReasons.push(`AST: assigns ${ast.externalWrites.join(', ')}`);
  }
  return { analysis: out, disagreements: dis };
}

/* lowercase first word unless it is an identifier (has an uppercase
 * letter after the first, a digit, _ or $) */
const lowerFirst = t => (/^[A-Za-z][a-z]*(\s|$)/.test(t) ? t[0].toLowerCase() + t.slice(1) : t);

/* wraps text at width columns on word boundaries */
const wrap = (t, width = 75) => {
  const rows = [];
  let cur = '';
  for(const w of t.split(/\s+/).filter(Boolean)) {
    if(cur && cur.length + 1 + w.length > width) {
      rows.push(cur);
      cur = w;
    } else cur = cur ? cur + ' ' + w : w;
  }
  if(cur) rows.push(cur);
  return rows;
};

/* the JSDoc block text, built from the structured fields; the model's
 * text is only the wording.
 *
 *   object   a        analysis (after crossCheck)
 *   string[] params   parameter names
 *   boolean  isAsync
 *
 *   returns  the block, or null when the model gave no summary
 */
export function renderJsdoc(a, { params = [], isAsync = false } = {}) {
  const summary = String(a.summary ?? '').trim();
  if(!summary) return null;
  const rows = [...wrap(lowerFirst(summary)), ''];
  if(a.pure === false && a.purityReasons?.length) rows.push(...wrap(`impure: ${a.purityReasons.join('; ')}`), '');
  for(const p of params) rows.push(`@param {*} ${p}`);
  if(isAsync) rows.push('@async');
  rows.push('@returns {*}');
  return ['/**', ...rows.map(r => (r ? ` * ${r}` : ' *')), ' */'].join('\n');
}
