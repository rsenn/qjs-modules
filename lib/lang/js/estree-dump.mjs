/* lang/js/estree-dump.mjs: parses JS files with acorn, meriyah or seafox
 * and prints one JSON line per file, { file, ast } or { file, error }.
 * usage: node|bun|deno estree-dump.mjs PARSER FILE...
 * rule: portable, run under a JIT runtime so qjsm only reads the JSON.
 *   PARSER is acorn, meriyah, seafox or a path, found from the cwd. */
import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';
import process from 'process';

const [parser, ...files] = process.argv.slice(2);

if(!parser || !files.length) {
  process.stderr.write('usage: estree-dump.mjs PARSER FILE...\n');
  process.exit(1);
}

// the ES module build of a package in node_modules above the cwd, as the
// engines without a CommonJS loader need it, else its main file
const find = name => {
  for(let d = process.cwd(); ; d = path.dirname(d)) {
    const dir = path.join(d, 'node_modules', name);

    if(fs.existsSync(path.join(dir, 'package.json'))) {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));

      return path.join(dir, pkg.module ?? pkg.main ?? 'index.js');
    }
    if(d == path.dirname(d)) throw new Error(`${name}: not found in node_modules above ${process.cwd()}`);
  }
};
const spec = /[\/.]/.test(parser) ? path.resolve(parser) : find(parser);
const mod = await import(pathToFileURL(spec).href);

const api = [mod, mod.default, mod['module.exports']].find(m => m?.parseModule || m?.parse);

if(!api) throw new Error(`${parser}: no parse function, exports: ${Object.keys(mod)}`);

// acorn parse(src, options), meriyah and seafox parseModule and parseScript
const OPTIONS = { ecmaVersion: 'latest', next: true, ranges: true, loc: true, locations: true, raw: true };
const parse = (src, module) => {
  if(api.parseModule) return (module ? api.parseModule : api.parseScript)(src, OPTIONS);

  return api.parse(src, { ...OPTIONS, sourceType: module ? 'module' : 'script' });
};

const json = (k, v) => (typeof v == 'bigint' ? v.toString() : v instanceof RegExp ? null : v);

for(const file of files) {
  const src = fs.readFileSync(file, 'utf8');
  let ast, error;

  try {
    ast = parse(src, true);
  } catch(e) {
    try {
      ast = parse(src, false);
    } catch(e2) {
      error = String(e.message ?? e);
    }
  }

  process.stdout.write(JSON.stringify(error ? { file, error } : { file, ast }, json) + '\n');
}
