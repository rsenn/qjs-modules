# lang

Source: `lib/lang/c.js`, `lib/lang/c/clang.js`, `lib/lang/c/split.js`, `lib/lang/js.js`, `lib/lang/js/estree.js`, `lib/lang/graph.js`

Source-code introspection and modification, one module per language and
one file per backend. C, C++ and JS exist today.
`utilities/extract-c.js` is the command line and REPL on top of it.

Rationale: scanning is useful without a terminal, so it lives in `lib/` and
the tool keeps only output and UI. Nothing here is a standard API, it is an
internal helper library.

| Module | What | Needs |
|---|---|---|
| `lang/c.js` | lexer-based scanners, identifier index, call graph, queries | `lexer/c.js`, `lexer/cpp.js`, `fs` |
| `lang/c/clang.js` | the same index from a clang AST, plus type records | the `clang` executable, `fs`, `path`, `child_process` |
| `lang/c/split.js` | split a `.c`/`.h` pair into one function per file, join, amalgamate | `fs`, `path`, `std`, `lang/c.js` |
| `lang/js.js` | lexer-based scanners, identifier index and unused-function query for JS | `lexer/ecmascript.js`, `fs` |
| `lang/js/estree.js` | the same index from an ESTree AST, any parser | `fs`, `lang/js.js`, a parser you pass in |
| `lang/graph.js` | call graph and reachability over any index | nothing |

All index-producing functions return the same record shape, so the graph
and the queries work on the lexer's index and on clang's alike.

## The index

A `Map` from name to `{ name, declaration, prototype, references }`:

| Field | Meaning |
|---|---|
| `declaration` | the first definition `{ kind, file, line, column, offset, end, endLine, endColumn, static?, exported?, module?, imported? }`, `null` if only prototypes were seen. `exported` is JS only, `module` and `imported` are set on a JS import |
| `prototype` | positions of declarations without a body (function prototypes, `extern` data, forward declarations) |
| `references` | every use `{ file, line, column, offset, end, in? }`, `in` is the enclosing function, missing at file scope |

`kind` is one of `function`, `data`, `struct`, `union`, `class`, `enum`,
`enumerator`, `typedef`, `macro`, `field`, `label`, and for JS `import`.
Matching is by bare name: same-named statics in different files share one
record. Columns are 1-based.
`offset`, `end`, `start` are JS string indices, `source.slice(offset, end)` is
the text. Columns after a character outside the BMP count it once.

## lang/c.js

Lexer based and tolerant: unbalanced brackets, macros and unknown
constructs degrade to "all identifiers are references", they never throw.
Macro-generated code is invisible unless the caller passes preprocessed
text. No `std`, `os` or terminal.

### Scanners (one source text in, records out)

