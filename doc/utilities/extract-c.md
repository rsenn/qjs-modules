# extract-c.js

Pulls functions, types, `#define`s and identifiers out of C/C++ sources
without compiling them: a lexer-based scanner, not a compiler. Output is
source text, a list, or JSON that `jq` can query. A REPL (`-r`) opens on the
gathered data, with a colored source dumper and a mouse-driven call-graph
browser.

```sh
extract-c.js -F function -l src/                   # every function, as file:line:col
extract-c.js -t include/ | jq '.[] | select(.size > 64)'
extract-c.js -i -c -d -o ids.json src/             # reference counts + unreached names
extract-c.js -r -i -d -E -I include src/           # explore it all in the REPL
```

Run it with `qjsm` (it imports `std`/`os`, so it is QuickJS-only). A `DIR`
argument stands for every C and C++ file below it (`*.c`, `*.cc`, `*.cpp`, `*.cxx`, `*.h`, `*.hh`, `*.hpp`,
`*.hxx`); `-` reads standard input.

## The function list and the parse cache

On a terminal the list of functions (`--tui FILES`, or a `DIR` or `FILE` with no mode option) is drawn at once. A child
process parses the files one by one, those named on the command line first and then the smallest ones of a `DIR`, the head line says how far it is (`parsing 12/345 src/a.c 40%`) and the list grows
after every file.

The parses are kept in `$XDG_CACHE_HOME/extract-c` (`~/.cache/extract-c`), two JSON files per source file. An entry is
used while the file has the size and time it was parsed with, and the parser (`lang/c.js`) is unchanged. Deleting the
directory is safe.

With `--tui`, opening a function loads the identifiers of the files parsed by then into the browser.

## What it looks at

| Mode (flag) | Records | Found by |
| --- | --- | --- |
| default | function definitions, as source text | `findFunctions()`: a `)` followed by `{`, body ends at the next `}` in column 1 |
| `-t` | struct/union/class/enum/typedef/using, with field offsets and sizes (LP64) | `findTypes()` |
| `-F define,macro` | `#define CONST 1` (kind `define`) and `#define F(x) ...` (kind `macro`) | `findDefines()` |
| `-i` | every identifier: declaration, prototypes, references | `findIdentifiers()` |

`#define`s and conditionals are always read from the unpreprocessed text.
With `-E`/`-e` everything else is read from the preprocessed text.

## Options

| Option | Meaning |
| --- | --- |
| `-p REGEXP` | only names matching |
| `-l` | list lines instead of source / JSON (`-i -l`: `file:line:col: kind name<TAB>prototypes<TAB>references`) |
| `-t` / `-i` | types / identifiers, as JSON |
| `-f` | with `-i`, also struct/union fields (`<parent>.<field>`) |
| `-F KIND[,KIND]` | only these kinds: `function define macro typedef struct union class enum`; alone it emits all matching records as JSON (functions carry `.text`), with `-t`/`-i` it narrows them |
| `-c` | with `-i`, `references` is the count, not the list |
| `-C EXPR` | with `-i`, only counts matching `N`, `<N`, `<=N`, `>N`, `>=N`, `!=N` or the range `MIN,MAX` |
| `-d`, `-m NAME[,NAME]` | dependency walk from the entry points (default `main`); names no walk reaches go to stdout |
| `-E`, `-e PROG`, `-I DIR` | preprocess with `cpp`/`gcc -E`, or `PROG`; `-I` is passed on (only with `-E`/`-e`) |
| `-L MODE[,MODE]` | position shape in JSON: `line offset loc range file start end` |
| `-u`, `-m NAME[,NAME]`, `-p RE` | list functions defined in a `.c` file that nothing references, see below |
| `-y HEADER` | list the function prototypes of `HEADER` that no `.c` file defines, see below |
| `-s DIR` | write each function to `DIR/<name>.c` |
| `-S DIR` | split `N.c` + `N.h` into `DIR/N.h` and `DIR/N/<function>.c` (diet layout), see below |
| `-J DIR`, `-M DIR`, `--guard G` | the reverse of `-S`, see below |
| `--name N`, `-A` | with `-S`: library name (default the .c base name), carry out the follow-ups |
| `-o FILE` | write to `FILE`; for JSON, `jq` examples are printed to stderr |
| `-r` | open the REPL before writing the output |

