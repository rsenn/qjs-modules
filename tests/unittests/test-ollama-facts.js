/* test-ollama-facts.js: model pick, prompt, answer parsing, AST cross-check, JSDoc text */
import * as std from 'std';
import { pickModel, analysisPrompt, parseAnalysis, crossCheck, renderJsdoc } from '../../utilities/lib/ollama-facts.js';

const check = (what, ok) => {
  if(!ok) {
    console.log(`FAIL test-ollama-facts: ${what}`);
    std.exit(1);
  }
};

check('wanted installed wins', pickModel(['qwen2.5-coder:latest', 'x:1'], 'x:1') === 'x:1');
check('wanted missing falls back', pickModel(['qwen2.5-coder:latest'], 'x:1') === 'qwen2.5-coder:latest');
check('preference order', pickModel(['codegeex4:latest', 'qwen3.5:9b']) === 'qwen3.5:9b');
check('any coder', pickModel(['bar:1', 'foo-coder:1']) === 'foo-coder:1');
check('first installed', pickModel(['bar:1', 'baz:2']) === 'bar:1');
check('none', pickModel([]) === null);

check('plain json', parseAnalysis('{"pure":true}').pure === true);
check('fenced json', parseAnalysis('```json\n{"pure":false}\n```').pure === false);
check('garbage', parseAnalysis('not json') === null);
check('non-object', parseAnalysis('3') === null);

const r = crossCheck({ pure: true, writes: [], closureCaptures: [{ name: 'ghost' }, { name: 'state' }] }, { externalWrites: ['state'], closures: ['state'] });
check('ast wins on pure', r.analysis.pure === false);
check('pure disagreement', r.disagreements.some(d => d.field === 'pure'));
check('writes disagreement', r.disagreements.some(d => d.field === 'writes'));
check('ghost reported', r.disagreements.some(d => d.field === 'closureCaptures' && d.model === 'ghost'));
check('ghost dropped', r.analysis.closureCaptures.length === 1 && r.analysis.closureCaptures[0].name === 'state');
check('reason added', r.analysis.purityReasons.length === 1);
check('agreement is silent', crossCheck({ pure: true }, { externalWrites: [], closures: [] }).disagreements.length === 0);

const m = analysisPrompt({ file: 'repl.js', name: 'f', kind: 'function', code: 'function f() {}', scope: [], topDeps: ['a'], imports: [] });
check('prompt roles', m[0].role === 'system' && m[1].role === 'user');
check('prompt code', m[1].content.includes('code:') && m[1].content.includes('function f() {}'));
check('prompt strict json', m[0].content.includes('strict JSON'));

const j = renderJsdoc({ summary: 'adds', pure: true }, { params: ['a', 'b'], isAsync: true });
check('jsdoc ends', j.startsWith('/**') && j.endsWith(' */'));
check('jsdoc params', j.split('\n').filter(l => l.includes('@param')).length === 2);
check('jsdoc async', j.includes('@async'));
check('jsdoc no summary', renderJsdoc({ pure: true }) === null);
check('jsdoc lowercase', renderJsdoc({ summary: 'Adds two numbers' }).includes(' * adds two'));
check('jsdoc keeps identifier', renderJsdoc({ summary: 'OllamaClient wrapper' }).includes(' * OllamaClient'));
check('jsdoc width', renderJsdoc({ summary: 'word '.repeat(60) }).split('\n').every(l => l.length <= 78));

console.log('ok test-ollama-facts');
