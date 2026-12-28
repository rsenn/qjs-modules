# Utilities refactoring

Removes code that `utilities/` and `examples/` duplicate, either from `lib/` or
from each other.

| Group | Tasks     | Kind                                  |
| ----- | --------- | ------------------------------------- |
| A     | A1 to A3  | use `lib/` code, same behaviour       |
| B     | B1 to B10 | share code between copies             |
| C     | C1 to C4  | use `lib/` code, behaviour changes    |

Line numbers are those of 2026-12-28 and drift. Find the code by name:
`grep -n 'NAME' FILE`.

## Before starting

- `git status` must be clean for the files the task names. B1, B6, B7 and C4
  touch files that the offset work (`lib/lexer/offsets.js`) changed: that work
  has to be committed first.
- B1, B6 and B7 must keep the calls to `utf16Positions()` and `indexMap()`
  from `lexer/offsets.js`.

## Every task

1. Change only the files the task lists, plus `ChangeLog`.
2. Write or extend the test first and run it against the old code. It passes,
   except where the task says **behaviour change**.
3. Make the change.
4. Run the commands below. Stop at the first failure.

```sh
B=build/$(cc -dumpmachine)
export QUICKJS_MODULE_PATH="$PWD/$B;$PWD/lib"

( ulimit -v 4000000; timeout 60 qjsm tests/unittests/test-NAME.js )

cmake -B $B -S .          # only when a test file is new, ctest globs them
cmake --build $B
timeout 590 systemd-run --user --scope -q -p MemoryMax=4G -p MemorySwapMax=0 \
  ctest --test-dir $B --timeout 60 -j4
cmake --install $B
```

5. One commit with only the task's files, push.
6. Tick the task here and in `TODO.md`.

A test of a script without exports runs it as a child process, as
`tests/unittests/test-highlight.js` does:

```js
const script = join(resolve(dirname(scriptArgs[0]), '../../utilities'), 'NAME.js');
const dir = mkdtempSync((getenv('TMPDIR') || '/tmp') + '/NAME-');

eq(exec([process.execPath, script, ...args], { block: true }), 0);
```

## Order

```
A1 ── B4        B2 ── B3, B4, B5        B6 ── B7
A2, A3, B1, B8, B9, B10                 independent
C1 to C4                                last, each only if wanted
```

---

## A. Use `lib/` code, same behaviour

### A1: `isFile` in `move-modules.js`

- [ ] done

**Files:** `utilities/move-modules.js`, new
`tests/unittests/test-move-modules.js`.

**Now** (`:50`), the same body as `isFile` in `lib/path.js:164`:

```js
const isFile = p => {
  try {
    return statSync(p).isFile();
  } catch(e) {
    return false;
  }
};
```

**Steps**

1. Write the test. In a temp dir create `a.js` (`export const a = 1;`) and
   `main.js` (`import { a } from './a.js';`), run
   `move-modules.js -r DIR DIR/a.js DIR/sub.js`. Check `--help` for the exact
   argument form first.
2. Assert: `sub.js` exists, `a.js` is gone, `main.js` imports `./sub.js`.
3. Add a second case: a missing source exits non-zero.
4. Delete the local `isFile`.
5. The script imports `* as path from 'path'`. Either add
   `import { isFile } from 'path';` or write `path.isFile` at each use
   (`:124`, `:399`, `:414`, `:467`, `:493`).
6. `statSync` stays imported, other code uses it.

**Done when:** `grep -c 'const isFile' utilities/move-modules.js` prints 0 and
the test passes.

**Watch out:** `ctx.isFile` (`:229`, `:467`) is a cache, not this function.
Leave the property name.

### A2: `base64` in `extract-c.js`

- [ ] done

**Files:** `utilities/extract-c.js`, `tests/unittests/test-extract-c.js`.

**Now** (`:2231` to `:2242`): the table `B64` and a loop in the exported
`base64(s)`, used by `copyText()` for the OSC 52 escape.

**After**

```js
export const base64 = s => btoa(unescape(encodeURIComponent(s)));
```

**Steps**

1. Add to the `base64()` case of the test:
   `eq(base64('é€😀'), 'w6nigqzwn5iA');` and `eq(base64(''), '');`.
   Run against the old code, correct the literal from its output if needed.
