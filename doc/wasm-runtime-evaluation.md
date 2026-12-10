# wasm runtime evaluation (2026-12-08)

Question: which engine should the `wasm` module of qjsm bind to run shish (`~/Sources/shish/build/wasi/shish.wasm`,
legacy exception handling, and `build/wasix/shish.wasm`)? Status: research only, no code written.

How each fact was obtained: **tested** = run here, **docs** = read from vendor docs or headers, not run.

## Summary

| | wasm3 (now) | WAMR (now) | Wasmer 7.5 | Wasmtime 47 |
| --- | --- | --- | --- | --- |
| C API | own + wasm.h | wasm_export.h | wasm.h + wasmer.h | wasm.h + wasmtime.h |
<<<<<<< HEAD
| legacy EH (`try`/`catch`/`delegate`) | no, tested | no, tested | no, tested | no (docs) |
| new EH (`try_table`, exnref) | no | no | `--enable-exceptions`, untested here | yes, `wasm_exceptions` config (docs) |
| `build/wasi/shish.wasm` (legacy EH) | fails `unknown memory` | fails `invalid section id` | fails on every compiler | would fail (docs) |
=======
| legacy EH (`try`/`catch`/`delegate`) | no, tested (`unknown memory`) | yes, tested 2026-12-10 (`WAMR_BUILD_EXCE_HANDLING=1`, classic interpreter) | no, tested | no (docs) |
| new EH (`try_table`, exnref) | no | no | `--enable-exceptions`, untested here | yes, `wasm_exceptions` config (docs) |
| `build/wasi/shish.wasm` (legacy EH) | fails `unknown memory` | runs `-c 'echo hi'` with exception handling on (without it: `invalid section id`) | fails on every compiler | would fail (docs) |
>>>>>>> 6f2e15fb920539aa2db1c0e04aee113e2fc0dc1c
| `build/wasix/shish.wasm` | no (wasix imports) | no | runs, CLI tested | no (not WASIX) |
| WASI preview1 | JS layer `lib/wasi.js` | JS layer | built in (`wasi_*` C API) | built in (`wasi.h`) |
| bulk memory, multi-value, ref types, tail calls | yes, tested | bulk, ref types | yes | yes |
| SIMD | no, tested | no | yes | yes |
| size of engine | wasm.so 433 KB (qjsm 2.7 MB) | wasm.so 520 KB (qjsm 3.1 MB) | libwasmer.so 50 MB, .a 196 MB | libwasmtime.so 27 MB, .a 64 MB |
| build into qjsm | ExternalProject, C | ExternalProject, C | prebuilt binary or Rust build | prebuilt binary or Rust build |

Sizes of Wasmer and Wasmtime are the official prebuilt libraries (`~/.wasmer/lib`, wasmtime v47.0.3 `c-api` release).

## Wasmer

- Tested: `wasmer 7.5.0` (installed here, compilers Singlepass, Cranelift, LLVM, V8; feature `wasix`).
  - `build/wasix/shish.wasm` (imports `wasix_32v1` and `wasi_snapshot_preview1`) runs and shows its prompt.
  - `build/wasi/shish.wasm` fails on `--llvm` and `--cranelift`, with and without `--enable-exceptions`:
    `Validate("legacy_exceptions feature required for try instruction")`. Singlepass lacks required features.
- WASIX: yes in the CLI. The C API header (`wasmer.h`) exposes `wasi_config_*`, `wasi_env_*`, `wasi_get_imports`
  and `wasmer_features_exceptions`, but no `wasix_*` function; whether the C API can satisfy the `wasix_32v1` imports
  (fork, threads) is **not verified**. Without it the WASIX build cannot run in-process from C.
- Build: prebuilt `libwasmer` (50 MB shared) from the installer, or a Rust build (cargo, minutes, large). Linking into
  qjsm statically costs about 200 MB. Rust is a new build dependency either way for source builds.
- A WASIX guest forks: in a one-process qjsm that is the engine's job (threads inside the host), which is the
  opposite of the wanted small in-process image.

## Wasmtime

- Docs: supports the final exception-handling proposal (`try_table`, `throw`, `throw_ref`, exnref; C API `exnref.h`,
  `wasmtime_config_wasm_exceptions_set`). A Wasmtime maintainer said in 2025 that the legacy `try` form is not planned.
  So `build/wasi/shish.wasm` as built would not load. Running the downloaded binary was not allowed in this session,
  so this is **not tested**.
- WASI preview1: yes (`wasi.h`: argv, env, stdio, preopens).
- Build: prebuilt `libwasmtime` (27 MB shared, 64 MB static) with a plain C header set; no Rust needed to consume it.

## Options for shish

| Path | What changes | Works with |
| --- | --- | --- |
| A. shish builds with new EH (exnref) | toolchain flag (clang with `-mllvm -wasm-use-legacy-eh=false`, or Binaryen `--translate-to-exnref`, needs a newer Binaryen than the installed v108) | Wasmtime, Wasmer (`--enable-exceptions`), Bun |
| B. shish builds without EH (`-fno-exceptions`) | shish source or flags | all four, wasm3/WAMR included |
| C. WASIX build | none | Wasmer only |

## Recommendation

1. Cheapest and already decided: keep path B for qjsm (native `shish --ast-harness` as a subprocess, Bun for the
   in-process wasm proof). It needs no new engine.
2. If an in-process shish under qjsm is wanted later: bind **Wasmtime** as an optional third `WASM_BACKEND=wasmtime`
   (never the default; wasm3 stays the default for size), and have shish ship a path-A build. Reasons: smallest of the
   two big engines, pure C API, WASI preview1 built in, supports the standardized EH. Wasmer is the pick only if the
   WASIX build is the target, and only after a spike shows the C API can supply WASIX.
3. Before any binding work, two cheap spikes: (a) build shish with new EH and run it with the Wasmtime CLI and
   `wasmer run --enable-exceptions`; (b) check whether the Wasmer C API can instantiate `build/wasix/shish.wasm`.

Not covered: speed comparison, `wasi_unstable` modules, threads, an AOT path.

## Sources

- Wasmtime exception support: <https://cfallin.org/blog/2025/11/06/exceptions/>, <https://docs.wasmtime.dev/c-api/exnref_8h.html>
- legacy `try` not planned: <https://bytecodealliance.github.io/zulip-archive/stream/217117-cranelift/topic/Running.20lua.205.2E1.20wasi.html>
- Wasmer C API: <https://docs.rs/crate/wasmer-c-api/7.4.0>