| Function | Returns |
|---|---|
| `lex(source, file)` | tokens without whitespace, directives folded |
| `findFunctions(source, file)` | `[{ name, line, column, start, end, nameStart, declStart, declStartLine, endLine }]` of function definitions, leading comments included |
| `findPrototypes(source, file)` | `[{ name, line, column, start, end, nameStart, declStart, declStartLine, endLine }]` of top level `name(...);` declarations, `start` equals `declStart` |
| `findTypes(source, file)` | struct, union, class, enum, typedef and `using` records, fields with LP64 `offset` and `size` |
| `findDefines(source, file)` | `#define` constants and macros |
| `endPos(source, off)` | `{ endLine, endColumn }` of a character offset |
| `placed(rec, file, modes)` | copy of a record with its position reshaped, `modes` from `LOC_MODES` (`line`, `offset`, `loc`, `range`, `file`, `start`, `end`), the full position stays under the symbol `SRC` |
| `placedIdentifier(entry, modes, count, ids)` | `placed` on every record of an index entry, plus its `dependencies`; with `count` numbers instead of lists |
| `findDirectives(source, file)` | every `#` line: `{ directive, text, line, ..., cond? }`, `cond` the `#if` conditions the line sits under |
| `evalCondition(expr, defines, maybe)` | truth of a `#if` expression (`defined`, `! ~ - * / % + - << >> < <= > >= == != & ^ \| && \|\| ?:`, integers, macro values) as `true`, `false` or `null` when it cannot be known (macro call, `__has_include`, a name `maybe` says may be defined elsewhere) |
| `inactiveLines(source, file, defines, maybe, { include, cache })` | `[{ from, to }]` the lines switched off by the conditionals, following the file's own `#define`/`#undef` and, with `include(name, system, from, next) -> { file, text }` (`next` for `#include_next`), the `#define`s of the headers it includes (depth 8, directives kept in `cache`); an unknown branch counts as active |
| `parseDefines(text)`, `formatDefines(map)` | a define-set file (one `NAME` or `NAME=VALUE` per line, `#` comments, `-D`/`-U` lines, `#define`/`#undef` lines as `cc -dM -E` prints them, `NAME()` for a function-like macro, value `null`) to a Map of macros, and back |
| `macros(ids)` | Map name to `{ kind, definitions, undefs, dependencies }`, over every definition in every branch; a position in an index carries `cond` and a macro entry has `macro` (one record per `#define` and `#undef`) |
| `findIdentifiers(source, file, ids?, pre?)` | adds one source to the index `ids` (a new `Map` by default) and returns it. `pre` is the preprocessed text: `#define`s are still read from `source`, everything else from `pre` |
| `identAtColumn(text, col)` | the identifier under a column of one source line, or `null` |
| `findLayout(source, file, name)` | the struct or union `name` stands for, a typedef followed to its tag, with member offsets, or `null` |
| `paddedFields(t)` | its members as `{ f }`, with `{ pad }` rows for the padding |
| `sourceRecords(code, source, file, kinds)` | functions, `#define`s and types of the given kinds, in source order |
| `classifyStatement(s)` | `function`, `prototype`, `typedef`, `data`, `type` or `other` for one statement (text or tokens) |

### Building an index

```js
import { scan } from 'lang/c.js';

const ids = scan(['lib/buffer.h', 'lib/buffer/buffer_put.c']);
ids.get('buffer_put').references.length;
```

`scan(files)` reads each file with `fs` and returns one index. Use
`findIdentifiers()` directly to add preprocessed text or in-memory sources.

### Queries (over an index)

| Function | Returns |
|---|---|
| `unusedFunctions(ids, entries = ['main'])` | `[{ name, file, line, column, static }]`: functions defined in a `.c`/`.cc`/`.cpp`/`.cxx` file that nothing references, a call to themselves excepted. Entry points are never listed |
| `unimplemented(ids, header)` | `[{ name, file, line, column }]`: function prototypes of `header` that nothing in `ids` defines. A definition in any scanned file (a `static inline` in the header too) or a `#define` of the name counts as defined. Forward declarations and `extern` data are not prototypes. `ids` must hold the header and the sources |
The call graph functions below are re-exported by `lang/c.js` from `lang/graph.js`.

```js
import { scan, unusedFunctions, unimplemented } from 'lang/c.js';

const ids = scan(['lib/str.h', 'lib/str/str_len.c', 'lib/str/str_copy.c']);
unusedFunctions(ids);               // functions nothing calls
unimplemented(ids, 'lib/str.h');    // prototypes to drop from the header
```

Limits: callers outside the scanned files (tests, other projects) and calls
produced by macros are not seen.

## lang/progress.js

A hook for long loops, so a UI can show that work goes on. `lex()` and the loops of `lang/c/project.js` call it.

| Export | Does |
|---|---|
| `setProgress(fn)` | sets the function `progress()` calls, `null` for none, returns the one before |
| `progress()` | calls it, does nothing when none is set |

## lang/job.js

`startJob(command)` starts a shell command beside the caller and returns `{ running(), cancel(), code() }`.
None of them blocks, except `cancel()` while it reaps the command it ended. QuickJS only (`os`).

## lang/graph.js

