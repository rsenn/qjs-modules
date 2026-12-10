# wasm runtime bridge: running guest .wasm from quickjs.wasm (2026-12-10)

Status: design and plan, nothing built. Evidence is marked **tested** (run here on 2026-12-10), **read** (taken from
the named file, not run) or **unverified** (a browser behaviour, not checked).

## Question and decision

When QuickJS itself is built for WebAssembly (`quickjs/WASI.md`: `qjs-web.wasm`, run by a JS host in a Worker),
the native `wasm` module has nothing sensible to bind to. Embedding wasm3 or WAMR inside a wasm module puts an
interpreter on top of the engine the browser already has (WAMR does run the guest, see below, so the reason is size
and speed, not capability). Decided: no embedded engine in that build. The guest
(`shish-web.wasm`, a shell) runs on the **browser's own WebAssembly engine, in a second Worker**, and quickjs.wasm
controls it through a bridge.

## What exists (findings)

| Fact | Source | Consequence |
| --- | --- | --- |
| quickjs.wasm is a WASI module run by `web/wasi-host.js` in a Worker: no `os.Worker`, no processes, blocking reads through `Atomics.wait` on SharedArrayBuffer rings, page must be cross-origin isolated | read: `quickjs/WASI.md` "Limits", "Agreed host design" | the bridge must not need an event loop in that Worker while it waits; everything blocking goes through SAB |
| the host already has rings (`ringInput`, `ringOutput`, `ringPusher`, `ringDrain`), a VFS, a tty line discipline, resize and interrupt, and a worker recipe that spawns a guest (`tests/wasi-host-tty-worker.js`) | read: `shish/web/wasi-host.js`, `shish/tests/wasi-host-tty-*.js` | the guest side of the bridge is existing code: a second copy of that worker |
| `poll_oneoff` waits on fd 0 and clocks only | read: `shish/doc/wasm.md` item 7 | a channel the guest talks through needs more pollable fds, or a multiplexed one |
| the `wasm` module is `quickjs-wasm.c` over `include/wasm-backend.h`, one C interface with two backends (wasm3, WAMR) | read: `doc/native/wasm.md` | a third backend, `bridge`, plugs in without touching the JS API or `lib/webassembly.js` |
| module imports and exports are listed by `src/wasm-sections.c`, shared by both backends | read: `src/wasm-sections.c` | the bridge backend needs no engine to answer `Module.imports()` and `exports()` |
| `shish/build/wasi-tty/shish-web.wasm` (1.1 MB) has 32 legacy exception-handling instructions (`try`/`catch`/`delegate`/`rethrow`), one tag, no `try_table`; imports: 29 `wasi_snapshot_preview1`, 3 `wasi_tty` | **tested**: `wasm2wat`, `wasm-objdump` | shish is C and uses `setjmp`/`longjmp` (`sh_exit.c`, `sh_loop.c`, ...): with the single tag this is that lowering, not C++ exceptions (inferred, the toolchain flags were not checked) |
| WAMR runs such a guest, wasm3 does not: `build/wamr/qjsm examples/wasi-shish.js -c 'echo hi'` prints `hi`; `build/wasm3-cmp/qjsm` fails `unknown memory`. WAMR is built with `WAMR_BUILD_EXCE_HANDLING=1` (`cmake/wamr/CMakeLists.txt`) | **tested** 2026-12-10, `shish/build/wasi/shish.wasm` | an embedded engine can run it, so the case for the bridge is no engine inside the engine, smaller image, and the browser's JIT. `doc/native/wasm.md` still says WAMR rejects such modules: stale |
| `WebAssembly.Module` can be posted to another Worker and instantiated there | **tested**: node 23.11 and bun 1.4.2, `postMessage(module)`, `add(2, 3)` in the worker returned 5 | compile once, hand the Module to the guest Worker, no second compile of the bytes |
| Bun `spawn()` has `stdin`, `stdout`, `stderr`, `exited`, `exitCode`, `kill()` and a `terminal` option (`cols`, `rows`, `data()`); the `Terminal` object has `write`, `resize`, `setRawMode`, `close` | **tested**: bun 1.4.2 | the shape for a process-style API exists in a runtime this project follows |
| `Deno.Command(...).spawn()` has `stdin`, `stdout`, `stderr`, `status`, `kill`; no terminal | **tested**: deno | same, minus the tty |
| `qjs-api-wrap` (`~/Sources/js-engines`) runs *unmodified C modules* on the host's JS engine | read: `emscripten.mk` | not this problem: there the host `WebAssembly` global is used as is, and the `wasm` module is not built at all |

So the bridge is only for the build where the **real QuickJS engine is compiled to wasm**.

## Architecture

