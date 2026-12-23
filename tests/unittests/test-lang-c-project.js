import { assert, eq, tests } from '../../lib/tinytest.js';
import { Project, compileFlags } from '../../lib/lang/c/project.js';
import * as fs from 'fs';
import * as path from 'path';
import * as std from 'std';

const FILES = {
  'CMakeLists.txt': '# root marker\n',
  'src/main.c': '#include "util.h"\nint main(void) {\n  return helper(2) + other(1);\n}\n',
  'src/util.h': 'int helper(int);\nint other(int);\n',
  'src/util.c': '#include "util.h"\nint\nhelper(int x) {\n  return x + other(x);\n}\n',
  'src/other.c': 'int other(int y) { return y; }\n',
  'src/unrelated.c': 'int unrelated(void) { return 0; }\n',
  'lib/deep/deep_fn.c': 'int deep_fn(void) { return 1; }\n',
  'build/generated.c': 'int generated(void) { return 2; }\n',
  'inc/types.h': '#define LIMIT 10\nstruct pt { int x; };\ntypedef struct pt pt_t;\n',
  'src/uses_types.c': '#include "types.h"\nint f(pt_t* p) { return p->x + LIMIT; }\n',
};

function withProject(fn) {
  const dir = fs.mkdtempSync((std.getenv('TMPDIR') ?? '/tmp') + '/lang-project-');

  for(const [name, text] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }

  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const names = (p, dir) => [...p.scanned].map(f => path.relative(dir, f)).sort();

tests({
  'from() finds the root above a source file and reads nothing'() {
    withProject(dir => {
      const p = Project.from(path.join(dir, 'src/main.c'));
      eq(p.root, dir);
      eq(p.start, path.join(dir, 'src/main.c'));
      eq(p.scanned.size, 0);
      eq(p.stats().files, null);
    });
  },
  'open() parses the file and its local includes only'() {
    withProject(dir => {
      const p = Project.from(path.join(dir, 'src/main.c'));
      p.open(p.start);
      eq(names(p, dir).join(), 'src/main.c,src/util.h');
      eq(p.ids.get('main').declaration.kind, 'function');
    });
  },
  'a name is resolved by parsing the file that defines it'() {
    withProject(dir => {
      const p = Project.from(path.join(dir, 'src/main.c'));
      p.open(p.start);
      eq(p.ids.get('helper').declaration.file, 'src/util.c');
      eq(p.ids.get('other').declaration.file, 'src/other.c');
      eq(names(p, dir).join(), 'src/main.c,src/other.c,src/util.c,src/util.h');
    });
  },
  'a file named after the function is tried first'() {
    withProject(dir => {
      const p = Project.from(dir);
      eq(p.ids.get('deep_fn').declaration.file, 'lib/deep/deep_fn.c');
      eq(p.scanned.size, 1);
    });
  },
  'types and macros are found by their shape'() {
    withProject(dir => {
      const p = Project.from(dir);
      eq(p.ids.get('LIMIT').declaration.kind, 'macro');
      eq(p.ids.get('pt').declaration.kind, 'struct');
      eq(p.ids.get('pt_t').declaration.kind, 'typedef');
      assert(!names(p, dir).includes('src/unrelated.c'));
    });
  },
  'an unknown name is asked once and ignored build directories stay unread'() {
    withProject(dir => {
      const p = Project.from(dir);
      eq(p.ids.get('nothing_like_this'), undefined);
      eq(p.ids.get('nothing_like_this'), undefined);
      eq(p.ids.get('generated'), undefined);
      assert(!p.files().some(f => f.includes('/build/')));
    });
  },
  'callers() parses the files that mention the name'() {
    withProject(dir => {
      const p = Project.from(path.join(dir, 'src/main.c'));
      p.open(p.start);
      eq(
        p
          .callers('other')
          .map(c => c.caller)
          .sort()
          .join(),
        'helper,main',
      );
      assert(!names(p, dir).includes('src/unrelated.c'));
    });
  },
  'complete() lists parsed names and likely definitions of unparsed files'() {
    withProject(dir => {
      const p = Project.from(path.join(dir, 'src/main.c'));
      p.open(p.start);
      eq(p.complete('h').length, 0);
      eq(p.complete('he').join(), 'helper');
      eq(p.complete('de').join(), 'deep_fn');
      eq(p.complete('ma').join(), 'main');
      eq(p.complete('zz').length, 0);
    });
  },
  'configs() lists the macros the conditions test, with how often they are defined'() {
    withProject(dir => {
      fs.writeFileSync(path.join(dir, 'src/cfg.h'), '#ifndef CFG_H\n#define CFG_H\n#if defined(HAVE_X) && LEVEL > 1 /* LEVEL */\n#define LEVEL 2\n#elif HAVE_Y\n#endif\n#ifdef HAVE_X\n#endif\n#endif\n');
      const p = Project.from(dir);
      const c = new Map(p.configs().map(e => [e.name, e]));
      eq(c.get('HAVE_X').uses, 2);
      eq(c.get('HAVE_X').defined, 0);
      eq(c.get('HAVE_Y').defined, 0);
      eq(c.get('CFG_H').defined, 1);
      eq(c.get('LEVEL').defined, 1);
      eq(c.get('LEVEL').uses, 1);
      eq(c.get('HAVE_X').files, 1);
      assert(!c.has('defined'));
      eq(p.configs()[0].name, 'HAVE_X');
    });
  },
  'compileFlags() reads -I -isystem -D -U in both argument forms, quotes and relative dirs'() {
    const f = compileFlags({ directory: '/w/b', command: 'cc -I../inc -I /abs -isystem sys "-DNAME=a b" -DONE -U ONE -DQ=\\"x\\" -c x.c' });

    eq(f.include.join(), '/w/inc,/abs');
    eq(f.system.join(), '/w/b/sys');
    eq(JSON.stringify(f.defines), '[["D","NAME","a b"],["D","ONE","1"],["U","ONE"],["D","Q","\\"x\\""]]');
    eq(JSON.stringify(compileFlags({ directory: '/w', arguments: ['cc', '-DA=1', '-I', 'i'] })), '{"include":["/w/i"],"system":[],"defines":[["D","A","1"]]}');
  },

  'commands() adds include and system dirs and returns the start file defines, or the shared ones for a directory'() {
    withProject(dir => {
      const entry = (file, flags) => ({ directory: dir, file, command: `cc ${flags} -c ${file}` });

      fs.mkdirSync(path.join(dir, 'build2'));
      fs.writeFileSync(path.join(dir, 'build2/compile_commands.json'), JSON.stringify([entry('src/main.c', '-Iinc -isystem sysd -DA -DB=2'), entry('src/util.c', '-Iinc -DA -DB=3 -DC')]));

      const d = new Project(dir);
      const r = d.commands();

      eq(r.file, path.join(dir, 'build2/compile_commands.json'));
      eq(r.entries, 2);
      eq(JSON.stringify([...r.defines]), '[["A","1"]]');
      eq(d.include.join(), path.join(dir, 'inc'));
      eq(d.sysDirs.join(), path.join(dir, 'sysd'));

      const s = Project.from(path.join(dir, 'src/util.c'));

      eq(JSON.stringify([...s.commands().defines]), '[["A","1"],["B","3"],["C","1"]]');
      eq(new Project(path.join(dir, 'lib')).commands(), null);
    });
  },

  'search() finds defined names by substring, prefix matches first, and parses nothing'() {
    withProject(dir => {
      const p = new Project(dir);

      eq(p.search('help').map(r => `${r.name}:${r.file}`).join(), 'helper:src/util.c');
      eq(p.search('FN').map(r => r.name).join(), 'deep_fn');
      eq(p.search('ot').map(r => r.name).join(), 'other');
      eq(p.search('o').length, 0);
      eq(p.search('generated').length, 0);
      eq(p.scanned.size, 0);
    });
  },

  'find() looks in the system dirs, quoted and angle names in their own order, and include_next skips to the next dir'() {
    withProject(dir => {
      const sysA = path.join(dir, 'sysA'),
        sysB = path.join(dir, 'sysB');
      for(const [f, t] of [['sysA/lim.h', '#include_next <lim.h>\n'], ['sysB/lim.h', '#define LIM 7\n'], ['sysB/only.h', '#define O 1\n'], ['src/only.h', '#define MINE 1\n']]) {
        fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
        fs.writeFileSync(path.join(dir, f), t);
      }

      const p = Project.from(dir);
      p.sysDirs.push(sysA, sysB);

      eq(p.find('lim.h', path.join(dir, 'src/main.c'), { system: true }), path.join(sysA, 'lim.h'));
      eq(p.find('lim.h', path.join(sysA, 'lim.h'), { system: true, next: true }), path.join(sysB, 'lim.h'));
      eq(p.find('lim.h', path.join(sysB, 'lim.h'), { system: true, next: true }), null);
      eq(p.find('only.h', path.join(dir, 'src/main.c')), path.join(dir, 'src/only.h'));
      eq(p.find('only.h', path.join(dir, 'src/main.c'), { system: true }), path.join(sysB, 'only.h'));
      eq(p.find('util.h', path.join(dir, 'src/main.c'), { system: true }), path.join(dir, 'src/util.h'));
      eq(p.find('nothing.h', path.join(dir, 'src/main.c')), null);
    });
  },
  'the call graph sees files scanned later'() {
    withProject(dir => {
      const p = Project.from(path.join(dir, 'src/main.c'));
      p.open(p.start);
      eq(p.callers('main').length, 0);
      p.ids.get('helper');
      eq(
        p
          .callers('helper')
          .map(c => c.caller)
          .join(),
        'main',
      );
    });
  },
});