The call graph over any index, from `lang/c.js`, `lang/c/clang.js`,
`lang/js.js` or `lang/js/estree.js`. Edges run from the enclosing function
or binding of each reference (`in`) to the referenced name.

| Function | Returns |
|---|---|
| `unreachable(ids)` | the index entries no walk from the roots reaches. Roots are the entry points (a reference whose `in` is `ENTRY`), references outside any function, and every declaration with `exported` set |
| `dependencies(ids, name)` | what the body of `name` refers to, in source order |
| `callees(ids, name)` | call sites `[{ callee, file, line, column }]` out of `name`, functions with a body only |
| `callers(ids, name)` | `[{ caller, file, line, column }]` into `name` |
| `reachable(ids, name, up = false)` | `Set` of functions reachable through calls, `name` included; `up` follows callers |
| `callTree(ids, name, opts)` | the calls below `name` as an indented tree, a recursion marked with `↻`; `opts.depth` levels to descend, default 3, `opts.up` walks callers, `opts.paint(kind, text)` colors the output |
| `declarationsIn(ids, file, wanted)` | `[{ name, kind, line }]` of one file in source order, `wanted(kind)` filters |
| `typeNameIn(ids, type)` | the declared type a text such as `struct node *` names, or `null` |
| `declarationsIn(ids, file, wanted)` | (`lang/c.js`) `[{ name, kind, line }]` of one file in source order, `wanted(kind)` filters |
| `typeNameIn(ids, type)` | (`lang/c.js`) the declared type a text such as `struct node *` names, or `null` |
| `isDefined(ids, name)` | true if `name` has a function body in the index |

A function used only by another unused function is not listed by
`unusedFunctions()`, `unreachable()` finds those.

## lang/c/clang.js

The same index from a clang AST, so macros are expanded and types are
resolved by the compiler. Slower, needs `clang` and the right `-I`/`-D`
arguments, and fails on code clang cannot parse.

| Function | Returns |
|---|---|
| `dump(file, { args = [], compiler = 'clang' })` | the AST object of one source (`clang -Xclang -ast-dump=json -fsyntax-only`). An AST printed by a failing compile is still returned; throws with the first stderr lines if clang printed none |
| `index(ast, { ids, include })` | adds an AST to an index and returns it. `include(file)` limits which files' declarations and references count (default all). Same AST added twice or a header parsed in several sources does not duplicate records |
| `prune(ast, { seen, include })` | drops, in place, the top level declarations an earlier unit had (`seen`, a `Set` kept across calls) and those of files `include` rejects, and writes file and line into every position |
| `scan(files, { args, compiler })` | dumps each `.c`/`.cc`/`.cpp`/`.cxx` file of `files` and builds one index. Only declarations in `files` (headers included) are indexed |
| `functions(ast, { include })` | `[{ name, id, returnType, params: [{ name, type }], file, line, column, body, static?, node }]`, one per function declaration in source order, also those inside a namespace or an `extern "C"` block. `body` is true for a definition, `id` and `node` let a caller navigate the AST further |
| `types(ast, { include })` | `[{ kind, name, id, file, line, column, node, ... }]` for struct and union (`fields: [{ name, type }]`), enum (`values: [{ name }]`) and typedef (`type`) |
| `references(ast, target)` | `[{ owner, property, file, line, column }]`: every place the AST uses a clang id (a string, or a node that has one), the declaration itself left out. `owner` is the node holding the id, `property` the key: `referencedDecl` on a call, `previousDecl` on a redeclaration, `decl` on a type node, `referencedMemberDecl` on a member access. A record used only as a type string, as in `struct pt p`, has no id and is not found, see `unusedTypes()` |
| `redeclarations(ast, target)` | the node and the earlier declarations it redeclares, newest first, through `previousDecl` |
| `memberReferences(ast, record, member)` | `[{ expr, file, line, column }]`: the accesses of one field, `record` a struct or union tag or a typedef name. Only accesses clang resolved to that field count. `[]` if the record or field is not found |
| `unusedTypes(ast, { include })` | the records of `types()` that nothing else uses: no node refers to the id, and the name is not a word of a type string in another top-level declaration |

