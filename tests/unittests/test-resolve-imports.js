/* utilities/resolve-imports.js: bundling a file import, and --module-map (-M NAME=PATH),
 * which turns an import specifier like 'extendArray' into a file import so it is bundled. */
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, symlinkSync, chmodSync, statSync, rmSync, readdirSync } from 'fs';
import { open, O_WRONLY, O_CREAT, O_TRUNC, exec, close } from 'os';
import { resolve, dirname, join } from 'path';
import { getenv } from 'std';
import { assert, eq, tests } from '../../lib/tinytest.js';

const script = resolve(dirname(scriptArgs[0]), '../../utilities/resolve-imports.js');
const dir = mkdtempSync(join(getenv('TMPDIR') || '/tmp', 'resolve-imports-'));
const out = join(dir, 'out.js');
const write = (name, text) => writeFileSync(join(dir, name), text);
const read = name => readFileSync(join(dir, name), 'utf-8');

/* runs from `dir`, so the relative paths in the arguments are relative to it;
 * os.exec rather than child_process: output goes to a log file */
function run(...args) {
  const log = join(dir, 'run.log');
  const fd = open(log, O_WRONLY | O_CREAT | O_TRUNC, 0o644);
  const status = exec([process.execPath, script, ...args], { cwd: dir, stdout: fd, stderr: fd, block: true });

  close(fd);

  return { status, stdout: read('run.log'), stderr: '' };
}

