/**
 * branches-cli: `extract-js.js --list-branches` and `--split-branch=...`.
 *
 *   string  source          the file text
 *   object  ast             its meriyah Program
 *   string  file            its path (written with --yes, FILE.bak keeps the old text)
 *   Array   splitBranches   [{ line, name }], [{ line: NaN }] for "all", null to list
 *   boolean assumeYes       write the file
 *
 * Prints one row per branch: line, size, name, ok or why refused, the locals of
 * the main function it uses; a dry run ends with the diff.
 */
import fs from 'fs';
import { spawnSync } from 'child_process';
import { walkAst } from './ast.js';
import { splitBranch, applyEdits, commandName } from './branch-split.js';

/* `if(COND on prompt) { ... }` directly in a block: the command chain */
const isBranch = (n, parent, source) =>
  n.type === 'IfStatement' && parent?.type === 'BlockStatement' && !n.alternate && n.consequent.type === 'BlockStatement' && /\bprompt\b/.test(source.slice(n.test.start, n.test.end)) && /["\/]\/?[a-z-]/.test(source.slice(n.test.start, n.test.end));

export function runBranches({ source, ast, file, splitBranches, assumeYes }) {
  const ifs = [];
  walkAst(ast, (n, parent) => {
    if(isBranch(n, parent, source)) ifs.push(n);
  });

  /* --split-branch=all: every branch of the chain, named from its condition (/undo -> cmdUndo) */
  const taken = new Set();
  const all = splitBranches?.length === 1 && Number.isNaN(splitBranches[0].line);
  const asked = all ? ifs.map(n => ({ line: n.loc.start.line, name: commandName(source.slice(n.test.start, n.test.end), taken) })) : splitBranches;
  const rows = (asked ?? ifs.map(n => ({ line: n.loc.start.line, name: '' }))).map(b => ({ ...b, ...splitBranch(source, ast, { line: b.line, name: b.name || 'cmdX' }) }));
  const lines = source.split('\n');
  let total = 0;

  for(const r of rows) {
    total += r.size;
    const used = r.closures?.length ? `  main: ${r.closures.join(',')}${r.closureWrites.length ? ` (writes ${r.closureWrites.join(',')})` : ''}` : '';
    const state = r.ok ? `ok${r.falls ? ' falls through' : ''}  (${r.params.join(', ')})` : `REFUSED: ${r.errors.join('; ')}`;
    console.log(`${String(r.line).padStart(6)}  ${String(r.size).padStart(4)} lines  ${r.name ? r.name.padEnd(18) : ''}${state}${used}  ${lines[r.line - 1].trim().slice(0, 50)}`);
  }
  console.log(`${rows.length} branches, ${total} lines, ${rows.filter(r => r.ok).length} can be split`);
  if(!splitBranches) return;

  const edits = rows.filter(r => r.ok).flatMap(r => r.edits);
  const text = applyEdits(source, edits);

  if(assumeYes) {
    fs.copyFileSync(file, `${file}.bak`);
    fs.writeFileSync(file, text);
    console.log(`wrote ${file} (${rows.filter(r => r.ok).length} branches split, old text in ${file}.bak)`);
    return;
  }

  const tmp = `${file}.split-preview`;
  fs.writeFileSync(tmp, text);
  const d = spawnSync('diff', ['-u', file, tmp], { encoding: 'utf8' });
  fs.unlinkSync(tmp);
  console.log(d.stdout.split('\n').slice(0, 120).join('\n'));
  console.log('dry run: add --yes to write');
}