```js
import { scan } from 'lang/c/clang.js';
import { unusedFunctions } from 'lang/c.js';

const ids = scan(['lib/str.h', 'lib/str/str_len.c'], { args: ['-Ilib'] });
unusedFunctions(ids);
```

Differences from the lexer index:

- no `macro`, `field` or `label` records, and no references to type names or
  struct members (clang expands macros and resolves types, the AST has no
  token for either)
- references are `DeclRefExpr`s of functions, file-scope data and enumerators
- a source that includes system headers produces a very large AST: pass
  `include` to `index()`, and run under a memory limit
- `types()` gives no sizes or offsets, `findTypes()` of `lang/c.js` does

`dumpStart(file, options)` is `dump()` with clang in the background: poll `running()`, then call `result()`
(the AST, throws as `dump()` does) or `cancel()`.

## lang/c/project.js: where a definition is looked for

1. The closure of the start file: what it includes in quotes, transitively, and the siblings of each
   (`lib/str.h` has `lib/str.c` and `lib/str/*.c`). `closure(file)`, `siblings(file)`,
   `withIncludes(file)` for the text of a file behind that of its includes.
2. The rest of the project, only after a miss. This reads every source file as text.
3. clang, only through `compile(name, defines)`, for what the lexer cannot see, such as a function a
   macro makes. `ast(unit)` dumps each unit once and keeps only project declarations no earlier unit
   had. A call dumps at most five new units. Without clang it finds nothing.

`compileStart(name, defines)` and `compilerStart(cc)` are `compile()` and `compilerDefines()` +
`compilerIncludes()` with the compiler in the background. Both return `{ poll(), cancel() }`, where `poll()`
gives `null` while it runs and then `{ value }`. The `--tui` browser uses them, so it keeps reading keys.

## lang/c/split.js

Mechanical conversion between one `N.c` plus `N.h` and a library of one
function per file. Anything that needs a decision is reported, not guessed.

| Function | What |
|---|---|
| `splitLib({ cSource, hSource, name, libDir })` | `{ files, warnings, notes, libc }`: `files` is a `Map` path to text for `libDir/N.h` and `libDir/N/<function>.c`, `libc` lists libc calls per file |
| `followUps({ name, libDir, root, apply, cFile, hFile })` | the follow-up steps (CMakeLists entries, rewritten includes, `git rm`/`git add`) as text lines, carried out when `apply` is set |
| `joinLib({ libDir, name })` | `{ header, c, warnings }`: the reverse, one `N.h` and one `N.c` |
| `amalgamate({ libDir, name, guard })` | `{ text, warnings }`: the header, then `#ifdef N_IMPL` with the includes and all functions; `guard` replaces the include guard |

## lang/js.js

Lexer based and tolerant, like `lang/c.js`. Same index, with these rules,
the same in both JS backends:

| Rule | Meaning |
|---|---|
| declared | module-scope names only: function (also a const bound to a function or arrow), class, data (other const, let, var and destructured names), import |
| `in` | the module-scope binding whose body or initializer holds the use, so a use inside `const o = { m() { x() } }` has `in` o, and one in a class method has the class name. Closures get no `in` of their own. Missing for a statement that declares nothing |
| `exported` | set for `export function`, `export const`, `export class`, `export default` of a name, and the names of `export { a, b as c }`. The list adds no use |
| not a use | the property after `.` or `?.`, non-computed keys and method names, class member names, `a` in `import { a as b }`, labels. A shorthand `{ k }` is a use |
| scope | parameters and any declaration inside a function hide a module name in the whole function, not per block. Static blocks and class bodies count as functions here |

| Function | Returns |
|---|---|
| `lex(source, file)` | tokens without whitespace and comments. Where the lexer fails, the tokens so far and the exception as `error` |
| `findFunctions(source, file)` | `[{ name, line, column, start, end }]` of module-scope functions |
| `findIdentifiers(source, file, ids?)` | adds one source to the index |
| `scan(files)` | one index over JS files |
| `unusedFunctions(ids)` | `[{ name, file, line, column }]`: functions that are not exported and have no use but a call to themselves |

