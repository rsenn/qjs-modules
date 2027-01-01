# Utilities refactoring

Removes code that `utilities/` and `examples/` duplicate, either from `lib/` or
from each other, and moves reusable code of `utilities/` into `lib/`.

| Group | Tasks     | Kind                                  |
| ----- | --------- | ------------------------------------- |
| A     | A1 to A3  | use `lib/` code, same behaviour       |
| B     | B1 to B10 | share code between copies             |
| C     | C1 to C4  | use `lib/` code, behaviour changes    |
| D     | D1 to D7  | fold `c-functions.js` into `lang/c.js` |
| E     | E1 to E6  | move code of `extract-c.js` to `lib/` |
| F     | F1 to F7  | scanners and dead code tools          |
| G     | G1 to G11 | import and export tools               |

Line numbers are those of 2026-12-28 and drift. Find the code by name:
`grep -n 'NAME' FILE`.

## Before starting

- `git status` must be clean for the files the task names.
- B1, B6 and B7 must keep the calls to `utf16Positions()` and `indexMap()`
  from `lexer/offsets.js`.

## Every task

1. Change only the files the task lists, plus `ChangeLog`.
2. Write or extend the test first and run it against the old code. It passes,
   except where the task says **behaviour change**, or where it fails only
   because the new export or field is missing.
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
C1 to C4                                only if wanted
D1, D2 ── D3 ── D4 ── D5, D6 ── D7      D2 to D7 only after a yes
E1, E2, E5, E6, E3 ── E4                independent
F2, F3, F4 ── F5 ── F6                  independent
B7, D5 ── F1            F3, F5 ── F7      F1 waits for group D too
G1 ── G2    G3 ── G4    B10 ── G5       G4, G5, G6 ── G7 ── G8, G9 ── G10 ── G11
```

- D7 deletes the module B1 exports from: D7 moves the two helpers to `lang/c.js`.
- B5 changes `FileReplacer`, which G8 deletes: skip B5 if G7 comes first.

---

## A. Use `lib/` code, same behaviour

### A1: `isFile` in `move-modules.js`

- [x] done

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

- [x] done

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

- [x] done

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

- [x] done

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

- [x] done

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

- [x] done (needs B2)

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

- [x] done (needs A1, B2)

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

- [x] done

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

- [x] done (needs B6)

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

- [x] done (**behaviour change**)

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

- [x] done (**behaviour change**)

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

- [x] done (**behaviour change**)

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

- [x] done (**behaviour change**)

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

## D. Fold `c-functions.js` into `lang/c.js`

Start D2 to D7 only after a yes: `TODO.md` still lists this as a decision. D1 is a bug
fix and worth doing either way.

### D1: `findFunctions` skips trailing attributes

- [x] done (**behaviour change**)

**Files:** `lib/lang/c.js`, `tests/unittests/test-extract-c.js`, `BUGS`.

**Now:** `findFunctions()` (`:105`) takes the identifier before the last `( )` in front of `{`, so
`int f(void) __attribute__((unused)) { return 0; }` is named `__attribute__`.

**Steps**

1. Test: that source gives the one name `f`. Add `__declspec(x)` before the type and
   `f() const {`.
2. Skip `__attribute__((...))`, `__declspec(...)` and qualifiers after the parameter list,
   as `skipQualifiers()` in `c-functions.js` does.
3. Remove `c-findfunctions-attribute-name` from `BUGS`.

**Done when:** the new cases and the whole of `test-extract-c.js` pass.

### D2: name offset, declaration start and lines in `findFunctions`

- [x] done

**Files:** `lib/lang/c.js`, `tests/unittests/test-extract-c.js`, `doc/js/lang.md`.

**Now:** records are `{ name, line, column, start, end }`, `start` includes leading comments.
`remove-dead-functions.js` needs the declaration without them.

**Steps**

1. Test a function with a comment above it: `declStart` is at the return type, `nameStart`
   at the name, `declStartLine` and `endLine` are 1-based.
2. Add `nameStart`, `declStart`, `declStartLine` and `endLine`.
3. Document the fields.

**Done when:** the new case passes, `start` is unchanged.

**Watch out:** `utilities/split.js` and `extract-c.js` use `start` with the comment.

### D3: prototype finder

- [x] done (needs D2)

**Files:** `lib/lang/c.js`, `tests/unittests/test-extract-c.js`, `doc/js/lang.md`.

**Now:** only `c-functions.js` finds prototypes (`findFunctionPrototypes`, `:184`).

**Steps**

1. Test `int f(int);`, a prototype with a trailing attribute, and `x = f(1);` inside a body
   (not a prototype).
2. Export `findPrototypes(source, filename)` with the records of D2.

**Done when:** the cases pass.

### D4: compare the old and new finders

- [x] done (needs D1, D3)

**Files:** new `tests/unittests/test-lang-c-finders.js`.

**Now:** nothing shows that the two agree on real code.

**Steps**

1. Run `findFunctionDefinitions`/`findFunctions` and both prototype finders over
   `quickjs-*.c` and `src/**/*.c`.
2. Compare name, declaration start offset and end offset.
3. Fix each difference in `lang/c.js`, one test case each. Where the old finder is wrong,
   list the case in the test as expected.

**Done when:** no unexplained difference.

### D5: port `remove-dead-functions.js`

- [x] done (needs D4)

**Files:** `utilities/remove-dead-functions.js`, `tests/unittests/test-remove-dead-functions.js`.

**Now:** imports both finders from `c-functions` (`:16`), uses `name`, `startLine`,
`startOffset`, `declStartOffset`, `endOffset`.

**Steps**

1. Run the existing test, then import `findFunctions` and `findPrototypes` from `lang/c.js`.
2. Map the fields: `startLine` to `line`, `startOffset` to `nameStart`, `declStartOffset`
   to `declStart`, `endOffset` to `end`.
3. Fix the comment at `:7`.

**Done when:** `grep -c c-functions utilities/remove-dead-functions.js` prints 0, the test passes.

### D6: port `nm-symbols.js`

- [x] done (needs D4)

**Files:** `utilities/nm-symbols.js`, new `tests/unittests/test-nm-symbols.js`.

**Now:** `findDeadFunctions()` calls `findFunctionDefinitions` (`:939`). No test.

**Steps**

1. Test first, as a child process (see `--help` for the flags): a temp dir with a C file of
   one exported and one unused static function, built into a `.so` with `cc -shared`.
   Skip when there is no `cc`.
2. Save the JSON output on the repo itself before the change.
3. Use `findFunctions`, map `startLine` to `line` and `declStartLine` as is.
4. Diff the saved output against the new one.

**Done when:** the test passes and the diff is empty or explained.

### D7: delete `lib/c-functions.js`

- [x] done (needs D5, D6)

**Files:** `lib/c-functions.js`, `lib/lang/c.js`, `utilities/source-scanner.js`,
`doc/js/c-functions.md`, `doc/js/README.md`, `doc/js/lang.md`,
`tests/unittests/test-lang-c-functions.js`,
`tests/unittests/test-lang-c-finders.js`, `tests/unittests/test-extract-c.js`, `TODO.md`.

**Now:** no tool needs it after D5 and D6, except `source-scanner.js` if B1 is done.

**Steps**

1. If B1 is done: move `skipParens` and `skipQualifiers` to `lang/c.js`, export them,
   point `source-scanner.js` and the B1 test cases there.
2. Move the cases of `test-lang-c-functions.js` that still apply, the non-BMP offset
   ones too, to `test-extract-c.js`. In `test-lang-c-finders.js` replace the comparison
   with fixed expectations.
   Then delete the module, its doc, its old test and the line in `doc/js/README.md`.
3. Fix the comments that name it: `grep -rn c-functions lib utilities doc tests`.
4. Configure again, remove the installed `c-functions.js`.

**Done when:** the grep finds only this file and the history, ctest passes.

---

## E. Move introspection out of `extract-c.js`

Functions move as they are, `extract-c.js` imports them back. One commit each, with
`tests/unittests/test-extract-c.js` passing before and after.

### E1: `callTree` to `lang/graph.js`

- [x] done

**Files:** `utilities/extract-c.js`, `lib/lang/graph.js`, `tests/unittests/test-extract-c.js`,
`doc/js/lang.md`.

**Now:** `callTree()` (`:710`) reads `COLOR` and `isatty` itself.

**Steps**

1. Test the plain text of a three function tree, with a recursion.
2. Move it, take the colouring from `opts` (no colouring by default).
3. In `extract-c.js` pass the colouring in.

**Done when:** `lib/lang/graph.js` imports no terminal module, output on a terminal is unchanged.

### E2: record placement to `lang/c.js`

- [x] done

**Files:** `utilities/extract-c.js`, `lib/lang/c.js`, `tests/unittests/test-extract-c.js`,
`doc/js/lang.md`.

**Now:** `LOC_MODES` (`:554`), `placed` (`:563`), `placedIdentifier` (`:580`) and
`endPos` (`:596`), with the symbol `SRC` (`:29`).

**Steps**

1. Test `--loc` with each mode on one function, keep the output.
2. Move them, export `SRC`, import it back for `pos()` and `showable()`.

**Done when:** the `--loc` output is identical.

**Watch out:** `SRC` must be one symbol, a second `Symbol('src')` breaks `pos()` without an error.

### E3: `fileInfo` to `lang/c.js`

- [x] done (**behaviour change**)

**Files:** `utilities/extract-c.js`, `lib/lang/c.js`, `tests/unittests/test-extract-c.js`.

**Now:** `fileInfo(read, file)` (`:732`) caches in `fileInfoCache` by file only, so a second
`read` function gets the first one's text.

**Steps**

1. Export `fileInfo` from `extract-c.js`.
2. Test: two `read` functions with different text for one name give different results.
   It fails on the old code.
3. Move it, key the cache by `read`, then by file (`WeakMap` of `Map`).

**Done when:** the new case passes.

### E4: `bodyRange` and `recordInfo` to `lang/c.js`

- [ ] done (needs E3)

**Files:** `utilities/extract-c.js`, `lib/lang/c.js`, `tests/unittests/test-extract-c.js`.

**Now:** `bodyRange` (`:773`), `recordInfo` (`:2611`), both use `OPENABLE` (`:763`).

**Steps**

1. Test `recordInfo` for a function, a struct and a macro.
2. Move the three, keep `readLines` as the default `read` passed by `extract-c.js`.

**Done when:** the cases pass and the browser opens a definition as before.

### E5: `preprocess` to `lang/c/project.js`

- [x] done

**Files:** `utilities/extract-c.js`, `lib/lang/c/project.js`,
`tests/unittests/test-lang-c-project.js`.

**Now:** `preprocess(prog, file, includes)` (`:617`) runs the compiler, prints
`extract-c.js: ... failed` and returns `null`.

**Steps**

1. Test a good file, and a missing include (throws, message names the file).
2. Move it, throw instead of printing.
3. In `extract-c.js` catch and print the old message.

**Done when:** the tool prints the same message as before, the library prints nothing.

### E6: compiler defines and include paths

- [x] done

**Files:** `utilities/extract-c.js`, `lib/lang/c/project.js`,
`tests/unittests/test-lang-c-project.js`.

**Now:** `compilerDefines` (`:2799`), `compilerIncludes` (`:2812`), `ownDefines` (`:2826`).

**Steps**

1. Test with `cc`: defines hold `__STDC__`, include paths exist. A missing compiler gives
   an empty result.
2. Move them, print nothing in the library.

**Done when:** the cases pass.

---

## F. Scanners

### F1: span removal to `lang/c.js`

- [ ] done (needs B7, D5)

**Files:** `utilities/remove-dead-functions.js`, `lib/lang/c.js`,
`tests/unittests/test-remove-dead-functions.js`, `doc/js/lang.md`.

**Now:** `lineStart` (`:84`), `lineEndInclusive` (`:88`), `removeSpans` (`:100`).

**Steps**

1. Test `removeSpans` on two spans, one on line 1 and one at the end without a newline.
2. Move the three, export `removeSpans(source, spans)`.

**Done when:** the tool imports it, the test passes.

### F2: platform guards on `findDirectives`

- [ ] done

**Files:** `utilities/nm-symbols.js`, `lib/lang/c.js`, `tests/unittests/test-extract-c.js`,
`doc/js/lang.md`.

**Now:** `findPlatformGuardedLines(source)` (`:788`) parses `#if` lines itself.

**Steps**

1. Export `findPlatformGuardedLines`. Importing `nm-symbols.js` is safe, `main` runs only
   under `isMainModule()`.
2. Test first. Today a `#else` branch of `#ifdef _WIN32` counts as guarded, and so does
   `#ifndef _WIN32`. Pin both.
3. Write `guardedLines(source, macroRegExp)` in `lang/c.js` over `findDirectives()`,
   returning a `Set` of line numbers without the directive lines.
4. Use it in `nm-symbols.js` with `PLATFORM_MACRO_RE`.

**Done when:** the pinned cases pass.

### F3: `unusedFunctions` keeps same-named statics apart

- [x] done (**behaviour change**)

**Files:** `lib/lang/c.js`, `tests/unittests/test-extract-c.js`, `BUGS`.

**Now:** `unusedFunctions(ids, entries)` (`:1562`) goes by name: an unused `static h` in `q.c` is
hidden by a used `h` in `p.c`.

**Steps**

1. Test those two files.
2. Key static functions by file and name.
3. Remove `c-unused-same-named-statics` from `BUGS`.

**Done when:** the case passes.

### F4: pin the output of `source-scanner.js`

- [ ] done

**Files:** `tests/unittests/test-source-scanner.js`, new files in `tests/fixtures/source-scanner/`.

**Now:** the test does not cover every record kind.

**Steps**

1. Fixture: `proto`, `decl` and `ref` records, a `static`, nested `#if`/`#else`, a
   function-pointer use and a quoted local include.
2. Record the whole NDJSON output and compare it.

**Done when:** the test passes on the unchanged tool.

### F5: can `lang/c/project.js` replace the scanner

- [ ] done (needs F4)

**Files:** this file.

**Now:** `source-scanner.js` has its own `tokenize` and scan (`scanTokens`, `:167`).
`Project` and `findIdentifiers` index the same code.

**Steps**

1. Run both on the F4 fixture.
2. For each record field (`type`, `file`, `range`, `conditions`, `context.in`,
   `context.static`, `context.enclosing`) write here: same, derivable or missing.
3. End with go or no-go.

**Done when:** the table and the verdict are in this file.

### F6: port `source-scanner.js`

- [ ] done (needs F5)

**Files:** `utilities/source-scanner.js`, `lib/lang/c/project.js`,
`tests/unittests/test-source-scanner.js`.

**Now:** only on a go from F5.

**Steps**

1. Add the missing fields to `project.js`, one test each.
2. Build the records from a `Project`, delete the own scan.

**Done when:** the F4 output is identical.

### F7: `FunctionTable` in `unused-functions.js`

- [ ] done (needs F3, F5)

**Files:** `utilities/unused-functions.js`, `tests/unittests/test-unused-functions.js`.

**Now:** If C2 was skipped, create the test file here.
`FunctionTable` (`:86`) reads NDJSON records and counts usages per function, statics by
file. `unusedFunctions()` only returns the unused ones.

**Steps**

1. Test first: feed NDJSON on stdin, check counts and the `JS_INIT_MODULE` exemption.
2. Decide from F5: move the counting to `lang/c.js` as a function over records, or leave
   it and write the reason here.

**Done when:** the test passes and the decision is recorded.

---

## G. `list-exports.js` and `resolve-imports.js`

Tier 26 step 5 and step 8 and Tier 27 step 2 of `TODO.md`, cut into commits.

### G1: pin the output of `list-exports.js`

- [x] done

**Files:** new `tests/unittests/test-list-exports.js`, new files in `tests/fixtures/list-exports/`.

**Now:** only `test-utility-help.js` runs it.

**Steps**

1. Fixture modules: named, default, `export * from`, `export * as ns`, re-export with
   `as`, a destructuring declaration.
2. Run the tool on them, record the output for each option (`--help`).

**Done when:** the test passes on the unchanged tool.

### G2: `list-exports.js` on `module-lexer.js`

- [x] done (needs G1)

**Files:** `utilities/list-exports.js`, `tests/unittests/test-list-exports.js`.

**Now:** it lexes and balances brackets itself (`ImportTypes` `:66` to `ModuleExports`
`:479`).

**Steps**

1. Replace the token walk of `ListExports()` (`:263`) with `parse()` from
   `lib/module-lexer.js`. It stays a tool that loads modules.
2. Delete the helpers without a use.

**Done when:** G1 passes, or each difference is a fixed bug named in the commit.

### G3: find the dead options of `resolve-imports.js`

- [ ] done

**Files:** this file.

**Now:** `-s`, `-c`, `-f`, `-e` seem to be read by nothing, `-i` has had no effect since the
port to `module-lexer`, `-l` is listed twice in `--help`.

**Steps**

1. Follow each from `getOpt` to its use.
2. Compare the output with and without each on a two file bundle.
3. Write the result here, one line per option.

**Done when:** every option has a verdict.

### G4: remove the dead options, describe the rest

- [ ] done (needs G3, **behaviour change**)

**Files:** `utilities/resolve-imports.js`, `tests/unittests/test-resolve-imports.js`.

**Now:** `--help` prints names only.

**Steps**

1. Remove what G3 found dead.
2. One description per option.
3. Update the `resolve-imports` entry of `tool-registry/tools.yaml`
   (`~/Sources/rsenn/skills`), leave its commit to the user.

**Done when:** `--help` describes each option once, the test passes.

### G5: delete the dead helpers of `resolve-imports.js`

- [ ] done (needs B10)

**Files:** `utilities/resolve-imports.js`.

**Now:** `UntilEOL`, `Until`, `WholeLine`, `Unquote`, `LiteralSequence`, `LeadingWS`, `TokIs`,
`IsOneOf`, `ModuleExports` and the `Lexer`/`Token` import are left over.

**Steps**

1. `grep -nw` each name, delete the ones only used by each other.

**Done when:** the test passes, each deleted name greps to nothing.

**Watch out:** `ECMAScriptLexer` is still used by `NamedImports`.

### G6: pin bundler output

- [ ] done

**Files:** `tests/unittests/test-resolve-imports.js`, new files in `tests/fixtures/resolve-imports/`.

**Now:** the bundle cases check parts of the output.

**Steps**

1. Fixtures: nested imports, a non-ASCII and a non-BMP string before an import, `export
   default`, a banner comment, `-U`, `-G`.
2. Compare whole outputs.

**Done when:** the cases pass on the unchanged tool.

### G7: bundle with `magic-string`

- [ ] done (needs G4, G5, G6)

**Files:** `utilities/resolve-imports.js`, `tests/unittests/test-resolve-imports.js`.

**Now:** `FileMap` cuts and joins byte ranges.

**Steps**

1. Read the file as text, edit it with `lib/magic-string.js`. Offsets become string
   indices, what `parse()` returns.
2. Join the parts with its `Bundle`.

**Done when:** G6 passes unchanged.

### G8: delete `FileMap` and the writers

- [ ] done (needs G7, and B2 if a writer remains)

**Files:** `utilities/resolve-imports.js`.

**Now:** after G7 nothing uses `FileMap`, `NumericRange`, `Range`, `InRange`, `FdWriter`,
`FileWriter`, `FileReplacer`, `StringWriter`, `ArrayWriter`, `DummyWriter`.

**Steps**

1. `grep -nw` each name. Delete those without a use outside the group.
2. A writer that in-place rewriting still needs becomes `writeAtomic()` (B2).

**Done when:** G6 passes.

### G9: `-S` rewrite to a library

- [ ] done (needs G7)

**Files:** `utilities/resolve-imports.js`, new `lib/lang/js/imports.js`, new
`tests/unittests/test-lang-js-imports.js`, `doc/js/lang.md`.

**Now:** `StarImports(file, modules)` (`:1053`) reads the file and prints warnings, with
`NamespaceName` (`:1035`) and `RESERVED`.

**Steps**

1. Test: text in, `{ source, warnings }` out, for a blocked and a rewritten import.
2. Move them as `starImports(text, filename, modules)`.
3. The tool reads the file and prints the warnings.

**Done when:** the `-S` cases pass unchanged.

### G10: `-N` rewrite to a library

- [ ] done (needs G9)

**Files:** `utilities/resolve-imports.js`, `lib/lang/js/imports.js`,
`tests/unittests/test-lang-js-imports.js`, `doc/js/lang.md`.

**Now:** `NamedImports(file, modules)` (`:936`) reads the file, prints warnings and finds a
module's exports with `ExportNames()`, which may `import()` it.

**Steps**

1. Test with a stub `exportsOf`.
2. Move it as `namedImports(text, filename, { modules, exportsOf })`, returning
   `{ source, warnings }`. `ExportNames` stays in the tool.

**Done when:** the `-N` cases pass unchanged.

### G11: `ByteOffsets`

- [ ] done (needs G10)

**Files:** `utilities/resolve-imports.js`, maybe `lib/lexer/offsets.js`.

**Now:** `ByteOffsets(text, length)` (`:164`) maps string indices to UTF-8 offsets.

**Steps**

1. After G10 `grep -nw ByteOffsets`.
2. No use left: delete. A use left: move it next to `byteMap()` in `lexer/offsets.js`,
   with a test on a non-BMP string.

**Done when:** the tool has no offset code of its own.

---

## Decisions needed, no task yet

- `GetStructTypedefs`/`GetTypedefMap` of `plot-cv/ast-shell.js`, and struct layout,
  type resolution, `PrintAst`, the AST cache and the C++ classes of
  `plot-cv/clang-ast.js`: what moves to `lib/lang/`. Another repo, `TODO.md`
  lists it under `lib/lang`.
- Migrations outside `utilities/`, no tasks here: the C module consolidation of
  `TODO.md` Tier 10, the `json` `read()`/`write()` deprecation.

Features, not refactoring, stay in `TODO.md` only: Tier 26 steps 3, 4, 6 and the
import-map options of step 7, Tier 27 `--sourcemap`.

---

## Not to be merged

- `quote` in `git-watch.js` quotes for the shell, `util.quote` does not.
- `BufferFile` in `list-exports.js` and `resolve-imports.js` share a name but
  cache differently.
- `tokenize` in `source-scanner.js` and `c-functions.js`, see B1.