A progress counter `n/total` is redrawn on stderr when it is a terminal.

### References and dependencies

Two views of the same edges. A **reference** to `parse` made inside `main` is a **dependency** of
`main` on `parse`.

| | Means | JSON (`-i`) | REPL |
| --- | --- | --- | --- |
| `references` | who uses this name | list of positions (with `in`), or the count with `-c` | `ids.get(name).references` |
| `dependencies` | what this name's body uses | list of `{ name, file/line/column… }`, or the count with `-c` | `dependencies(name)` |

Whatever has a body owns the references in it: a function's body and signature, a struct/union/enum
(member types, array-size macros, enumerator values), a typedef, a variable's initializer
(`{ cb }` makes `tbl` depend on `cb`), a macro's body. Locals and parameters are not entered, and
member accesses (`pp.i.v`) are not recorded, so dependencies are on types, functions, variables and
macros, not on fields. References from prototypes stay unowned (roots for `-d`).

```sh
extract-c.js -i -c -F function src/ | jq '.[] | select(.dependencies == 0)'   # leaf functions
```

### Dependency walk (`-d`)

Edges run from the function or macro enclosing a reference to the name
referenced. The walk starts at the entry points (each gains one synthetic
reference, so `main` counts as used) and at *file-scope roots*: references
outside any function (initializers, tables) keep their targets alive. It can
miss dead code but does not report live code as dead. Matching is by bare
name, so same-named statics in different files are one node.

```sh
extract-c.js -i -c -F function -C 0 src/ | jq -r '.[].name'   # zero references
extract-c.js -d -l -F function src/                           # unreached from main
```

### Unused functions (`-u`)

Lists every function defined in a `.c` file of the given files/DIRs that no
`.c` or `.h` file of them references. A call to itself does not count. The
entry points of `-m` (default `main`) are never listed; `-p` filters by name.
Output is `file:line:column: name`, with `(static)` for static functions;
exit status 2 if anything is listed.

```sh
extract-c.js -u lib src                      # nothing in lib/ or src/ calls these
extract-c.js -u -m main,plugin_init -p '^buffer_' lib src
```

Unlike `-i -c -C 0` this lists functions only, and unlike `-d` it does not
follow references transitively: a function used only by another unused
function is not listed. Limits: callers outside the given paths (tests,
other projects) and calls produced by macros (without `-E`) are not seen.

### Header/implementation sync (`-y`)

`-y HEADER` takes a header and the source files/DIRs that should implement
it, and lists the function prototypes of `HEADER` that no `.c` file defines,
the candidates for removal from the header.

```sh
extract-c.js -y lib/buffer.h lib       # lib/buffer.h:190:9: buffer_dummyread
```

A name counts as implemented when a `.c` file defines it, when the header
itself defines it (`static inline`), or when a `#define` of that name exists.
Forward declarations (`struct s;`) and `extern` data are not function
prototypes and are never listed. Output is `file:line:column: name`; exit
status 2 if anything is listed. Both modes are queries of `lang/c.js` (`unimplemented()`, `unusedFunctions()`),
see `doc/js/lang.md`.

### Preprocessing (`-E`, `-e`, `-I`)

Included headers' content is dropped and lines stay on the line they came
from (via the `# N "file"` markers), so line numbers match the original.
Offsets, ranges and function text refer to the expanded source; macros are
expanded and `#define`s are gone, so with `-d` a macro used only through
expansion shows as unreferenced. Types declared in headers are not scanned,
so a struct holding a header typedef can have an unknown size.

A project header that shadows a system one (`-I src` with `src/features.h`)
breaks glibc; use `-e 'cpp -iquote src'` instead.

## The REPL (`-r`)

Opens after the files are read, before output is written (also when Ctrl-C
is pressed once while scanning; twice aborts). Needs a terminal on stdin.
Leave with Ctrl-D or `\q`; the output is then written from whatever the
globals hold.

