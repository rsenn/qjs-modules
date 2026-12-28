# Utilities refactoring

Removes code that `utilities/` and `examples/` duplicate, either from `lib/` or
from each other. Line numbers are those of 2026-12-28.

## Rules for every task

1. Change only the files the task names, plus its test and `ChangeLog`.
2. Write or extend the test first and run it against the old code.
3. Then, in this order: the test, the whole `ctest`,
   `cmake --install build/$(cc -dumpmachine)`, one commit, push.
4. Run `qjsm` and `ctest` under the limits in `CLAUDE.md`.
5. A task marked **behaviour change** states what differs. The test pins the
   new behaviour.

## A. Replace with `lib/` code, same behaviour

- [ ] **A1: `isFile` in `move-modules.js`**
  - Delete `isFile` (`utilities/move-modules.js:50`), import `isFile` from `path`.
  - Test: new `tests/unittests/test-move-modules.js`, move one file in a temp
    dir and check that the importer is rewritten.
  - Done when: the test passes and the script defines no `isFile`.

- [ ] **A2: `base64` in `extract-c.js`**
  - Make `base64()` (`utilities/extract-c.js:2234`) return
    `btoa(unescape(encodeURIComponent(s)))`, `btoa` from `util`.
  - Delete `B64` (`:2231`). Keep the `base64` export.
  - Test: the `base64()` case in `test-extract-c.js`, plus one non-ASCII input.
  - Done when: the old and new output are equal for every test input.

- [ ] **A3: `visibleLength` and `plainLen` in `extract-c.js`**
  - Delete both (`:122`, `:925`). Use `stripAnsi(...).length` from
    `terminal/core`.
  - `visibleLength` receives `String` objects, so call `stripAnsi(String(s))`.
  - Test: `test-extract-c.js`, the existing `formatRows` and browser cases.
  - Done when: neither name is left in the file.

## B. Share code between copies

- [ ] **B1: `skipParens` and `skipQualifiers`**
  - Export both from `lib/c-functions.js` (`:10`, `:27`), import them in
    `utilities/source-scanner.js` and delete its copies (`:87`, `:103`).
  - Before deleting, diff the two pairs and keep any behaviour only one has.
  - `tokenize` stays separate: `source-scanner.js` keeps preprocessor tokens,
    `c-functions.js` drops them.
  - Test: `test-source-scanner.js` and `test-lang-c-functions.js`.
  - Done when: each function has one definition.

- [ ] **B2: helper for atomic file replacement**
  - New `utilities/lib/write-atomic.js` exporting `writeAtomic(file, data)`,
    taken from `utilities/jsonpp.js:45`: unique temp file next to `file`, same
    mode, removed on any failure.
  - `data` is a string or an `ArrayBuffer`.
  - Add the file to the `install(FILES ... DESTINATION bin/lib)` line in
    `CMakeLists.txt`.
  - Test: new `tests/unittests/test-write-atomic.js`: content, mode kept, no
    temp file left after success and after a failure.
  - Done when: the test passes and nothing else has changed.

- [ ] **B3: `jsonpp.js` uses the helper** (needs B2)
  - Delete `writeAtomic` from `utilities/jsonpp.js`, import it.
  - Test: run `jsonpp.js -w` on a temp file and compare content and mode.

- [ ] **B4: `move-modules.js` uses the helper** (needs A1, B2)
  - Delete `replaceFile` (`utilities/move-modules.js:153`), call `writeAtomic`.
  - Test: `test-move-modules.js`, plus a check that the mode is kept.

- [ ] **B5: `resolve-imports.js` uses the helper** (needs B2)
  - `FileReplacer` (`utilities/resolve-imports.js:263`) is a streaming writer.
    Keep its `puts` and `close` interface, collect the text and pass it to
    `writeAtomic` on `close`.
  - Keep the `<file> written (<n> bytes)` message.
  - Test: `test-resolve-imports.js` (`-N`, `-S`, `-m` in place).