2. Add `btoa` to the existing `import { getOpt, isMainModule } from 'util';`.
3. Replace the function, delete `B64`.

**Done when:** `grep -c 'B64' utilities/extract-c.js` prints 0 and the test
passes unchanged.

### A3: `visibleLength` and `plainLen` in `extract-c.js`

- [ ] done

**Files:** `utilities/extract-c.js`, `tests/unittests/test-extract-c.js`.

**Now:** two copies of one function.

```js
const visibleLength = s => String(s).replace(/\x1b\[[0-9;]*m/g, '').length;  // :122
const plainLen = t => t.replace(/\x1b\[[0-9;]*m/g, '').length;               // :925
```

**Steps**

1. Add `import { stripAnsi } from 'terminal/core';`.
2. `:500` and `:2428`: `visibleLength(x)` becomes `stripAnsi(String(x)).length`.
   The `String()` is needed, rows are `String` objects (see `tag`, `:121`).
3. `:1053`, `:1156`, `:1181`, `:1346`: `plainLen(x)` becomes
   `stripAnsi(x).length`.
4. Delete both definitions.

**Done when:** `grep -cE 'visibleLength|plainLen' utilities/extract-c.js`
prints 0, the test passes, and `qjsm utilities/extract-c.js -b FILE.c` in a
terminal draws the panes with straight borders.

**Watch out:** `stripAnsi` removes more kinds of escapes than the old regexp.
The browser only writes SGR, so lengths are equal.

---

## B. Share code between copies

### B1: `skipParens` and `skipQualifiers`

- [ ] done

**Files:** `lib/c-functions.js`, `utilities/source-scanner.js`,
`tests/unittests/test-lang-c-functions.js`.

**Now:** defined twice, `lib/c-functions.js:11` and `:28`,
`utilities/source-scanner.js:89` and `:105`. The bodies differ in `==` against
`===` and in comments.

**Steps**

1. `diff` the two pairs. Any difference in logic is kept in the shared one.
2. Test: import both from `c-functions` and assert, on the tokens of
   `f(a(b)) __attribute__((x)) const {`:
   - `skipParens` returns the index past the matching `)`,
   - `skipParens` returns -1 on `f((`,
   - `skipQualifiers` returns the index of `{`.
3. Add `export` to both functions in `lib/c-functions.js`.
4. In `source-scanner.js`: `import { skipParens, skipQualifiers } from
   'c-functions';`, delete the two copies and their comments.

**Done when:** `grep -rn 'function skip\(Parens\|Qualifiers\)' lib utilities`
lists two lines, both in `lib/c-functions.js`, and `test-source-scanner.js`
passes.

**Watch out:** do not share `tokenize`. `source-scanner.js` keeps preprocessor
tokens, `c-functions.js` drops them.

### B2: helper for atomic file replacement

- [ ] done

**Files:** new `utilities/lib/write-atomic.js`, new
`tests/unittests/test-write-atomic.js`, `CMakeLists.txt`.

**Source:** `writeAtomic` in `utilities/jsonpp.js:45`, the version with the
most error checks.

**Interface**

```js
/* replaces file with data through a temp file beside it, keeping its mode.
 *
 *   string              file  an existing file
 *   string|ArrayBuffer  data  the new content
 *
 * throws Error, file is then unchanged and no temp file is left. */
export function writeAtomic(file, data)
```

**Steps**

1. Copy the function and the imports it needs from `os`, `std` and `fs`.
2. Change the temp suffix from `.jsonpp-XXXXXX` to `.tmp-XXXXXX`.
3. Add the file to
   `install(FILES utilities/lib/... DESTINATION bin/lib)` in `CMakeLists.txt`.
4. Test cases:
   - a string replaces the content,
   - an `ArrayBuffer` replaces the content, bytes equal,
   - mode `0o755` and `0o600` are kept,
   - a missing file throws and creates nothing,
   - a file in a read-only dir throws, content unchanged (skip when root),
   - after every case the dir holds only the files the test made.

**Done when:** the test passes and `cmake --install` lists
`bin/lib/write-atomic.js`. No script uses it yet.

### B3: `jsonpp.js` uses the helper

- [ ] done (needs B2)

