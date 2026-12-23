/* lang/js/estree.js: the identifier index of lang/js.js, from an ESTree AST.
 * exports: index (AST into the index), scan (parse files, then index),
 *   scanExternal (parse in node, bun or deno, read the JSON here).
 * depends on: fs, and lang/js.js for the lexer fallback of a file that does
 *   not parse. The parser is injected, any ESTree parser with positions does.
 * rule: same records and rules as the lexer backend, see lang/js.js. */
import * as fs from 'fs';
import * as path from 'path';
import * as std from 'std';
import { findIdentifiers } from 'lang/js.js';

const quote = s => `'${s.replace(/'/g, `'\\''`)}'`;

const SKIP = new Set(['type', 'loc', 'range', 'start', 'end']);
const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const CLASSES = new Set(['ClassDeclaration', 'ClassExpression']);
const isNode = v => v && typeof v == 'object' && typeof v.type == 'string';

function position(n) {
  const s = n.loc?.start,
    e = n.loc?.end;

  return { line: s.line, column: s.column + 1, offset: n.start ?? n.range[0], end: n.end ?? n.range[1], endLine: e.line, endColumn: e.column + 1 };
}

// names a binding pattern introduces
function bound(p, out = []) {
  switch (p?.type) {
    case 'Identifier':
      out.push(p);
      break;
    case 'ObjectPattern':
      for(const x of p.properties) bound(x.type == 'RestElement' ? x : x.value, out);
      break;
    case 'ArrayPattern':
      for(const x of p.elements) bound(x, out);
      break;
    case 'AssignmentPattern':
      bound(p.left, out);
      break;
    case 'RestElement':
      bound(p.argument, out);
      break;
  }

  return out;
}

// names declared anywhere inside a function, nested functions excluded:
// shadowing is function-granular, a let in a block hides the name in the
// whole function
function declared(n, out) {
  if(!isNode(n)) return;

  if(FUNCTIONS.has(n.type) || CLASSES.has(n.type)) {
    if(n.type == 'FunctionDeclaration' || n.type == 'ClassDeclaration') if (n.id) out.add(n.id.name);
    return;
  }

  if(n.type == 'VariableDeclaration') for(const d of n.declarations) for(const id of bound(d.id)) out.add(id.name);
  if(n.type == 'CatchClause' && n.param) for(const id of bound(n.param)) out.add(id.name);

  for(const k in n)
    if(!SKIP.has(k)) for(const c of Array.isArray(n[k]) ? n[k] : [n[k]]) declared(c, out);
}

/**
 * index: adds the declarations, imports, exports and uses of an ESTree
 * Program to an identifier index.
 *
 * Only module-scope declarations are recorded, with kind function (also
 * a const bound to a function or arrow), class, data or import. A use has
 * in set to the module-scope binding that contains it, and is left out
 * where a parameter or a local declaration of the same name hides the
 * module binding. Property names, object keys, member names and labels are
 * not uses.
 *
 *   object  ast        a Program, nodes carry loc and start/end or range
 *   Map     opts.ids   index to add to, default a new one
 *   string  opts.file  file name in the records
 *   returns Map        name to { declaration, prototype, references }
 */
export function index(ast, { ids = new Map(), file = '<ast>' } = {}) {
  const entry = name => ids.get(name) ?? ids.set(name, { name, declaration: null, prototype: [], references: [] }).get(name);
  const exported = new Set();

  const declare = (id, kind, extra = {}) => {
    const e = entry(id.name);

    if(!e.declaration) e.declaration = { kind, file, ...position(id), ...extra };
  };

  const valueKind = init => (init && FUNCTIONS.has(init.type) ? 'function' : init && CLASSES.has(init.type) ? 'class' : 'data');

  // walk state: the scopes hiding module names, and the owner binding
  let scopes = [],
    owner;

  const use = n => {
    if(scopes.some(s => s.has(n.name))) return;
    entry(n.name).references.push({ file, ...position(n), ...(owner ? { in: owner } : {}) });
  };

  const walkList = list => {
    for(const c of list ?? []) walk(c);
  };

  const pattern = p => {
    switch (p?.type) {
      case 'ObjectPattern':
        for(const x of p.properties) {
          if(x.computed) walk(x.key);
          pattern(x.type == 'RestElement' ? x.argument : x.value);
        }
        break;
      case 'ArrayPattern':
        for(const x of p.elements) pattern(x);
        break;
      case 'AssignmentPattern':
        pattern(p.left);
        walk(p.right);
        break;
      case 'RestElement':
        pattern(p.argument);
        break;
      case 'MemberExpression':
        walk(p);
        break;
    }
  };

  const fn = (n, selfName) => {
    const s = new Set(selfName ? [selfName] : []);

    for(const p of n.params) for(const id of bound(p)) s.add(id.name);
    declared(n.body, s);
    scopes.push(s);
    for(const p of n.params) pattern(p);
    walk(n.body);
    scopes.pop();
  };

  const klass = n => {
    scopes.push(new Set(n.type == 'ClassExpression' && n.id ? [n.id.name] : []));
    walk(n.superClass);
    for(const m of n.body.body) {
      if(m.computed) walk(m.key);
      if(m.type == 'StaticBlock') {
        const names = new Set();

        for(const c of m.body) declared(c, names);
        scopes.push(names);
        walkList(m.body);
        scopes.pop();
      } else walk(m.value);
    }
    scopes.pop();
  };

  function walk(n) {
    if(!isNode(n)) return;

    switch (n.type) {
      case 'Identifier':
        use(n);
        return;
      case 'FunctionDeclaration':
      case 'FunctionExpression':
        fn(n, n.type == 'FunctionExpression' ? n.id?.name : undefined);
        return;
      case 'ArrowFunctionExpression':
        fn(n);
        return;
      case 'ClassDeclaration':
      case 'ClassExpression':
        klass(n);
        return;
      case 'MemberExpression':
        walk(n.object);
        if(n.computed) walk(n.property);
        return;
      case 'MemberChain':
        if(n.computed) walk(n.property);
        return;
      case 'Property':
        if(n.computed) walk(n.key);
        walk(n.value);
        return;
      case 'VariableDeclaration':
        for(const d of n.declarations) {
          pattern(d.id);
          walk(d.init);
        }
        return;
      case 'LabeledStatement':
        walk(n.body);
        return;
      case 'BreakStatement':
      case 'ContinueStatement':
      case 'MetaProperty':
      case 'Literal':
      case 'PrivateIdentifier':
      case 'ImportDeclaration':
      case 'ExportAllDeclaration':
        return;
    }

    for(const k in n)
      if(!SKIP.has(k)) for(const c of Array.isArray(n[k]) ? n[k] : [n[k]]) walk(c);
  }

  // one top-level declaration: what it declares, then its uses, owned by it
  const top = (n, isExport) => {
    const mark = id => isExport && exported.add(id.name);
    const run = (name, nodes) => {
      owner = name;
      scopes = [];
      for(const x of nodes) walk(x);
    };

    switch (n.type) {
      case 'FunctionDeclaration':
        if(n.id) {
          declare(n.id, 'function');
          mark(n.id);
        }
        return run(n.id?.name, [n]);
      case 'ClassDeclaration':
        if(n.id) {
          declare(n.id, 'class');
          mark(n.id);
        }
        return run(n.id?.name, [n]);
      case 'VariableDeclaration':
        for(const d of n.declarations) {
          const ids = bound(d.id);

          for(const id of ids) {
            declare(id, valueKind(d.init));
            mark(id);
          }
          run(ids[0]?.name, [{ type: 'VariableDeclaration', declarations: [d] }]);
        }
        return;
      case 'ImportDeclaration':
        for(const s of n.specifiers)
          declare(s.local, 'import', { module: n.source.value, imported: s.type == 'ImportSpecifier' ? (s.imported.name ?? s.imported.value) : s.type == 'ImportNamespaceSpecifier' ? '*' : 'default' });
        return;
      case 'ExportNamedDeclaration':
        if(n.declaration) return top(n.declaration, true);
        if(!n.source) for(const s of n.specifiers) exported.add(s.local.name);
        return;
      case 'ExportDefaultDeclaration':
        if(n.declaration.id && (FUNCTIONS.has(n.declaration.type) || CLASSES.has(n.declaration.type))) return top({ ...n.declaration, type: n.declaration.type.replace('Expression', 'Declaration') }, true);
        if(n.declaration.type == 'Identifier') exported.add(n.declaration.name);
        return run(undefined, [n.declaration]);
      default: {
        // a statement at module level: names it declares hide module names inside it
        const s = new Set();

        declared(n, s);
        owner = undefined;
        scopes = [s];
        walk(n);
      }
    }
  }

  for(const n of ast.body) top(n, false);

  for(const name of exported) if(ids.get(name)?.declaration) ids.get(name).declaration.exported = true;

  return ids;
}

/**
 * scan: parses every file with the given parser and builds one index.
 * A file the parser rejects is indexed by the lexer backend instead.
 *
 *   string[]  files        JS sources
 *   function  opts.parse   (source, file) to a Program with loc and offsets
 *   returns   Map          see index()
 */
export function scan(files, { parse }) {
  const ids = new Map();

  for(const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    let ast;

    try {
      ast = parse(source, file);
    } catch(e) {}

    if(ast) index(ast, { ids, file });
    else findIdentifiers(source, file, ids);
  }

  return ids;
}

/**
 * scanExternal: like scan, but the parser runs in another runtime. acorn,
 * meriyah and seafox are fast under the JIT of node, bun or deno, so
 * estree-dump.mjs parses there and qjsm only reads the JSON ASTs.
 *
 *   string[]  files           JS sources
 *   string    opts.parser     acorn, meriyah, seafox or a module path
 *   string    opts.runtime    command line, default node (bun, deno run -A)
 *   string    opts.cwd        directory the parser is found from, default .
 *   returns   Map             see index()
 */
export function scanExternal(files, { parser, runtime = 'node', cwd = '.' }) {
  const script = import.meta.url.replace(/^file:\/\//, '').replace(/[^\/]*$/, 'estree-dump.mjs');
  const f = std.popen(`cd ${quote(cwd)} && ${runtime} ${quote(script)} ${quote(parser)} ${files.map(f => quote(path.resolve(f))).join(' ')}`, 'r');
  const text = f.readAsString();
  const code = f.close();
  const ids = new Map();
  const lines = text.split('\n').filter(l => l);

  // one line per file, in order, so the names stay as given
  if(code != 0 || lines.length != files.length) throw new Error(`${runtime} ${parser}: exit ${code}, ${lines.length} of ${files.length} files parsed`);

  lines.forEach((line, i) => {
    const { ast } = JSON.parse(line);

    if(ast) index(ast, { ids, file: files[i] });
    else findIdentifiers(fs.readFileSync(files[i], 'utf8'), files[i], ids);
  });

  return ids;
}
