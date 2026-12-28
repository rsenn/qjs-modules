/* walk-files.js: the files below a directory, for the other utilities.
 * rule: entries come sorted, a directory that cannot be read gives nothing. */
import { readdir } from 'os';

/* yields the path of every file below dir whose name match() accepts.
 *
 *   string    dir    where to start, a trailing slash is dropped
 *   function  match  name => bool, the files to yield
 *   function  skip   name => bool, entries neither yielded nor entered
 */
export function* walkFiles(dir, match = () => true, skip = () => false) {
  const [entries, err] = readdir(dir);
  if(err || !entries) return;

  for(const entry of entries.sort()) {
    if(entry == '.' || entry == '..' || skip(entry)) continue;

    const p = `${dir.replace(/\/+$/, '')}/${entry}`,
      [sub, subErr] = readdir(p);

    if(!subErr && sub) yield* walkFiles(p, match, skip);
    else if(match(entry)) yield p;
  }
}

/* replaces each directory in paths by walkFiles() of it. Other paths stay as
 * they are, also the - that stands for standard input. */
export function expandPaths(paths, match, skip) {
  return paths.flatMap(p => {
    const [entries, err] = readdir(p);

    return p != '-' && !err && entries ? [...walkFiles(p, match, skip)] : [p];
  });
}