```
 main thread (page)            Worker W1                      Worker W2
 +------------------+         +--------------------------+    +----------------------------+
 | xterm.js, keys   |  SAB    | wasi-host.js (host A)    |    | wasi-host.js (host B)      |
 | spawns W2 when   |<------->|  qjs-web.wasm            |    |  shish-web.wasm            |
 | W1 asks          |  rings  |   wasm module, backend   |    |   (browser's own engine)   |
 +------------------+         |   `bridge`               |    +----------------------------+
        ^ postMessage         +--------------+-----------+                 ^
        | (spawn request,                    |  SAB: control block + data rings (no main thread)
        |  Module, ports)                    +-------------------------------+
```

The main thread is in the path only for the first step (create W2, hand over the Module and the SABs) and for the
keyboard of a guest that owns the terminal. All later traffic is W1 and W2 on shared memory.

## Decisions

1. **Two layers, process first.** Layer A is process-style: spawn a guest, get its stdio fds, an exit status,
   `kill()`, tty resize. That is what a shell needs and it never touches guest memory. Layer B is the raw
   `WebAssembly` API (`Module`, `Instance`, exports, imports) through the `bridge` backend, with stated limits.
   Layer A ships first.
2. **A guest is one Worker (W2) with its own `wasi-host.js`.** It serves the guest's WASI imports itself (VFS, tty,
   clocks). W1 never reads guest memory for WASI, which removes the hardest bridge problem.
3. **The spawn request goes through the main thread.** W1 can post but cannot receive while blocked, so it posts a
   request, then waits on a control SAB for "ready". Nested Workers (W1 creating W2) are avoided: browser support
   is unverified, and the main thread already holds the page's glue.
4. **A guest's pipes are WASI file descriptors in host A.** stdin, stdout and stderr of W2 appear in quickjs.wasm as
   fds backed by rings. Then `poll_oneoff`, `os.setReadHandler`, `fs.read` and the WHATWG stream wrappers work
   unchanged, exactly as with a child process's pipes on native qjsm. Needs `poll_oneoff` in `wasi-host.js` to wait
   on several ring fds (today: fd 0 and clocks).
5. **API shape: layer A is the `child_process` engine itself (decided 2026-12-10).** `child_process.spawn`,
   `spawnSync`, `exec`, `execSync`, `kill` and `ChildProcess` keep their API in the wasm build; only the native
   engine under them changes: no `fork`/`exec`, instead a bridge spawn, and `ChildProcess.stdio` holds the bridge's
   pipe fds. `Bun.spawn` (`lib/bun/spawn.js`) is already an adapter over `node/child_process`, so it follows with no
   change of its own: `stdin` as `FileSink`, `stdout` as `ReadableStream`, `exited`, `kill()`. Bun's `terminal`
   option (`resize`, `write`) is the model for the tty part, if it is added later. Layer B is the W3C `WebAssembly`
   API, nothing added. No qjs-modules-only names.
6. **Layer B limits, stated in the doc of the backend:**
   - `Memory.buffer` of a bridged instance works only for `shared: true` memories (a SharedArrayBuffer both Workers
     see); otherwise it throws `TypeError`. `shish-web.wasm` is not built with shared memory, so it uses layer A.
   - A call from W1 into the guest is synchronous. While it waits, W1 also serves callbacks: a guest import that is
     a JS function in W1 arrives as a request on the control SAB, W1 runs it (re-entering quickjs.wasm from the
     host import) and answers. The wait loop is `until result: Atomics.wait; if callback request: run, answer`.
   - Host function imports and exports work; `Table`, `Global` and `Memory` are proxied by handle; a `funcref`
     crossing the boundary and `externref` are `WB_ERR_UNSUPPORTED`. Capability flags report this.
   - The backend sets none of `WB_CAP_STANDALONE_*` until a guest Worker for them exists; standalone
     `new Memory()` created in W1 is made in W2.
7. **`WASM_BACKEND=bridge`** is a third value next to `wasm3` and `wamr`, the default for WASI and Emscripten
   targets, never built elsewhere. The native build keeps wasm3 as the default.
8. **Test without a browser.** The guest Worker and the W1 stand-in both run under Bun, as `tests/wasi-host-tty.test.js`
   in shish does; only the page and cross-origin isolation need a real browser.

## Protocol sketch

One control SAB per guest, plus the existing 65568-byte rings for the three pipes.

| Control field | Writer | Meaning |
| --- | --- | --- |
| `state` (spawning, ready, running, exited) | both | lifecycle; `exited` carries the exit code |
| request slot: `op`, `id`, args offset and length | W1 (calls), W2 (callbacks) | one outstanding request per direction |
| reply slot: `status`, payload offset and length | the other side | result, trap message, or JS exception text |
| `interrupt` flag | W1 or page | `kill()` and Ctrl-C; the guest host reads it as it does today |

