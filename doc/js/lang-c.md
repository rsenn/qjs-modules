# lang/c

Source: `lib/lang/c.js` (on `lexer/c.js` and `lexer/cpp.js`), `lib/lang/c/split.js`

C/C++ source introspection without a compiler: scanners for functions, types,
macros and identifiers, a cross-file identifier index, a call graph over it,
and the queries that need both (unused functions, prototypes nobody defines).
`utilities/extract-c.js` is the command line and REPL on top of it.

Rationale: the scanning is useful without a terminal, so it lives in `lib/`
and the tool keeps only the output and the UI. Nothing here is a standard
API, it is an internal helper library.

Rule: lexer based and tolerant. Unbalanced brackets, macros and unknown
constructs degrade to "all identifiers are references", they do not throw.
Macro-generated code is invisible unless the caller passes preprocessed text
(`findIdentifiers(source, file, ids, pre)`). No `std`, `os` or `terminal`.

## Scanners (one source text in, records out)

| Function | Returns |
|---|---|
| `lex(source, file)` | tokens without whitespace, directives folded |
| `findFunctions(source, file)` | `[{ name, line, column, start, end }]` of definitions, leading comments included |
| `findTypes(source, file)` | struct, union, class, enum, typedef records with LP64 offsets and sizes |
| `findDefines(source, file)` | `#define` constants and macros |
| `findIdentifiers(source, file, ids?, pre?)` | the identifier index, see below |
| `classifyStatement(s)` | `function`, `prototype`, `typedef`, `data`, `type` or `other` |

## The index

`scan(files)` reads the files and returns one `Map` name to
`{ name, declaration, prototype, references }`; `findIdentifiers()` fills the
same map one source at a time. `declaration` is the first definition
`{ kind, file, line, column, static? }`, `prototype` the declarations without a
body, `references` every use `{ file, line, column, in? }` where `in` is the
enclosing function. Matching is by bare name.

## Queries and the call graph (over the index)

| Function | Returns |
|---|---|
| `unusedFunctions(ids, entries = ['main'])` | functions defined in a .c file that nothing references, a call to itself excepted |
| `unimplemented(ids, header)` | function prototypes of `header` that no scanned file defines, `static inline` and `#define` count as defined |
| `unreachable(ids)` | declared names no walk from the entry points reaches (entries carry a reference from `ENTRY`) |
| `dependencies(ids, name)` | what the body of `name` refers to |
| `callees(ids, name)`, `callers(ids, name)` | call sites out of and into a function |
| `reachable(ids, name, up = false)` | `Set` of functions reachable through calls |
| `isDefined(ids, name)` | true for a name with a function body in the index |

```js
import { scan, unusedFunctions, unimplemented } from 'lang/c.js';

const ids = scan(['lib/buffer.h', 'lib/buffer/buffer_put.c']);
unusedFunctions(ids);                    // [{ name, file, line, column, static }]
unimplemented(ids, 'lib/buffer.h');      // [{ name, file, line, column }]
```

## Splitting and joining (`lang/c/split.js`)

`splitLib({ cSource, hSource, name, libDir })`, `joinLib({ libDir, name })`,
`amalgamate({ libDir, name, guard })` and `followUps(...)`: turn a `N.c` plus
`N.h` pair into `lib/N.h` and one `lib/N/<function>.c` per function, and back.
Uses `fs`, `path` and `std`. Behavior and the command line are in
`utilities/extract-c.md`.