**Files:** `utilities/jsonpp.js`, new `tests/unittests/test-jsonpp.js`.

**Steps**

1. Test: write `{"a":[1,2]}` with mode `0o600`, run `jsonpp.js -w FILE`, assert
   the indented content, the mode, and that the dir holds one file.
2. Add a case: an invalid JSON file stays byte for byte as it was, exit status
   non-zero.
3. `import { writeAtomic } from './lib/write-atomic.js';`
4. Delete the local `writeAtomic` and its comment. The call at `:215` stays.
5. Remove the imports only it used: check `fdopen`, `stat`, `remove`,
   `rename`, `mkstempSync`, `nameSync`.

**Done when:** `grep -c 'function writeAtomic' utilities/jsonpp.js` prints 0.

### B4: `move-modules.js` uses the helper

- [ ] done (needs A1, B2)

**Files:** `utilities/move-modules.js`, `tests/unittests/test-move-modules.js`.

**Now** (`:153`): `replaceFile(file, text)`, writes `file.new` and renames it.

**Steps**

1. Add to the A1 test: the importer has mode `0o755` before the move and after.
2. `import { writeAtomic } from './lib/write-atomic.js';`
3. `:562`: `replaceFile(p.file, ...)` becomes `writeAtomic(p.file, ...)`.
4. Delete `replaceFile` and its comment.
5. Remove `chmodSync` and `unlinkSync` from the `fs` import if unused.

**Done when:** `grep -c 'replaceFile' utilities/move-modules.js` prints 0.

**Watch out:** the old temp name was `file.new`. A test or doc that names it
needs the change (`grep -rn '\.new' doc/utilities/move-modules.md`).

### B5: `resolve-imports.js` uses the helper

- [ ] done (needs B2)

**Files:** `utilities/resolve-imports.js`,
`tests/unittests/test-resolve-imports.js`.

**Now** (`:263`): `FileReplacer(file)` returns a writer with `puts`, `write`
and `close`, streaming to `file.new`. Used at `:1411` and `:1467`.

**After**

```js
function FileReplacer(file) {
  const chunks = [];

  return {
    puts: str => chunks.push(str),
    close() {
      writeAtomic(file, chunks.join(''));
      console.log(`${file} written (${sizeSync(file)} bytes)`);
    },
  };
}
```

**Steps**

1. Check every use of the two writers for calls other than `puts` and
   `close`: `grep -n 'writer\.\|out\.' utilities/resolve-imports.js`. Code at
   `:1467` shares `out` with `FdWriter`, which also takes `ArrayBuffer`s: if
   any arrive, collect bytes instead of strings.
2. Test: add to the `-N`, `-S` and `-m` cases that the mode `0o755` is kept and
   no `*.new` or temp file is left.
3. A missing target file: `writeAtomic` requires an existing one. Both call
   sites rewrite a file that was just read, check that this still holds.
4. Replace the function, drop the imports only it used.

**Done when:** `grep -c "'\.new'" utilities/resolve-imports.js` prints 0 and
all cases pass.

### B6: offset to line and column

- [ ] done

**Files:** new `utilities/lib/line-table.js`, new
`tests/unittests/test-line-table.js`, `CMakeLists.txt`.

**Source:** `lineTable` in `utilities/extract-comments.js:35`.

**Interface**

```js
/* a lookup from a string index of source to its position, 1-based.
 *
 *   lineTable('ab\ncd')(4)   // { line: 2, column: 2, lineStart: 3 } */
export function lineTable(source)
```

**Steps**

1. Move a copy of the function there, unchanged.
2. Add it to the `bin/lib` install line.
3. Test cases:

| source   | index | line | column | lineStart |
| -------- | ----- | ---- | ------ | --------- |
| `''`     | 0     | 1    | 1      | 0         |
| `ab\ncd` | 0     | 1    | 1      | 0         |
| `ab\ncd` | 2     | 1    | 3      | 0         |
| `ab\ncd` | 3     | 2    | 1      | 3         |
| `ab\ncd` | 5     | 2    | 3      | 3         |
| `a\n`    | 2     | 2    | 1      | 2         |

**Done when:** the test passes and the file is installed. No script uses it
yet.

### B7: use `line-table.js`

