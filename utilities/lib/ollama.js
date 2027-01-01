/* local Ollama client for the tools: endpoint, installed models, one
 * JSON answer, and an answer cache. bun only (fetch, fs, crypto); pure
 * helpers are in ./ollama-facts.js */
import fs from 'fs';
import crypto from 'crypto';
import { parseAnalysis } from './ollama-facts.js';

/* endpoint: the argument, else $OLLAMA_HOST (host[:port] or URL), else
 * 127.0.0.1:11434 */
export function ollamaUrl(arg = '') {
  const raw = arg || process.env.OLLAMA_HOST || '127.0.0.1:11434';
  return /^https?:\/\//.test(raw) ? raw.replace(/\/+$/, '') : `http://${raw.replace(/^0\.0\.0\.0/, '127.0.0.1')}`;
}

/* installed model names, or null when nothing answers within timeoutMs
 * (the caller stays static-only) */
export async function installedModels(url, timeoutMs = 500) {
  try {
    const r = await fetch(`${url}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) });
    return (await r.json()).models.map(m => m.name);
  } catch(e) {
    return null;
  }
}

/* one JSON answer from the model; one retry that says "return valid JSON
 * only"; null when it still fails.
 *
 *   returns  { obj, raw } or null
 */
export async function askJson(url, model, messages, { timeoutS = 120, numCtx = 16384, temperature = 0.2 } = {}) {
  for(let attempt = 0; attempt < 2; attempt++) {
    const msgs = attempt ? [...messages, { role: 'user', content: 'Return valid JSON only.' }] : messages;
    try {
      const r = await fetch(`${url}/api/chat`, {
        method: 'POST',
        signal: AbortSignal.timeout(timeoutS * 1000),
        body: JSON.stringify({ model, messages: msgs, stream: false, format: 'json', options: { temperature, num_ctx: numCtx } }),
      });
      const text = (await r.json()).message?.content;
      const obj = parseAnalysis(text);
      if(obj) return { obj, raw: text };
    } catch(e) {
      /* retry, then give up */
    }
  }
  return null;
}

/* cache of answers: key = sha256 of the model and everything the prompt
 * contains */
const CACHE = `${process.env.HOME}/.cache/extract-js-ollama.json`;

export const cacheKey = (messages, model) => crypto.createHash('sha256').update(model + JSON.stringify(messages)).digest('hex');

export function cacheGet(key) {
  try {
    return JSON.parse(fs.readFileSync(CACHE, 'utf8'))[key] ?? null;
  } catch(e) {
    return null;
  }
}

export function cachePut(key, value) {
  let all = {};
  try {
    all = JSON.parse(fs.readFileSync(CACHE, 'utf8'));
  } catch(e) {}
  all[key] = value;
  fs.mkdirSync(`${process.env.HOME}/.cache`, { recursive: true });
  fs.writeFileSync(CACHE, JSON.stringify(all));
}