`op` set for layer B: `compile`, `instantiate`, `call(funcId, args)`, `callback(hostId, args)`, `memGet/Set`,
`tableGet/Set`, `globalGet/Set`, `free(handle)`. Layer A needs `spawn`, `resize`, `kill`, `wait`. Values are
encoded as the typed `WBValue` (i32, i64 as two words, f32, f64). Strings and byte arrays go through a data ring.

## Plan

Each step ends with a test and a ChangeLog entry; none starts before the previous one passes.

| # | Step | Verified by |
| --- | --- | --- |
| 0 | spike: Bun test, W1 stand-in blocks in `Atomics.wait` while W2 runs `shish-web.wasm` under `createHost`; stdin and stdout move over rings | the shish prompt arrives in W1 and `echo hi` returns `hi` |
| 1 | `wasi-host.js`: pollable pipe fds between two hosts, multi-fd `poll_oneoff`. **Host change done in shish 2026-12-10** (`inst.addPipe`, `bell`, `doc/wasi-host.md` 7.12, `tests/wasi-host-pipe.test.js`, 115 host tests pass). Copy and check test: done 2026-12-10, `quickjs/web/wasi-host.js`, `sh web/sync-wasi-host.sh [--check]`, `quickjs/tests/test_wasi_host_copy.sh` | a quickjs.wasm script under the Node harness reads from a bridged pipe with `os.setReadHandler` |
| 2 | spawn request: host import for "spawn this Module with argv and env", page glue creating W2 | the same script spawns `shish-web.wasm` and reads its prompt |
| 3 | layer A: a bridge variant of the native `child_process` engine for the wasm build (`child_process_spawn`, `wait`, `kill` over the spawn import and the pipe fds); `lib/bun/spawn.js` unchanged | `portable-check.sh` against bun on a script that spawns a program with `Bun.spawn` and with `child_process.spawn`, writes a line, reads the answer |
| 4 | layer B: `src/bridge-backend.c`, `WASM_BACKEND=bridge`, capability flags | `tests/unittests/test-wasm.js` gated by capabilities: calls, host imports, traps, shared memory |
| 5 | page: terminal demo where the QuickJS REPL calls `spawn(['shish'])` | browser smoke test with the Chrome tools, `crossOriginIsolated` true |

## Decided

- **Naming a guest (2026-12-10): a VFS path.** `spawn('shish', ...)` resolves the name like a shell would: a name
  without a slash is searched in the guest-visible `PATH` (default `/bin`), so it finds `/bin/shish.wasm`, then
  `/bin/shish`; a name with a slash is that path. The file is read from the host A VFS; the page puts it there
  (fetched on first use or preloaded). The bytes are compiled in W1's host and the Module goes to the guest Worker.
  A script then reads the same on native, where it is a real executable. No registry, no Module argument. An
  unknown name is `ENOENT`, as in `child_process`.
- **`wasi-host.js` change in shish first, copy second (2026-12-10): done.** The copy is `quickjs/web/wasi-host.js`,
  kept identical by `sh web/sync-wasi-host.sh` and checked by `tests/test_wasi_host_copy.sh`.
- **`child_process.spawn` and `Bun.spawn` both map onto layer A** (decision 5).

- **`exec` and `execSync` run through a guest shell (2026-12-10).** In the wasm build `exec(cmd)` is
  `spawn('shish', ['-c', cmd])`, so a command string works with no system shell. Same rule as native: the shell
  is found by the VFS path above.
- **`exec('ls')` needs no applets**: `ls` is a shish builtin (tested: `shish -c 'type ls'` prints `ls is a shell
  builtin`, `ls` lists files, `build/wasi/shish.wasm` under WAMR). Until shish has applets, `spawn('ls')` is
  `ENOENT` like any name without a `/bin/ls.wasm`.

## Future, not designed

shish applets (`exec -a ls shish ...`) do not exist yet. When they do, the bridge should not stand in the way: it
keeps the file to load and `argv[0]` separate, as `child_process.spawn(file, args)` does. Nothing else is planned
for them here.

## Open points

None.

## Not verified

- nested Workers, `postMessage` of a Module and SAB sharing between two dedicated Workers in Chrome, Firefox and
  Safari (only node and bun were run)
- the re-entrancy path: calling `qjs-web.wasm` exports from inside a host import while that same instance is
  suspended in `Atomics.wait` (no test yet; step 0 must cover it before step 4)
- cost of a call round trip over the control SAB, and the stack depth of nested callbacks
- the wasm3 and WAMR figures above are the ones in `doc/wasm-runtime-evaluation.md`, not rerun