| Global | Holds |
| --- | --- |
| `files` | the input files |
| `ids` | `Map` name -> `{ name, declaration, prototype[], references[] }`; every position has `file line column offset end endLine endColumn` and, inside a function, `in` |
| `records` | the JSON that gets written; reassign to change the output |
| `chunks` | the text output; reassign to change it |
| `dead` | with `-d`, identifiers no walk reaches |
| `findFunctions findTypes findDefines findIdentifiers` | the scanners |

| Directive | Does |
| --- | --- |
| `\help` | what is on `globalThis`, with live counts |
| `\banner` | the startup banner again |
| `\filter [file RE] [kind K,..] [name RE]` | limit `show()`; `\filter clear [key...]` resets, `\filter` shows it |
| `\browse [function]` | the call-graph browser |
| `\mouse [on\|off]` | clicks on `show()` output (on by default; `off` gives the terminal its selection and wheel back) |
| `\editor CMD {loc}` | editor template for right clicks: `{loc}` is `file:line:col`, also `{file} {line} {column}`; default `subl {loc}` or `sublime_text {loc}` if on PATH, else `$EXTRACT_C_EDITOR` |
| `\clip CMD` | clipboard command for left clicks (default `DISPLAY=:0 xclip -in`, also run for the `clipboard` selection; `$EXTRACT_C_CLIP`); without a working command the OSC 52 escape is used |

### `show(value)` / `format(value, opts)`