```js
import { scan, unusedFunctions } from 'lang/js.js';
import { reachable } from 'lang/graph.js';

const ids = scan(['lib/stream.js']);
unusedFunctions(ids);
reachable(ids, 'pipeline');
```

Limits: `obj.m()` is a property access, so the name-based graph never sees a
method call. Imports are not resolved, `unimplemented()` has no JS form
yet. Contextual words (`from`, `of`, `async`, `get`, `set`, `static`) are
told from names by their neighbours, so an unusual layout can fool it.

## lang/js/estree.js

The same index from an ESTree Program, so scopes are exact (a block scope
is still treated as function-wide, to give the same index as `lang/js.js`).
The parser is yours: anything that returns ESTree nodes with `loc` and
`start`/`end` (or `range`) works, for example meriyah, acorn or seafox.

| Function | Returns |
|---|---|
| `index(ast, { ids, file })` | adds a Program to the index and returns it |
| `scan(files, { parse })` | parses each file with `parse(source, file)` and indexes it. A file the parser throws on is indexed by `lang/js.js` instead |
| `scanExternal(files, { parser, runtime = 'node', cwd = '.' })` | the same, with the parser run in another runtime: `estree-dump.mjs` parses there and prints one JSON AST per line, qjsm reads them. `parser` is `acorn`, `meriyah`, `seafox` (their ES module build from a `node_modules` at or above `cwd`) or a module path, `runtime` a command line such as `bun`, `deno run -A`, `qjs-sm`, `qjs-jsc`, `qjs-v8`, `qjs-bun`. Throws if the runtime fails. Needs `std`, so qjsm only |

```js
import { parseModule } from 'meriyah';
import { scan } from 'lang/js/estree.js';

const ids = scan(files, { parse: src => parseModule(src, { next: true, ranges: true, loc: true }) });
```

On 340 files of this repository (lib, utilities, tests, examples) the two
backends give the same declarations and the same uses with the same `in`
for 331 files. The rest differ in a position only: a column after a
character outside the BMP (the lexer counts code points, meriyah UTF-16
units), and the lines of one file with U+2028. The lexer fails on two files.

## Users

- `utilities/extract-c.js`: command line and REPL over `lang/c.js` and
  `lang/c/split.js`. Options and examples: `doc/utilities/extract-c.md`.
- `~/Sources/plot-cv/ast-shell.js`: its `GetFunctionSignatures()` is
  `functions()`, `FindReferences()`, `GetRedeclChain()`, `FindUnusedStructs()`
  and `FindMemberReferences()` wrap `references()`, `redeclarations()`,
  `unusedTypes()` and `memberReferences()`, and the REPL globals `AstIndex` (`index()`),
  `UnusedFunctions`, `Unimplemented`, `Unreachable`, `Callers`, `Callees`,
  `Reachable` and `Dependencies` run the queries above on a compiled AST
  (`AstIndex(Compile('a.c').data)`). It imports `lang/c.js` and
  `lang/c/clang.js` by their module names, so qjs-modules must be installed
  or its `lib/` be on `QUICKJS_MODULE_PATH`.

## Tests

`tests/unittests/test-extract-c.js` (C scanners, index, graph, queries),
`tests/unittests/test-lang-c-clang.js` (clang backend, skipped without
`clang`) and `tests/unittests/test-lang-js.js` (JS backends). The test that
compares the lexer backend with the ESTree one runs when the environment
variable MERIYAH names an ES module that exports `parseModule`, for example
`MERIYAH=$HOME/Sources/meriyah/dist/meriyah.mjs`. With `ESTREE_PARSERS` naming a directory that has `node_modules` with acorn, meriyah and seafox, the `scanExternal` test runs all three through `ESTREE_RUNTIME` (default `node`). Under a `ulimit -v` limit deno and qjs-v8 do not start (V8 reserves address space), use `systemd-run --scope -p MemoryMax=` there.