- [ ] **B6: offset to line and column**
  - New `utilities/lib/line-table.js`, from `lineTable`
    (`utilities/extract-comments.js:34`): returns
    `offset => ({ line, column, lineStart })`.
  - Add it to the `bin/lib` install line.
  - Test: new `tests/unittests/test-line-table.js`: empty text, first and last
    column, offset just after a newline, offset at end of text.

- [ ] **B7: use `line-table.js`** (needs B6)
  - `extract-comments.js`: delete `lineTable`, import it.
  - `parse-ast.js`: delete `locator` (`:60`), keep `offset` in the objects it
    returned.
  - `remove-dead-functions.js`: replace `lineNumber` (`:94`).
  - `parse-ast.js:213` builds a table per error, keep one per source.
  - Test: `test-extract-comments.js`, `test-remove-dead-functions.js`, and a
    new case that checks the line and column of a `parse-ast.js` syntax error.

- [ ] **B8: `hex` in the terminal widgets**
  - Export `hex` from `lib/terminal/widgets.js:455`, import it in
    `examples/color-pickers.js` and delete the copy (`:22`).
  - Update the doc of `terminal/widgets`.
  - Test: one case in `test-terminal-pickers.js`.

- [ ] **B9: one `clamp` for the terminal code**
  - `clamp(v, lo, hi)` is defined in `lib/terminal/form.js:20`,
    `lib/terminal/widgets.js:456` and `utilities/extract-c.js:1357`.
  - Export it from one `lib/terminal/` module and import it in the other two.
  - Do not use `util.clamp`, it takes `(min, max, value)`.
  - Test: `test-terminal-form.js`, `test-terminal-pickers.js`,
    `test-extract-c.js`.

- [ ] **B10: one whitespace test in `resolve-imports.js`**
  - Merge `IsWhitespace` (`:146`) and `IsWhiteSpace` (`:230`) into one that
    takes a string or an `ArrayBuffer`.
  - Test: `test-resolve-imports.js`.

## C. Replace with `lib/` code, behaviour changes

- [ ] **C1: `clipAnsi` in `extract-c.js`** (behaviour change)
  - Replace it with `truncate(s, w, '')` from `terminal/core`.
  - Differs: counts terminal cells, so a wide character counts 2.
  - Check first that open colors are still reset at the cut.
  - Move the `clipAnsi()` test cases to `truncate`, add a wide character case.

- [ ] **C2: `pad` in `unused-functions.js`** (behaviour change)
  - Delete it (`:57`), import `pad` from `terminal/core`.
  - Differs: counts terminal cells. Check widths 0 and 1.
  - Test: new `tests/unittests/test-unused-functions.js` for the listing with a
    long name, or a manual run in a terminal if the script needs one.

- [ ] **C3: `findExe` in `extract-c.js`** (behaviour change)
  - Replace it with `which(name) !== null` from `bun/util`.
  - Differs: the file has to be executable.
  - Check that importing `bun/util` does not slow the start noticeably.
  - Test: a `PATH` with a non-executable `subl` picks no editor.

- [ ] **C4: `escapeHtml` in `highlight.js`** (behaviour change)
  - Replace it (`:117`) with `escapeHTML` from `bun/util`.
  - Differs: `"` and `'` are escaped as well.
  - Test: new `tests/unittests/test-highlight.js` for the HTML output of a
    source with `<`, `&` and both quotes.

## Order

A1 to A3 are independent. B2 comes before B3 to B5, B6 before B7. Do C last,
each one only if its change in behaviour is wanted.

## Not to be merged

- `quote` in `git-watch.js` quotes for the shell, `util.quote` does not.
- `BufferFile` in `list-exports.js` and `resolve-imports.js` share a name but
  cache differently.
- `tokenize` in `source-scanner.js` and `c-functions.js`, see B1.
