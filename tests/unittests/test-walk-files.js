import { expandPaths, walkFiles } from '../../utilities/lib/walk-files.js';
import { eq, tests } from '../../lib/tinytest.js';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { getenv } from 'std';

function tree(fn) {
  const dir = mkdtempSync((getenv('TMPDIR') || '/tmp') + '/walk-files-');

  for(const sub of ['src', 'node_modules']) mkdirSync(`${dir}/${sub}`);
  for(const f of ['b.c', 'a.h', 'x.txt', 'src/c.c', 'node_modules/d.c']) writeFileSync(`${dir}/${f}`, '');

  try {
    fn(dir, files => files.map(f => f.slice(dir.length + 1)).join(' '));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const source = name => /\.[ch]$/.test(name);

tests({
  'walkFiles() yields the matching files sorted'() {
    tree((dir, rel) => {
      eq('a.h b.c node_modules/d.c src/c.c', rel([...walkFiles(dir + '/', source)]));
      eq('a.h b.c src/c.c', rel([...walkFiles(dir, source, name => name == 'node_modules')]));
      eq('', [...walkFiles(dir + '/none', source)].join());
    });
  },
  'expandPaths() lists a file once, as first named'() {
    tree((dir, rel) => {
      symlinkSync(`${dir}/b.c`, `${dir}/src/link.c`);
      eq('a.h b.c src/c.c', rel(expandPaths([dir, `${dir}/./b.c`, `${dir}/src`, `${dir}/src/../a.h`], source, name => name == 'node_modules')));
      eq('x.c -', expandPaths(['x.c', '-', 'x.c', '-'], source).join(' '));
    });
  },
  'expandPaths() keeps what is not a directory'() {
    tree((dir, rel) => {
      eq('- x.c c.c', [...expandPaths(['-', 'x.c'], source), ...rel(expandPaths([dir + '/src'], source)).split('/').slice(1)].join(' '));
    });
  },
});
