# HANDOFF

## Session 2026-12-24

### Done, committed and pushed (main = origin/main at abbaf71e)

| Commit | What |
|---|---|
| e05aefc3 | `utilities/extract-c.js` browse restores the tty on `q` and `^C` (`misc.ttySetRaw`, not `os`) |
| ce74cc62 | `BUGS`: `extract-c-browse-signal-leaves-tty-raw` (SIGTERM/SIGHUP still leave it raw) |
| 2a813673 | `lib/lexer/ecmascript.js`: non-ascii identifiers and whitespace, `truex`/`if$` one identifier |
| abbaf71e | `doc/reentrant-state.md`: static state survey and plan, `TODO.md` entry |

### Next: re-entrant native modules

Read `doc/reentrant-state.md`. Nothing is implemented. Start with step 1, `tests/two-runtimes.c` under ctest.

- quickjs-ng counts class ids per runtime: decide before step 7 (preassigned high ids is an unverified idea)
- open: must `misc.atexit` handlers run per context (host calls them before `JS_FreeContext`)?
- sibling projects (qjs-lws, qjs-ffi, ...) not surveyed

### Not done

- Installed 2026-12-24: qjsm (from the superbuild `~/Sources/quickjs/build/x86_64-linux-gnu`), `util.js`;
  `extract-c.js` and the lexer were already current.
- `TODO.md` "lib/lang" section lists the open `extract-c.js` items; its 2026-10-18 note that `test-extract-c`
  fails looks outdated (it passes).
- U+2028/U+2029 still do not end a `//` comment in the ECMAScript lexer (not recorded elsewhere).

### Later: committed and pushed

`qjsm` interactive mode on SIGUSR2 and the `--help` fix, plus a `BUGS` entry for `resolve-imports.js`.
After it: 24 of 296 ctest cases fail (completion, repl-paste, terminal-*, path-win32, resolve-imports),
the same set as before.

### Working tree, do not commit unasked (HANDOFF.md included)

`HANDOFF.md`, `make-errors.txt`, `mingw64-errors.txt`, `msys-mingw-errors.txt`,
`third_party/quickjs*/` (untracked).

In `~/Sources/rsenn`: this session added a `os.ttySetRaw` note to `skills/quickjs-scripting/SKILL.md` and its
`ChangeLog`, uncommitted. That repo has other uncommitted changes too.

### Two-runtime reproducer (seed for step 1)

```c
/* cc two-rt.c -I/usr/local/include/quickjs -L/usr/local/lib/x86_64-linux-gnu -lquickjs -lm -ldl -lpthread
 * usage: two-rt SCRIPT_A SCRIPT_B SCRIPT_A2 */
#include <quickjs.h>
#include <quickjs-libc.h>
#include <stdio.h>
#include <string.h>

static void
run(JSContext* ctx, const char* src) {
  JSValue v = JS_Eval(ctx, src, strlen(src), "t.mjs", JS_EVAL_TYPE_MODULE);
  if(JS_IsException(v))
    js_std_dump_error(ctx);
  JS_FreeValue(ctx, v);
  js_std_loop(ctx);
}

static JSContext*
make(JSRuntime** rt) {
  *rt = JS_NewRuntime();
  js_std_init_handlers(*rt);
  JS_SetModuleLoaderFunc2(*rt, 0, js_module_loader, js_module_check_attributes, 0);
  JSContext* ctx = JS_NewContext(*rt);
  js_std_add_helpers(ctx, 0, 0);
  return ctx;
}

int
main(int argc, char** argv) {
  JSRuntime *ra, *rb;
  JSContext *a = make(&ra), *b;
  setbuf(stdout, 0);
  run(a, argv[1]);
  printf("-- runtime A ok, starting B\n");
  b = make(&rb);
  run(b, argv[2]);
  printf("-- runtime B done, back to A\n");
  run(a, argv[3]);
  printf("-- done\n");
  return 0;
}
```

Crashing arguments, with `B=$PWD/build/x86_64-linux-gnu` (run with `ulimit -c 0` and a timeout):

```sh
M="import {Blob} from '$B/blob.so';"
C="$M const x = new Blob(['a']).slice(); print(Object.getPrototypeOf(x) === Blob.prototype, typeof x.text);"
./two-rt "$M new Blob(['a']);" "$M new Blob(['b']);" "$C"

S="import {immutableClass} from '$B/misc.so'; class P {}; new (immutableClass(P))();"
./two-rt "$S" "$S" "1;"
```