tests({
  'setup'() {
    write('helper.js', "import { isString } from 'util';\nexport const greet = n => 'hi ' + n;\n");
    write('main.js', "import { greet } from 'mylib';\nimport * as os from 'os';\nconsole.log(greet('x'));\n");
    write('sub.js', "import { greet } from 'pkg/helper.js';\nconsole.log(greet('y'));\n");
    mkdirSync(join(dir, 'libdir'));
    write('libdir/helper.js', "export const greet = n => 'hello ' + n;\n");
  },

  'without -M a bare name is a builtin and stays an import'() {
    const r = run('-o', 'out.js', 'main.js');

    eq(r.status, 0);
    assert(/from 'mylib'/.test(read('out.js')), read('out.js'));
    assert(!/start of/.test(read('out.js')));
  },

  '-M NAME=PATH bundles the mapped file'() {
    const r = run('-M', 'mylib=./helper.js', '-o', 'out.js', 'main.js');
    const text = read('out.js');

    eq(r.status, 0);
    assert(/start of 'helper\.js'/.test(text), text);
    assert(/export const greet/.test(text), text);
    assert(!/from 'mylib'/.test(text), text);
  },

  'the builtin imports are hoisted once, not repeated in the bundled body'() {
    run('-M', 'mylib=./helper.js', '-o', 'out.js', 'main.js');

    const text = read('out.js');

    eq(text.match(/^import .* from 'util';$/gm).length, 1);
    eq(text.match(/^import .* from 'os';$/gm).length, 1);
  },

  'an absolute PATH works the same as a relative one'() {
    const r = run('-M', 'mylib=' + join(dir, 'helper.js'), '-o', 'out.js', 'main.js');

    eq(r.status, 0);
    assert(/start of 'helper\.js'/.test(read('out.js')), read('out.js'));
  },

  'NAME/sub/path with a mapped directory'() {
    const r = run('-M', 'pkg=./libdir', '-o', 'out.js', 'sub.js');

    eq(r.status, 0);
    assert(/hello/.test(read('out.js')), read('out.js'));
  },

  '-M may be repeated'() {
    write('both.js', "import { greet } from 'mylib';\nimport { greet as g2 } from 'pkg/helper.js';\nconsole.log(greet('a'), g2('b'));\n");

    const r = run('-M', 'mylib=./helper.js', '-M', 'pkg=./libdir', '-o', 'out.js', 'both.js');

    eq(r.status, 0);
    assert(/start of 'helper\.js'/.test(read('out.js')) && /start of 'libdir\/helper\.js'/.test(read('out.js')), read('out.js'));
  },

  'a malformed or missing mapping is an error'() {
    const a = run('-M', 'mylib', '-o', 'out.js', 'main.js');
    const b = run('-M', 'mylib=./nope.js', '-o', 'out.js', 'main.js');

    eq(a.status, 1);
    assert(/expects NAME=PATH/.test(a.stdout + a.stderr), a.stdout + a.stderr);
    eq(b.status, 1);
    assert(/does not exist/.test(b.stdout + b.stderr), b.stdout + b.stderr);
  },

  '-d prints the dependency tree'() {
    const r = run('-d', '-M', 'mylib=./helper.js', '-o', 'out.js', 'main.js');

    eq(r.status, 0);
    assert(/main\.js \(0\)\s+└─ helper\.js \(1\)/.test(r.stdout), r.stdout);
  },

  '-q silences diagnostics but keeps the output'() {
    const loud = run('-M', 'mylib=./helper.js', '-o', 'out.js', 'main.js');
    const quiet = run('-q', '-M', 'mylib=./helper.js', '-o', 'out.js', 'main.js');

    eq(quiet.status, 0);
    eq(quiet.stdout, '');
    assert(loud.stdout.length > 0, 'expected diagnostics without -q');
    assert(/start of 'helper\.js'/.test(read('out.js')), read('out.js'));
  },

  'an unresolved import exits 1 and reports its location'() {
    write('bad.js', "import { a } from './nope.js';\n");

    for(const args of [['-o', 'out.js', 'bad.js'], ['-q', '-o', 'out.js', 'bad.js']]) {
      const r = run(...args);

      eq(r.status, 1);
      assert(/bad\.js:1:1: cannot resolve module '\.\/nope\.js'/.test(r.stdout), r.stdout);
    }
  },

  'list-imports lists the imports of the given file, builtins included'() {
    write('li.js', "import { greet } from './helper.js';\nimport * as os from 'os';\nimport def, { a as b } from 'somepkg';\nconst x = 1;\nimport late from './libdir/helper.js';\nconst d = await import('./sub.js');\nconst r = require('./main.js');\n");
    symlinkSync(script, join(dir, 'list-imports.js'));
    symlinkSync(join(dirname(script), 'lib'), join(dir, 'lib'));

    const log = join(dir, 'li.log');
    const fd = open(log, O_WRONLY | O_CREAT | O_TRUNC, 0o644);
    const status = exec([process.execPath, join(dir, 'list-imports.js'), 'li.js'], { cwd: dir, stdout: fd, stderr: fd, block: true });

    close(fd);

    const text = read('li.log');

    eq(status, 0);
    assert(/^li\.js:helper\.js greet$/m.test(text), text);
    assert(/^li\.js:os /m.test(text), text);
    assert(/^li\.js:somepkg .*b/m.test(text), text);
    assert(/^li\.js:libdir\/helper\.js late$/m.test(text), text);
    assert(/^li\.js:sub\.js $/m.test(text), text);
    assert(/^li\.js:main\.js r$/m.test(text), text);
  },

  '-q still reports argument errors'() {
    const r = run('-q', '-M', 'bogus', 'main.js');

    assert(r.status != 0 && r.stdout.length > 0, r.stdout);
  },

  'a comment inside a bundled import statement is removed with -C'() {
    write('cm.js', "import { greet /* inline note */ } from 'mylib';\n// trailing comment\nconsole.log(greet('x'));\n");

    const r = run('-C', '-M', 'mylib=./helper.js', '-o', 'out.js', 'cm.js');
    const text = read('out.js');

    eq(r.status, 0);
    assert(/start of 'helper\.js'/.test(text) && !/inline note|trailing comment/.test(text), text);
    assert(/console\.log\(greet\('x'\)\);/.test(text), text);
  },

  'a side-effect import is bundled'() {
    write('side.js', "globalThis.sideEffect = 1;\n");
    write('se.js', "import './side.js';\nconsole.log(globalThis.sideEffect);\n");

    const r = run('-o', 'out.js', 'se.js');

    eq(r.status, 0);
    assert(/start of 'side\.js'/.test(read('out.js')), read('out.js'));
  },

  '-G assigns the exported names of an export list; -E drops the list'() {
    write('lib1.js', 'export const k = 7;\n');
    write('g.js', "import { k } from './lib1.js';\nexport { b as bee, c };\nconst b = 3, c = 4;\nconsole.log(k, b, c);\n");

    eq(run('-G', '-o', 'out.js', 'g.js').status, 0);
    assert(/Object\.assign\(globalThis, \{ bee: b, c \}\);/.test(read('out.js')), read('out.js'));
    assert(/^export \{ b as bee, c \};$/m.test(read('out.js')), read('out.js'));

    eq(run('-G', '-E', '-o', 'out.js', 'g.js').status, 0);
    assert(!/^export \{ b as bee, c \};$/m.test(read('out.js')), read('out.js'));
  },

  'a package directory resolves through exports, main or index.js'() {
    for(const [name, pkg, file] of [
      ['pkgmain', { main: 'entry.js' }, 'entry.js'],
      ['pkgexports', { exports: { '.': { import: './esm.js', require: './cjs.js' } } }, 'esm.js'],
      ['pkgstring', { exports: './str.js' }, 'str.js'],
      ['pkgindex', { name: 'x' }, 'index.js'],
    ]) {
      mkdirSync(join(dir, name));
      write(name + '/package.json', JSON.stringify(pkg));
      write(name + '/' + file, `globalThis.${name} = 1;\n`);
      write(`use-${name}.js`, `import './${name}';\n`);

      eq(run('-o', 'out.js', `use-${name}.js`).status, 0, name);
      assert(new RegExp(`start of '${name}/${file.replace('.', '\\.')}'`).test(read('out.js')), name + ':\n' + read('out.js'));
    }
  },

  '--merge rewrites the file in place and keeps its mode'() {
    write('mg.js', "import { a } from 'os';\nimport { b } from 'os';\nconsole.log(a, b);\n");
    chmodSync(join(dir, 'mg.js'), 0o640);

    const r = run('-m', 'mg.js');

    eq(r.status, 0);
    eq(read('mg.js'), "import { a, b } from 'os';\nconsole.log(a, b);\n");
    eq(statSync(join(dir, 'mg.js')).mode & 0o777, 0o640);
    assert(!readdirSync(dir).some(name => name.startsWith('mg.js.')), 'temporary file left behind');
  },

  '--merge rewrites each of several files'() {
    for(const name of ['m1.js', 'm2.js']) write(name, "import { a } from 'os';\nimport { b } from 'os';\nconsole.log(a, b);\n");

    eq(run('-m', 'm1.js', 'm2.js').status, 0);

    for(const name of ['m1.js', 'm2.js']) eq(read(name), "import { a, b } from 'os';\nconsole.log(a, b);\n");
  },

  'an import after other statements is bundled too'() {
    write('late.js', "console.log(1);\nimport { greet } from 'mylib';\nconsole.log(greet('z'));\n");

    eq(run('-M', 'mylib=./helper.js', '-o', 'out.js', 'late.js').status, 0);
    assert(/start of 'helper\.js'/.test(read('out.js')) && !/from 'mylib'/.test(read('out.js')), read('out.js'));
  },

  'text outside ASCII before an import keeps the byte ranges right'() {
    write('utf.js', "/* \u00e4\u00f6\u00fc \ud83d\ude00 */\nimport { greet } from 'mylib';\nconsole.log(greet('\u00e4'));\n");

    eq(run('-M', 'mylib=./helper.js', '-o', 'out.js', 'utf.js').status, 0);

    const text = read('out.js');

    assert(/\u00e4\u00f6\u00fc \ud83d\ude00 \*\/\n+\/\* -+ start of 'helper\.js'/.test(text) && /\nconsole\.log\(greet\('\u00e4'\)\);/.test(text), text);
  },

  'a shebang line stays a line of its own'() {
    write('sb.js', "#!/usr/bin/env qjsm\nimport * as os from 'os';\nconsole.log(os);\n");

    eq(run('-o', 'out.js', 'sb.js').status, 0);
    assert(/^#!\/usr\/bin\/env qjsm\nimport \* as os from 'os';\n/.test(read('out.js')), read('out.js'));
  },

  '--merge keeps side-effect imports and a namespace next to named ones'() {
    write('mg2.js', "import * as os from 'os';\nimport 'globals';\nimport { exec } from 'os';\nconsole.log(os, exec);\n");

    eq(run('-m', 'mg2.js').status, 0);
    eq(read('mg2.js'), "import * as os from 'os';\nimport { exec } from 'os';\nimport 'globals';\nconsole.log(os, exec);\n");
  },

  'a package in node_modules is bundled through its package.json'() {
    mkdirSync(join(dir, 'node_modules/@sc/codec/dist'), { recursive: true });
    write('node_modules/@sc/codec/package.json', JSON.stringify({ name: '@sc/codec', main: 'dist/codec.umd.js', exports: { '.': { import: './dist/codec.mjs', default: './dist/codec.umd.js' } } }));
    write('node_modules/@sc/codec/dist/codec.mjs', 'export const encode = s => s;\n');
    write('nm.js', "import { encode } from '@sc/codec';\nimport * as os from 'os';\nconsole.log(encode('x'), os);\n");

    eq(run('-o', 'out.js', 'nm.js').status, 0);
    assert(/start of 'node_modules\/@sc\/codec\/dist\/codec\.mjs'/.test(read('out.js')) && !/from '@sc\/codec'/.test(read('out.js')), read('out.js'));

    const r = run('--list-imports', 'nm.js');

    assert(/^nm\.js:node_modules\/@sc\/codec\/dist\/codec\.mjs encode$/m.test(r.stdout), r.stdout);
  },

  '-N rewrites a namespace import to the members used'() {
    write(
      'ns.js',
      "#!/usr/bin/env qjsm\nimport * as os from 'os';\nimport * as path from 'path';\nimport * as std from 'std';\nconst exit = 1;\nstd.puts(`${os?.getpid() > 0} ${path . basename('/a/b')} ${exit}\\n`);\nstd.puts(os.getcwd()[0].length + ' ' + typeof std.exit + ' ' + { path: 1 }.path + '\\n'); // std.err\n",
    );

    eq(run('-N', 'ns.js').status, 0);
    eq(
      read('ns.js'),
      "#!/usr/bin/env qjsm\nimport { getpid, getcwd } from 'os';\nimport { basename } from 'path';\nimport { puts, exit as std_exit } from 'std';\nconst exit = 1;\nputs(`${getpid() > 0} ${basename('/a/b')} ${exit}\\n`);\nputs(getcwd()[0].length + ' ' + typeof std_exit + ' ' + { path: 1 }.path + '\\n'); // std.err\n",
    );

    const log = join(dir, 'ns.log');
    const fd = open(log, O_WRONLY | O_CREAT | O_TRUNC, 0o644);

    eq(exec([process.execPath, 'ns.js'], { cwd: dir, stdout: fd, block: true }), 0);
    close(fd);
    assert(/^true b 1\n\d+ function 1\n$/.test(read('ns.log')), read('ns.log'));
  },

  '-N keeps a namespace that is used in another way'() {
    const text = "import * as os from 'os';\nimport * as std from 'std';\nstd.puts(Object.keys(os) + os.O_RDONLY);\n";

    write('nk.js', text);

    const r = run('-N', 'nk.js');

    eq(r.status, 0);
    eq(read('nk.js'), text.replace('* as std', '{ puts }').replace('std.puts', 'puts'));
    assert(/keeping '\* as os'.*line 3/.test(r.stdout), r.stdout);
  },

  '-N keeps a namespace with a member its module lacks'() {
    write('lib.js', "export const a = 1;\nexport * from './more.js';\n");
    write('more.js', 'export function b() {}\nexport default 2;\n');

    const text = "import * as os from 'os';\nimport * as m from './lib.js';\nimport * as n from './lib.js';\nimport * as x from 'nope';\nos.getuid?.();\nx.y();\nm.a + m.b;\nn.default;\n";

    write('miss.js', text);

    const r = run('-N', 'miss.js');

    eq(r.status, 0);
    eq(read('miss.js'), text.replace('* as m', '{ a, b }').replace('m.a + m.b', 'a + b'));
    assert(/keeping '\* as os': 'os' has no export getuid/.test(r.stdout), r.stdout);
    assert(/keeping '\* as n': '\.\/lib\.js' has no export default/.test(r.stdout), r.stdout);
    assert(/keeping '\* as x': the exports of 'nope' cannot be told/.test(r.stdout), r.stdout);
  },

  '-NMODULES rewrites only the imports of these modules'() {
    const text = "import * as os from 'os';\nimport * as std from 'std';\nimport * as path from 'path';\nstd.puts(path.basename('a') + os.getpid());\n";
    const only = (...names) =>
      names.reduce((s, n) => s.replace(`* as ${n}`, `{ ${{ os: 'getpid', std: 'puts', path: 'basename' }[n]} }`).replace(`${n}.`, ''), text);

    for(const [args, expected] of [
      [['-Nos'], only('os')],
      [['-Nos,std'], only('os', 'std')],
      [['--named-imports=path'], only('path')],
      [['-Nos', '-Npath'], only('os', 'path')],
      [['-Nfs'], text],
      [['--named-imports'], only('os', 'std', 'path')],
    ]) {
      write('nm2.js', text);
      eq(run(...args, 'nm2.js').status, 0);
      eq(read('nm2.js'), expected);
    }
  },

  '-S rewrites named imports to a namespace'() {
    write('lib.js', "export const a = 1, b = 2;\nexport default 3;\n");
    write(
      'st.js',
      "import d, { a } from './lib.js';\nimport { b as c } from './lib.js';\nimport { basename } from 'path';\nimport { puts } from 'std';\nconst path = 1;\nconst o = { a, c: 2, x: [path, c] };\n// a b\nputs(`${a + c + d}${o.a}${o.c}${o.x} ${basename('/p/q')}\\n`);\n",
    );

    eq(run('-S', 'st.js').status, 0);
    eq(
      read('st.js'),
      "import d, * as lib from './lib.js';\nimport * as pathNs from 'path';\nimport * as std from 'std';\nconst path = 1;\nconst o = { a: lib.a, c: 2, x: [path, lib.b] };\n// a b\nstd.puts(`${lib.a + lib.b + d}${o.a}${o.c}${o.x} ${pathNs.basename('/p/q')}\\n`);\n",
    );

    const log = join(dir, 'st.log');
    const fd = open(log, O_WRONLY | O_CREAT | O_TRUNC, 0o644);

    eq(exec([process.execPath, 'st.js'], { cwd: dir, stdout: fd, block: true }), 0);
    close(fd);
    eq(read('st.log'), '6121,2 q\n');
  },

  '-SMODULES limits it, exported and shadowed names keep their import'() {
    const text = "import { getpid } from 'os';\nimport { puts } from 'std';\nimport { join } from 'path';\nexport { getpid };\nfunction f(join) { return join; }\nputs(f(join('a')));\n";

    write('sk.js', text);

    const r = run('-S', 'sk.js');

    eq(r.status, 0);
    eq(read('sk.js'), text.replace('{ puts }', '* as std').replace('puts(f', 'std.puts(f'));
    assert(/keeping the import of 'os': 'getpid' is exported/.test(r.stdout), r.stdout);
    assert(/keeping the import of 'path': 'join' is also a local name/.test(r.stdout), r.stdout);

    write('sk.js', text);
    eq(run('--star-imports=os', 'sk.js').status, 0);
    eq(read('sk.js'), text);

    assert(run('-S', '-N', 'sk.js').status != 0);
  },

  '-S then -N gets the named imports back'() {
    const text = "import { getpid, exec } from 'os';\nimport { puts } from 'std';\nputs(typeof getpid + typeof exec);\n";

    write('rt.js', text);
    eq(run('-S', 'rt.js').status, 0);
    eq(run('-N', 'rt.js').status, 0);
    eq(read('rt.js'), text);
  },

  '--help describes every option'() {
    const r = run('--help'),
      options = readFileSync(script, 'utf-8').matchAll(/^      '?([a-z-]+)'?: \[(?:false|true|'NAME=PATH'|'\[MODULES\]'), .*, (?:'(\w)'|null)\],$/gm);
    let count = 0;

    eq(r.status, 0);

    for(const [, name, short] of options) {
      count++;
      assert(short && 'cefisv'.includes(short) ? r.stdout.includes(`-${short}`) : r.stdout.includes(`--${name}`), name);
    }

    assert(count > 30, `${count} options`);
  },

  'cleanup'() {
    rmSync(dir, { recursive: true, force: true });
  },
});