Records print with `show()` automatically; everything else uses `inspect()`.
It lays out identifiers (declaration, prototypes, references with
`in <function>`), types (size, align, field table), defines, macros and
functions, with the source found by file and line/column, C syntax
highlighting and the identifier token emphasised. xterm-256color. Options:
`color width lines refs items read`. Records not passing `\filter` are left
out (file: declaration's file, kind, name; references are not filtered).

### Clicking show() output

The output of the latest `show()` (until the next command runs) is clickable.

| Click | Does |
| --- | --- |
| left | works out what is under the cursor: the source `file:line:col` (on source text, the character clicked) and the JSON pointer of the part shown, e.g. `.references[3]`, `.declaration.file`, `.fields[1].type`; shows both and the code in a status row at the bottom of the screen; inserts `globalThis.records[2].references[3]` into the prompt (a second click replaces it); copies the absolute `file:line:col` to the clipboard |
| right | opens that location in the editor (`subl /abs/file.c:88:14` makes Sublime Text jump there) |

### The info pane

A left click on an identifier in source text (or on a record's name) also opens a small box at the
lower left of the screen, drawn with `lib/terminal.js` (`Screen.box()`, `setScrollRegion()`):

```
┌─────────── mid ───────────┐
│ function · static          │   kind, prototypes
│ /src/x.c:6:12 · lines 6–8  │   declaration, body range
│ referenced 1×  ·  1 dependency
│ click: show(ids.get("mid"))│
└────────────────────────────┘
```

The content above scrolls up and the rows leave the scroll region, so the pane never covers
output, and it is redrawn after every prompt update. Clicking the pane runs `show()` on that record
as if typed (what was already on the prompt line is kept). A name that is not declared in the
scanned files (a local, a field, `printf`) gets a pane saying so, and clicking it does nothing. The
pane closes when the next command runs, in the scrollback view it is drawn over the frame.

### Scrolling back through earlier output

Mouse reporting takes the wheel away from the terminal's own scrollback, so the REPL has its own.
The wheel (up) or PgUp at the prompt opens every earlier `show()` output (the last 100) on the
alternate screen, newest at the bottom; the old output is clickable too.

| Input | Does |
| --- | --- |
| wheel, PgUp / PgDn, ↑ ↓, Home / End | scroll |
| left / right click | as on the prompt: pointer + location in the status bar, code into the prompt, clipboard / editor |
| wheel down or PgDn at the end, `q`, Enter, Esc | back to the prompt |

PgUp keeps its usual history-search meaning while `\mouse` is off or nothing was shown yet.

The code starts from `records[i]`, `dead[i]`, `ids.get("name")` when the shown value is one
of those, else from `globalThis.shown`, which holds the value of the last `show()`.

How it works: mouse reporting (SGR 1006) is switched on, the bottom row is kept out of the
scroll region for the status bar, and every click first asks the terminal for the cursor row
(`ESC [ 6 n`); the prompt's start row follows from that, the output sits right above it, and
rows wrapped by the terminal are counted. Mouse and cursor reports are taken out of the input
before the line editor sees them. Reporting mouse events means the terminal's own selection
needs Shift and the wheel no longer scrolls the scrollback; `\mouse off` undoes that.

Limits: at the prompt only the latest `show()` output can be clicked (older ones in the scrollback view); a resize or a cleared screen
invalidates it; the terminal must answer the cursor query.

### Call graph

```js
dependencies('Outer')     // [{ name, file, line, column, ... }]: everything the body uses
callees('mid')            // the dependencies of mid that are defined functions
callers('leaf')           // [{ caller, file, line, column }]
reachable('main')         // Set of names; reachable('leaf', true) follows callers
callTree('main', { depth: 3, up: false })   // indented text, ↻ marks recursion
browse('main')            // full-screen browser
```

`callees` only counts references to functions *defined* in the scanned
files; `printf` and friends do not appear.

## The call-graph browser

`\browse [function]` / `browse(name)` shows one function body with its call
sites highlighted; clicking a call descends into the callee.

```
main › mid › leaf                              breadcrumb (clickable)
■ function leaf  src/x.c:1–3  0 calls          title
 1 │ static int leaf(int v) {                   body: line numbers,
 2 │   return v + 1;                            C highlighting, call
 3 │ }                                          sites underlined
called by: mid                                 callers
click/Enter open · … · q quit               keys / status
```

| Input | Action |
| --- | --- |
| left click on a call | descend into the callee |
| left click on a breadcrumb | jump back to that level |
| right click, Backspace, Esc, `h`, `u` | back one level (at the top: quit) |
| Tab, →, `n` / Shift-Tab, ←, `p` | next / previous call |
| Enter, Space, `l` | descend into the selected call |
| wheel, ↑ ↓ PgUp PgDn Home End | scroll |
| `q`, Ctrl-C, Ctrl-D | quit |

Every dependency in the body is highlighted: bright and underlined where it can be opened
(a function, macro or variable defined in the scanned files), dim underlined
otherwise (`printf`, variables). Tab / ← → skip the dim ones; clicking one says why nothing
opens. A struct, typedef, enum or macro opens just like a function, showing its own body.

The types a function or macro names (its parameters, locals, casts) are not dependencies: they are not highlighted or
counted. `g NAME` opens one, and in a type's own view the types it is built from are highlighted.

### Design

Three layers, so everything but the loop is testable without a terminal:

1. **Graph** (`callees`, `callers`, `reachable`, `callTree`): built from
   `ids`; every reference with an `in` field is an edge `in -> name`.
2. **Browser state** (`makeBrowser`, `renderBrowser`, `browserEvent`,
   `parseInput`): a stack of frames `{ name, file, from, to, lines, sites,
   top, sel }`. A function's extent comes from `findFunctions()` on the raw
   file (fallback: the declaration line plus 30 lines). `renderBrowser()`
   returns the screen rows plus the clickable regions (breadcrumb ranges and
   call-site rectangles, 1-based screen coordinates); `browserEvent()` maps
   an event onto the state using the last layout; `parseInput()` splits
   terminal bytes into key and SGR-mouse (`ESC [ < b ; x ; y M/m`) events.
3. **Loop** (`browse`): alternate screen, hidden cursor, mouse reporting
   (`?1049 ?25 ?1000 ?1006`); blocking `os.read` on stdin, redraw after each
   event, everything restored in a `finally`. The REPL is paused meanwhile,
   so no event loop is needed.

### Limits

- Function extent is heuristic (`}` in column 1); one-line functions and
  unusual brace styles can end up with the wrong range.
- Redraws happen on input only, so a terminal resize shows after the next key.
- Source files are cached per path for the session; edits are not picked up.
- Long lines are cut at the screen width; there is no horizontal scroll.
- With `-E`, call sites come from the preprocessed text but are shown from
  the raw file, so calls produced by macro expansion have no highlighted
  token.

### Exploring a project (`--shell`)

`extract-c.js DIR|FILE [NAME]` on a terminal, with no mode option, opens the browser on `main` (or NAME) over a
`lang/c/project.js` Project: the start file and its `#include "..."` files are parsed first, any other name is looked up
by a text scan and only the files that look like they define it are parsed. The footer counts the parsed files.

| Key | Action |
|---|---|
| Enter, click | open the selected dependency |
| Tab, Shift-Tab | next, previous dependency |
| `g`, `/` | go to a name, Tab/Shift-Tab pick a completion, Enter opens |
| `c` | list the callers, Enter opens one |
| `o` | toggle the outline pane (right): the declarations of the current file, with line numbers |
| `w` | focus the outline: arrows, PgUp/PgDn, Home/End move, Enter opens, Esc returns |
| Backspace, Esc, right-click | back one level (nothing at the first frame) |
| `q` | quit |

`-D NAME[=VALUE]` and `-U NAME` (repeatable) tell the shell which macros are defined: the lines of every `#if`
branch they switch off are drawn dim, a declaration in one gets `inactive` in the header, and the outline dims it. The
file's own `#define` and `#undef` lines are followed in order. A name that some project file defines but `-D` does not
mention is unknown, not 0, so its branches stay active. With no `-D` or `-U` nothing is dimmed. A header the file includes with `#include` in an active branch is followed (to depth 8) and its
`#define`s count for the conditions after the include, so a `config.h` that sets `HAVE_X` decides the branch
without a `-D`. The index is not filtered, both branches still count as used.

`f` opens the name search in the same space, with its box focused: type two or more letters and the project's names that contain them are listed, prefix matches first, each with the file that probably defines it (a glyph shows the kind once the name is parsed, `·` before). Only names shaped like a definition in some file are listed, found by a text pass, so nothing is parsed until a match is opened. Up/Down or Tab move, Enter (or a click) opens the match, Esc clears the box and then leaves it (`w` or `f` bring it back, `f` closes the pane). The first search reads the project's text (0.4 s for shish), later ones take about 10 ms.

`s` opens the struct layout of the type in the current frame (a struct, a union or a typedef of one): the title gives kind, name and size, then one row per member with offset, size, name and type, and a `· padding` row wherever the compiler leaves a gap or at the end. Bit fields show `offset.bit` and `:bits`. Sizes follow x86_64 Linux (LP64), types from the project's quoted `#include`s are read first, and a member whose type is not known (a macro as array size, a system type) shows `?`. With the pane focused (`w`) Enter on a member opens its type's frame. For anything that is not a struct or union the title says so.

`t` opens the file tree in the same right-hand space: the project's source files as directories (folded, the path of the current file open) and files, a `●` marking the ones already parsed, and `files N of M parsed` in the title. With the pane focused (`w`) arrows move, Right or Enter unfolds a directory, Left folds it or steps to the parent, Enter on a file parses it and opens its first function (else its first declaration). Clicking a row does the same, the wheel scrolls. Listing the tree reads no file.

`d` opens the defines pane in the same right-hand space (it replaces the outline): every macro the project's `#if`,
`#ifdef`, `#ifndef` and `#elif` lines test, most used first, with its use count and its state here: `=VALUE` defined,
`-` undefined, nothing while no `-D`/`-U` was given. By default only the macros the code never defines are listed, the
switches that have to come from the build (`HAVE_CONFIG_H`, `ENABLE_TRACE`); `f` shows all of them. With the pane
focused (`w`): arrows move, Space defines a macro as 1 or undefines it, Enter or `e` edits its value (Enter commits,
Esc cancels), `f` filters, `/` searches (a live, case-insensitive substring filter of the names, Enter keeps it, Esc clears it, a second Esc
returns), clicking a row toggles it. Every change re-dims the code at once. `--compiler CC` starts from the macros the compiler predefines (`echo | CC -dM -E -`, what `dump-compiler-defines.sh CC`
prints), so `__linux__`, `__GNUC__`, `__SIZEOF_POINTER__` and the rest are known: `--compiler gcc`, `--compiler clang`,
`--compiler "tcc"` (tcc has no `__GNUC__`, so its branches go dim). `p` in the defines pane adds them to a running
session (a compiler prompt, your own macros win), and `-D`, a loaded file and your edits always sit on top. With a compiler the shell also follows system headers: the directories the compiler searches (`echo | CC -E -v -x c -`)
are used for `#include <...>`, for quoted names the project does not have, and for `#include_next`, so `limits.h`,
`stdio.h` and the compiler's own headers define `INT_MAX`, `BUFSIZ`, `__USE_MISC` and the rest for the conditions after
the include. Only their directives are read (36 to 48 headers for a file including `<stdio.h>`, about 0.25 s the first
time, a few ms after); nothing of them enters the index. Without `--compiler` or `p` there are no system directories and
system includes are not followed. The compiler
layer is left out of saved files and of the `-D` line printed at the end.

`--compile-commands FILE` reads a compile_commands.json (else `compile_commands.json` in the project root or a `build*` directory, found by itself): its `-I` and `-iquote` directories join the `#include` lookup, `-isystem` and `-idirafter` directories the system directories, and its `-D`/`-U` flags are the starting defines. With a source file as argument the defines are that file's own entry, with a directory those every entry agrees on. They sit above the compiler's macros and below a defines file and `-D`/`-U`. The footer says how many compile commands were read.

`s` saves the macros to a file and `l` loads one (a filename prompt, Enter commits, Esc cancels; loading replaces the
current set). A define-set file has one `NAME` or `NAME=VALUE` per line, `#` comments, and also reads compiler-style
`-D NAME=VALUE` and `-U NAME` lines, and the `#define` lines of `cc -dM -E` output as they are. `--defines FILE` loads one at startup, else `.extract-c.defines` in the project
root is loaded if it exists (the default of `s` and `l` too); `-D` and `-U` apply on top, in order. When the shell
ends it prints the resulting `-D NAME[=VALUE]` arguments if they differ from the start.

The outline needs 70 columns. Clicking a row opens it, the wheel scrolls it.

Preprocessor lines are indexed too: every `#define` of a name in every `#if` branch is kept (the header shows
`N definitions`), a declaration shows the condition it sits under (`if defined(WIN32)`), and both branches count when
a function is marked used. `lang/c.js` offers `findDirectives()` and `macros()` for the same data.

## Tests

`tests/unittests/test-extract-c.js` covers the scanners, `format()`/`show()`
and its filter, the call-graph functions, `parseInput()` and the browser's
click/key handling, and `unimplemented()`/`unusedFunctions()` of `lang/c.js`
(`qjsm tests/unittests/test-extract-c.js`).

## Splitting a .c/.h pair into a library (`-S`)

```sh
extract-c.js -S lib uri.c uri.h        # writes lib/uri.h, lib/uri/uri_*.c, prints the follow-ups
extract-c.js -S lib -A uri.c uri.h     # also applies them (clean git tree)
```

One file per externally visible function, each opening with `#include "../N.h"` plus only the lib
headers it uses (identifier `x` or `x_*` selects `x.h`). A static helper, file-scope constant or
macro used by one function moves into its file. Reported with exit status 2, not guessed: helpers
used by several functions (own file plus `N_internal.h`), shared data, functions not prefixed `N_`,
globals, banner and trailing comments. Libc calls per file are listed; replacing them is by hand.
Follow-ups: `MODSUBDIRS` in `lib/CMakeLists.txt`, `set(<prog>_SOURCES)` and `program(...)` in the
root `CMakeLists.txt`, includes of the old header in other sources, `git rm`/`git add`.

### The reverse: `-J` and `-M`

```sh
extract-c.js -J lib --name uri -o out/           # out/uri.h + out/uri.c
extract-c.js -M lib --name uri -o uri-all.c      # one file, stdout without -o
extract-c.js -M lib --name uri --guard URI_ALL_H # change the header's include guard
```

`-J` joins `lib/N.h` and `lib/N/*.c` into `N.h` and `N.c`: placeholder `/* */` comments go,
`"../x.h"` becomes `"lib/x.h"`, includes are de-duped to the top, functions follow the order of the
header. `-M` writes the header, then `#ifdef N_IMPL`, the de-duped includes of all `.c` files, all
functions, `#endif /* defined N_IMPL */`. Both warn (exit 2) on a function defined twice and on a
file including `N_internal.h`.
