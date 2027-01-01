/* test-comments.js: the comment above a function, in the project style */
import * as std from 'std';
import { leadingComment, needsComment, commentPrompt, checkComment, renderComment } from '../../utilities/lib/comments.js';

const check = (what, ok) => {
  if(!ok) {
    console.log(`FAIL test-comments: ${what}`);
    std.exit(1);
  }
};

const at = (src, name) => src.indexOf(name);

/* what is above a declaration */
let src = 'const a = 1;\n\nfunction f() {}\n';
check('none above', leadingComment(src, at(src, 'function f')) === null);
check('a blank line is a gap', leadingComment('/* x */\n\nfunction f() {}', 12) === null);

src = '/** one line */\nfunction f() {}\n';
let c = leadingComment(src, at(src, 'function f'));
check('jsdoc one-liner', c && c.lines === 1 && c.text === 'one line' && c.from === 0);

src = '/**\n * first\n * second\n */\nfunction f() {}\n';
c = leadingComment(src, at(src, 'function f'));
check('multi line block', c.lines === 2 && c.text === 'first\nsecond');

src = 'x;\n  // one\n  // two\n  function f() {}\n';
c = leadingComment(src, at(src, 'function f'));
check('line comments', c.lines === 2 && c.indent === '  ' && src.slice(c.from, c.to) === '  // one\n  // two\n'.slice(2) || src.slice(c.from, c.to).includes('// one'));

src = '/* a */\n/* b */\nfunction f() {}\n';
c = leadingComment(src, at(src, 'function f'));
check('only the nearest block', c.text === 'b' && src.slice(0, c.from) === '/* a */\n');

check('none needs one', needsComment(null));
check('one line needs more', needsComment({ lines: 1, text: 'x' }));
check('a tag only counts as none', needsComment({ lines: 1, text: '@returns {string}' }));
check('two lines are left alone', !needsComment({ lines: 2, text: 'a\nb' }));
check('--include-documented', needsComment({ lines: 3, text: 'a\nb\nc' }, true));

/* the prompt */
const m = commentPrompt({ file: 'repl.js', name: 'f', kind: 'fn', code: 'function f(a) {}', params: ['a'], existing: '' });
check('prompt', m[0].content.includes('strict JSON') && m[1].content.includes('function f(a) {}') && m[1].content.includes('parameters: a'));

/* the answer */
let r = checkComment({ summary: 'The function drops the turn.', params: [{ name: 'messages', type: 'array', desc: 'the conversation' }], returns: null }, ['messages']);
check('summary cleaned', r.spec && r.spec.summary === 'drops the turn' && r.spec.params[0].type === 'Array' && r.spec.returns === null);
check('a missing param is an error', checkComment({ summary: 'x', params: [] }, ['a']).error);
check('no summary is an error', checkComment({ params: [] }, []).error);
check('"nothing" is no return', checkComment({ summary: 'x', params: [], returns: 'nothing' }, []).spec.returns === null);
check('identifier keeps its case', checkComment({ summary: 'OllamaClient wrapper', params: [] }, []).spec.summary === 'OllamaClient wrapper');
check('unknown type dropped', checkComment({ summary: 'x', params: [{ name: 'a', type: 'Frobnicator', desc: 'd' }] }, ['a']).spec.params[0].type === '');

/* the block */
check('short one-liner', renderComment({ summary: 'adds one', params: [], returns: null }) === '/* adds one */\n');
const spec = { summary: 'drops the turn that began with turnMsg', params: [{ name: 'messages', type: 'Array', desc: 'the conversation, changed in place' }, { name: 'n', type: 'number', desc: 'how many' }], returns: 'how many messages were cut' };
const block = renderComment(spec, { indent: '  ' });
check('block shape', block.startsWith('  /* drops the turn') && block.endsWith('  */\n'));
check('columns aligned', block.includes(' *   Array   messages  the conversation') && block.includes(' *   number  n         how many'));
check('returns row', block.includes(' *   returns  how many messages were cut'));
check('width', block.split('\n').every(l => l.length <= 75 + 4));
check('a long return wraps under its text', (() => { const b = renderComment({ summary: 's', params: [], returns: 'word '.repeat(30).trim() }).split('\n'); return b.filter(l => l.startsWith(' *            word')).length >= 1 && b.every(l => l.length <= 79); })());
check('kept one-liner starts lowercase', renderComment(spec, { keep: 'True if ready' }).startsWith('/* true if ready'));
check('kept identifier keeps its case', renderComment(spec, { keep: 'OllamaClient wrapper' }).startsWith('/* OllamaClient wrapper'));
check('kept one-liner is the summary', renderComment(spec, { keep: 'my words' }).startsWith('/* my words\n'));
check('no type column when no types', !renderComment({ summary: 's', params: [{ name: 'a', type: '', desc: 'd' }], returns: null }).includes('  a  d  '));

console.log('ok test-comments');