- [ ] done (needs B6)

**Files:** `utilities/extract-comments.js`, `utilities/parse-ast.js`,
`utilities/remove-dead-functions.js`, `tests/unittests/test-extract-comments.js`,
`tests/unittests/test-remove-dead-functions.js`, new
`tests/unittests/test-parse-ast.js`.

One commit per script.

**`extract-comments.js`**

1. Import `lineTable`, delete the local one. The use at `:283` stays.

**`parse-ast.js`**

1. Test first: parse a two line source with a syntax error on line 2 and check
   the `LINE:COLUMN:` prefix of the message. Parse a good source with the
   location option and check one `loc.start` of the AST
   (`--help` names the option).
2. Replace `locator` (`:60`):

```js
const locate = lineTable(text),
  at = offset => {
    const { line, column } = locate(offset);

    return { offset, line, column };
  };
```

   The AST is printed as JSON, so `loc` keeps exactly `offset`, `line` and
   `column`, in this order.
3. `:213` calls `locator(text)` in the error path: use `lineTable(text)` there.

**`remove-dead-functions.js`**

1. Test first: a `--script` case where the removed function starts on line 1
   and one where it ends at the end of a file without a newline.
2. `:194`: build `const at = lineTable(source);` once, outside the span loop,
   and write `at(offset).line`.
3. Delete `lineNumber`. Keep `lineStart` and `lineEndInclusive`.

**Done when:**
`grep -rn 'function \(locator\|lineNumber\|lineTable\)' utilities` lists only
`utilities/lib/line-table.js`.

### B8: `hex` in the terminal widgets

- [ ] done

**Files:** `lib/terminal/widgets.js`, `examples/color-pickers.js`,
`doc/js/terminal.md`, `tests/unittests/test-terminal-pickers.js`.

**Now:** the same line at `widgets.js:455` and `color-pickers.js:22`:

```js
const hex = rgb => '#' + rgb.map(v => v.toString(16).padStart(2, '0')).join('');
```

**Steps**

1. Test: `eq(hex([0, 128, 255]), '#0080ff');`.
2. Add `export` in `widgets.js`, with a one line comment.
3. In the example add `hex` to its import from `terminal/widgets` (or from
   `terminal` if `lib/terminal.js` re-exports the widgets, check), delete the
   copy.
4. Document `hex` in `doc/js/terminal.md` beside the pickers.

**Done when:** the test passes and `qjsm examples/color-pickers.js` in a
terminal prints `#rrggbb` values on exit.

### B9: one `clamp` for the terminal code

- [ ] done

**Files:** `lib/terminal/internal.js`, `lib/terminal/form.js`,
`lib/terminal/widgets.js`, `utilities/extract-c.js`, tests below.

**Now:** three definitions of `clamp(v, lo, hi)`, at `form.js:20`,
`widgets.js:456` and `extract-c.js:1357`.

**Steps**

1. Add to `lib/terminal/internal.js`:
   `export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));`
2. Test: `clamp(5, 0, 3)` is 3, `clamp(-1, 0, 3)` is 0, and `clamp(5, 0, -1)`
   is 0, the lower bound wins.
3. Import it in the three files from `terminal/internal`, delete the copies.
4. `lib/terminal/internal.js` is compiled into `qjsm`: rebuild before testing.

**Done when:** `grep -rn 'const clamp' lib/terminal utilities` lists one line,
and `test-terminal-form.js`, `test-terminal-pickers.js`, `test-extract-c.js`
pass.

**Watch out:** `util.clamp` is `(min, max, value)`, do not use it.

### B10: one whitespace test in `resolve-imports.js`

- [ ] done

**Files:** `utilities/resolve-imports.js`,
`tests/unittests/test-resolve-imports.js`.

**Now**

```js
function IsWhitespace(str) {                                        // :146
  if(types.isArrayBuffer(str)) str = toString(str);
  return str.trim() == '';
}

const IsWhiteSpace = str => /^\s*$/.test(str) || str.trim() == '';  // :230
```

**Steps**

1. Keep `IsWhitespace`. The regexp in the other adds nothing, `trim()` removes
   the same characters as `\s`.
2. Change the two uses of `IsWhiteSpace` (`:709`, `:713`) and delete it.

