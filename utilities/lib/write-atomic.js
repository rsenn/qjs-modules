/* write-atomic.js: replaces file with data through a temp file beside it, keeping its mode.
 *
 *   string              file  an existing file
 *   string|ArrayBuffer  data  the new content
 *
 * throws Error, file is then unchanged and no temp file is left. */
import { fdopen, open as std_open, out as std_out, err as std_err, exit } from 'std';
import { open as os_open, O_RDONLY, read as os_read, close as os_close, stat, remove, rename } from 'os';
import { mkstempSync, nameSync, chmodSync } from 'fs';

export function writeAtomic(file, data) {
  const [st, err] = stat(file);

  if(err) throw new Error(`cannot stat '${file}'`);

  let tmp;
  const fd = mkstempSync((tmp = `${file}.tmp-XXXXXX`));
  if(fd < 0) throw new Error(`cannot create '${tmp}'`);
  else tmp = nameSync(fd);
  const f = fdopen(fd, 'w');

  try {
    if(typeof data == 'string') f.puts(data);
    else f.write(data, 0, data.byteLength);
    f.flush();
    if(f.error()) throw new Error(`write '${tmp}' failed`);
  } catch(error) {
    f.close();
    remove(tmp);
    throw error;
  }

  f.close();
  chmodSync(tmp, st.mode & 0o7777);

  if(rename(tmp, file) !== 0) {
    remove(tmp);
    throw new Error(`cannot replace '${file}'`);
  }
}