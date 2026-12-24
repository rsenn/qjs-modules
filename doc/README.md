# qjs-modules — API Reference

This directory contains comprehensive API documentation for qjs-modules.

## Structure

The documentation is organized into three categories:

- **`native/`** — Native C modules (`quickjs-*.c`). These are the primary implementations for modules that have native bindings.
- **`js/`** — Pure JavaScript modules (`lib/*.js`). These are either polyfills for standard APIs or wrappers around native modules.
- **Root files** — General documentation (README, grammar, api-compatibility)

### Module Classification

1. **Native modules** (in `native/`): Direct C implementations exposed to JavaScript
   - Examples: blob, stream, dom, fs, process, child-process, sockets

2. **JavaScript polyfills** (in `js/`): Standalone JS implementations of standard APIs
   - Examples: events, url, timers, console (WHATWG/W3C/HTML5 standards)
   - Some polyfills also have native counterparts (deep, misc, pointer, predicate, xml) — documented in `native/`

3. **JavaScript wrappers** (in `js/`): JS code that wraps native modules to provide higher-level APIs
   - Examples: assert, fsPromises, util, dom (wraps native modules with JS convenience)

4. **Prototype extensions** (in `js/`): Extend built-in JavaScript prototypes
   - Examples: extendArray, extendString, extendObject, etc.

## Documentation Index

### Native Modules (`native/`)

See [native/README.md](native/README.md) for the complete list of native C modules.

Key modules:
- [blob](native/blob.md) — WHATWG Blob API
- [stream](js/stream.md) — WHATWG Streams API
- [dom](js/dom.md) — W3C DOM API
- [child-process](native/child-process.md) — Node.js child_process
- [sockets](native/sockets.md) — BSD sockets
- [deep](native/deep.md) — Deep object comparison and cloning
- [inspect](native/inspect.md) — Object inspection and formatting
- [wasm](native/wasm.md) — WebAssembly JS API over wasm3 or WAMR

### JavaScript Modules (`js/`)

See [js/README.md](js/README.md) for the complete list of JavaScript modules.

Key modules:
- [events](js/events.md) — Node.js EventEmitter
- [url](js/url.md) — WHATWG URL API
- [timers](js/timers.md) — HTML5 Timers API
- [console](js/console.md) — WHATWG Console API
- [assert](js/assert.md) — Node.js assert module
- [fs](js/fs.md) — Node.js fs module
- [fsPromises](js/fsPromises.md) — Promise-based fs API (also `fs/promises`)
- [webassembly](js/webassembly.md) — the `WebAssembly` global (opt-in)
- [loaders/wasm](js/loaders/wasm.md) — `.wasm` ES module loader (opt-in)
- [wasi](js/wasi.md) — `node:wasi` (WASI preview1), portable across qjsm, node, bun, deno
- [globals](js/globals.md) — opt-in web/Node globals (`URL`, `structuredClone`, `crypto`, ...)
- [jsonStreams](js/jsonStreams.md) — Deno's `JsonParseStream`, `ConcatenatedJsonParseStream`, `JsonStringifyStream`
- [readline](js/readline.md) — Node's `readline`
- [readlinePromises](js/readlinePromises.md) — `readline/promises`
- [string_decoder](js/string_decoder.md) — Node's `string_decoder` (`StringDecoder`)
- [textLineStream](js/textLineStream.md) — Deno's `TextLineStream`
- [timersPromises](js/timersPromises.md) — `timers/promises`

### API Compatibility

See [api-compatibility.md](api-compatibility.md) for:
- Classification of all modules by standard compliance
- Standards compatibility tracking (WHATWG, W3C, Node.js, etc.)
- Roadmap for improving standards compliance

Per-module studies of `json` and `xml` (comparison with Browser/Bun/Node/Deno and packages, how the
implementation is split into `include/` + `src/` pieces, and the interfaces between them):

| | json | xml | path |
| --- | --- | --- | --- |
| comparison | [api-compare-json.md](api-compare-json.md) | [api-compare-xml.md](api-compare-xml.md) | [api-compare-path.md](api-compare-path.md) |
| implementation split | [api-implement-json.md](api-implement-json.md) | [api-implement-xml.md](api-implement-xml.md) | [api-implement-path.md](api-implement-path.md) |
| interfaces | [api-interface-json.md](api-interface-json.md) | [api-interface-xml.md](api-interface-xml.md) | [api-interface-path.md](api-interface-path.md) |

### General Documentation

- [grammar.md](grammar.md) — JavaScript grammar specification
- [runtime-compat.md](runtime-compat.md) — how much of Node's, Bun's and Deno's surface qjsm has, member counts per module and global
- [qjsm.md](qjsm.md) — the `qjsm` interpreter
- [qjsm-layout.md](qjsm-layout.md) — working document: a configurable, reported module layout and build info for qjsm
- [api-event-model.md](api-event-model.md) — the source/sink event model of the json and xml engines
- [event-model-state.md](event-model-state.md) — where the event model stands
- [reentrant-state.md](reentrant-state.md) — static state in the native modules, plan for several runtimes per process

### Export lists

The last section of every module page, "Export list", is generated from the running qjsm and rewritten by
`utilities/doc-api.js`:

```sh
utilities/api-surface.sh -m "$PWD/lib;$PWD/build/$(cc -dumpmachine)" -o /tmp/surface
qjsm utilities/doc-api.js /tmp/surface .
```

Text above the "Export list" heading is written by hand.