**Done when:** `grep -c 'IsWhiteSpace' utilities/resolve-imports.js` prints 0
and the bundle cases of the test pass.

---

## C. Use `lib/` code, behaviour changes

### C1: `clipAnsi` in `extract-c.js`

- [ ] done (**behaviour change**)

**Files:** `utilities/extract-c.js`, `tests/unittests/test-extract-c.js`.

**Change:** `clipAnsi(s, w)` (`:2139`) becomes `truncate(s, w, '')` from
`terminal/core`.

| input, width 3            | `clipAnsi`        | `truncate`        |
| ------------------------- | ----------------- | ----------------- |
| `abcdef`                  | `abc`             | `abc`             |
| `ESC[31mabcdefESC[0m`     | `ESC[31mabcESC[0m` | `ESC[31mabcESC[0m` |
| `漢字abc`                 | `漢字a`           | `漢`              |

The last row is the change: width counts terminal cells.

**Steps**

1. In the `clipAnsi()` test case replace the calls, add the wide row.
2. Import `truncate`, replace every call (`grep -n 'clipAnsi(' `), pass `''`
   as the third argument, the default adds `…`.
3. Rows are `String` objects in places: pass `String(x)` where the value may
   be one.
4. Delete `clipAnsi` and drop it from the test's import.

**Done when:** `grep -c 'clipAnsi' utilities/extract-c.js` prints 0, and the
browser draws a file with non-ASCII comments without shifted borders.

### C2: `pad` in `unused-functions.js`

- [ ] done (**behaviour change**)

**Files:** `utilities/unused-functions.js`, new
`tests/unittests/test-unused-functions.js`.

**Change:** delete `pad` (`:57`), import `pad` from `terminal/core`. Both cut
with `…` and fill with spaces. They differ in two cases:

- wide characters count 2 in the new one,
- width 0: the old one returns a string too long, the new one `''`.

**Steps**

1. Check whether the script runs with a pipe for stdin and stdout. If it does,
   test the printed table with a name longer than its column. If it needs a
   terminal, check by hand and say so in the commit message.
2. Replace the three uses (`:141`, `:155`, `:165`) and the import.

**Done when:** `grep -c 'function pad' utilities/unused-functions.js` prints 0
and the columns line up.

### C3: `findExe` in `extract-c.js`

- [ ] done (**behaviour change**)

**Files:** `utilities/extract-c.js`, `tests/unittests/test-extract-c.js`.

**Change:** `findExe(name)` (`:2244`) becomes `which(name) !== null` with
`import { which } from 'bun/util';`. A file on `PATH` that is not executable
no longer counts.

**Steps**

1. Measure the start time before:
   `time qjsm utilities/extract-c.js --help`, three runs.
2. Replace it in `defaultEditor()` (`:2271`), delete `findExe`.
3. Measure again. More than 20 ms slower: stop, keep the old function and note
   the result here.
4. Test: `defaultEditor` is not exported. Export it, set `PATH` to a temp dir
   with a `subl` of mode `0o644`, expect `null` (unset `EXTRACT_C_EDITOR`),
   then `0o755`, expect `subl {loc}`.

**Done when:** the test passes and the start time holds.

### C4: `escapeHtml` in `highlight.js`

- [ ] done (**behaviour change**)

**Files:** `utilities/highlight.js`, `tests/unittests/test-highlight.js`.

**Change:** `escapeHtml` (`:119`) becomes `escapeHTML` from `bun/util`.
`"` becomes `&quot;` and `'` becomes `&#x27;` in the HTML output.

**Steps**

1. Add a test case: `highlight.js -f html` on a C file holding
   `"<a&b>" 'c'`, assert the escaped text of the new form. It fails on the old
   code, that is the change.
2. Check the file names that name the HTML format with `--help`.
3. Import `escapeHTML`, replace the three uses (`:177` to `:181`), delete
   `escapeHtml`.

**Done when:** the test passes and the output opens in a browser as before.

---

## Not to be merged

- `quote` in `git-watch.js` quotes for the shell, `util.quote` does not.
- `BufferFile` in `list-exports.js` and `resolve-imports.js` share a name but
  cache differently.
- `tokenize` in `source-scanner.js` and `c-functions.js`, see B1.
