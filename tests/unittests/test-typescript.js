/* lib/loaders/typescript.js: .ts loader, swc strip-only type removal, qjsm only.
 * only erasable syntax: no enum, parameter property or .tsx here. */
import installTypeScript from '../../lib/loaders/typescript.js';
import { getpid, exec, mkdir } from 'os';
import { open } from 'std';
import { assert, eq, tests } from '../../lib/tinytest.js';

const dir = `/tmp/qjsm-test-typescript-${getpid()}`;
/* the loader strips types with node 22.13+ */
const canStrip = exec(['sh', '-c', `node -e "require('node:module').stripTypeScriptTypes('')" >/dev/null 2>&1`]) === 0;

function write(name, text) {
  const f = open(`${dir}/${name}`, 'w');

  f.puts(text);
  f.close();
}

let hooks;

const suite = {
  'setup'() {
    mkdir(dir);
    write('a.ts', 'export class A<T> { v: T; constructor(v: T) { this.v = v; } get(): T { return this.v; } }\nexport const n: number = 5;\nexport default function f(p: { x: number }): number { return p.x; }\n');
    write('uses.ts', "import f, { A, n } from './a.ts';\nimport type { Nope } from './nope';\nexport const r: string = [new A('s').get(), n, f({ x: 3 })].join();\n");
    write('m.mts', 'export const m: string = "mts";\n');
    mkdir(`${dir}/sub`);
    write('sub/index.ts', 'export const idx: number = 7;\n');
    write('bad.ts', 'let x: = 1\n');

    hooks = installTypeScript();
  },

  async 'a .ts module loads with its types stripped'() {
    const m = await import(`${dir}/a.ts`);

    eq(5, m.n);
    eq('x', new m.A('x').get());
    eq(9, m.default({ x: 9 }));
  },

  async 'imports between .ts files work'() {
    eq('s,5,3', (await import(`${dir}/uses.ts`)).r);
  },

  async '.mts is loaded'() {
    eq('mts', (await import(`${dir}/m.mts`)).m);
  },

  async 'an extensionless specifier finds the .ts file'() {
    eq(5, (await import(`${dir}/a`)).n);
  },

  async 'a directory specifier finds index.ts'() {
    eq(7, (await import(`${dir}/sub`)).idx);
  },

  async 'a syntax error rejects the import'() {
    let error;

    try {
      await import(`${dir}/bad.ts`);
    } catch(e) {
      error = e;
    }

    assert(error && /cannot strip types/.test(error.message), String(error));
  },

  'teardown'() {
    hooks.deregister();
    exec(['rm', '-rf', dir]);
  },
};

if(canStrip) tests(suite);
else console.log('SKIP: no node with module.stripTypeScriptTypes in PATH');
