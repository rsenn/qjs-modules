# Re-entrant state in the native modules (2026-12-24)

Status: survey and plan, nothing changed. Goal: any number of `JSRuntime`s and `JSContext`s in one process, on one
thread or several. Evidence is marked **tested** (run on 2026-12-24), **read** (taken from the source, not run).

Sources searched: `quickjs-*.c`, `src/*.c`, and the writable symbols (`nm`, types `bBdDC`) of 145 objects of
`build/x86_64-linux-gnu`. `quickjs-gpio.c` is not built there, it was searched as source only.

## What works today

| Setup | State | Evidence |
|---|---|---|
| one runtime, one context | works | ctest |
| one runtime per thread (`os.Worker`) | mostly, not the plain statics of sections 2 and 4 (`wasm`, `method`, glob, async-closure, child-process flag) | read |
| two runtimes on one thread | crashes | tested |
| two contexts in one runtime | second import replaces the prototypes of the first | read |

Most statics are `thread_local`, which separates threads but not runtimes or contexts.

## Tested failures

A C embedder creates runtime A, runs a script, creates runtime B on the same thread, then runs both.

| Script in A, then B | Result |
|---|---|
| `new Blob(['a'])`, then `.slice()` in A | SIGSEGV. Control (B does not import `blob`) passes |
| `immutableClass(P)`, `new C()` | SIGSEGV in `JS_SetConstructor`, B |

`location`, `inspect` and `predicate` did not crash on the same sequence. That does not clear them, their statics are
still overwritten. A `Blob.stream()` probe printed nothing even in A alone and shows nothing either way.

## Inventory

### 1. Prototypes and constructors in `static JSValue` (read, `blob` tested)

`X_proto` / `X_ctor`, overwritten by every module init: archive, arraybuffer-sink, blob, child-process, deep,
directory, gpio, lexer, list, location, magic, mysql, pgsql, pointer, predicate, queue, repeater, serial, sockets,
sqlite, syscallerror, textcode, tree-walker, virtual, and `wasm` (not even `thread_local`).

### 2. Other cached JS values (read)

| Symbol | Where | Note |
|---|---|---|
| `method` in `js_object_tostring()` | `src/utils.c` | not `thread_local`, a function object of the first caller |
| `generator_prototype`, `asyncgenerator_prototype`, `typedarray_prototype` | `src/utils.c` | filled once per thread |
| `inspect_custom_atom(_node)`, `object_tostring` | `quickjs-inspect.c` | atoms belong to one runtime |
| `funcref_atom`, `wasm_errors[]`, `wasm_default_env(_set)` | `quickjs-wasm.c` | not `thread_local` |
| `module_hooks`, `hook_formats`, `jsm_promise` | `src/qjsm.c` | host program |
| `js_pending_signals` | `src/utils.c` | `thread_local` signal bits, not a JS value: decide with the signal question |

### 3. Class registration (read, `cclosure` tested)

- `js_cclosure_class_id` (`src/utils.c`) and `js_connectparams_class_id` (`quickjs-mysql.c`) call `JS_NewClass`
  only while the id is 0, so a second runtime on the thread never registers the class.
- All class ids are `thread_local`. On vanilla QuickJS `JS_NewClassID` counts process-wide, so every new thread
  takes new ids. `JSObject.class_id` is 16 bit and `JS_NewClass1` rejects ids from 65536: a process that keeps
  starting workers runs out, and each runtime's class table grows with the highest id.

### 4. C state that holds a `JSContext` or `JSValue` (read)

| State | Where | Problem |
|---|---|---|
| `js_misc_atexit_functions` | `quickjs-misc.c` | keeps `ctx` past its end, a second init on the thread resets the list |
| `js_misc_glob_errfunc_ctx/_fn` | `quickjs-misc.c` | plain static, two threads in `glob()` overwrite each other |
| `asyncclosure_list` | `src/async-closure.c` | plain static list, unlocked across threads |
| `child_process_handler` vs `child_process_list` | `quickjs-child-process.c`, `src/child-process.c` | one flag per process, one list per thread |
| `wamr_users`, `wamr_slots`, `wamr_symbol_sets` | `src/wamr-backend.c` | process-global engine, unlocked |

### 5. Process facts, keep global

| State | Action |
|---|---|
| `oldtty`, `oldtty_fd` (`quickjs-misc.c`), `atexit` registrations | lock, register once |
| `WSAStartup` flag (`quickjs-sockets.c`) | `pthread_once` equivalent |
| `home[]` (`src/path-sys.c`) | caller buffer or `thread_local` |
| `stdout_isatty`, `width` (inspect), probed built-in class ids and the `offset` cache (`src/utils.c`) | leave |
| `pcg32_global`, `token_seq` (`thread_local`) | leave |
| `alloc_block_list` (`src/debug.c`) | debug allocator, unlocked: lock it if that build is used with threads |
| `js_misc_funcs`, `js_misc_errnoconst` on Cosmopolitan only | tables filled at run time, fill once |
| `src/qjsm.c` globals (`jsm_rt`, `jsm_ctx`, options, `exename`, `js_import_meta_init`) | host program, audit last |

Function lists and `JSClassDef`s show up as writable symbols, being non-`const`. Apart from the Cosmopolitan tables
no run-time write to them was found (read, by grep).

## Design

### Prototypes: use the class prototype, store nothing

`JS_SetClassProto` is already per context. Replace each `X_proto` with `JS_GetClassProto(ctx, X_class_id)`.
It returns a **new reference**, unlike the static, so every use gains a `JS_FreeValue`.

It **asserts** `class_id < rt->class_count` (read), and a process-wide id can be non-zero in a runtime that never
registered it. Every path reachable before the module's init (another module wrapping its class) must first test
`JS_IsRegisteredClass()` and initialise, as `js_location_wrap()` does.

`quickjs-json.c` and `quickjs-xml.c` have no prototype statics, they are the existing pattern
(`js_class_define()`, `js_object_from_target()`).

### Constructors and other values: a context slot

Most `X_ctor` statics are only read inside their init function and become locals. A slot is needed for those read
elsewhere: `deep_iterator_ctor`, `token_ctor`, `pointer_ctor`, `sockaddr_ctor`, the `*error_ctor` of mysql, pgsql
and sqlite, and `location_ctor` (re-exported by a later init). Re-check each when converting.

A slot is a class id used only for its per-context prototype entry, which takes any value, is marked by the
collector and freed with the context (read in `quickjs.c`: `JS_SetClassProto`, `JS_MarkContext`, `JS_FreeContext`).
No engine change, no lookup table.

```c
void    js_slot_set(JSContext*, JSClassID* slot, JSValue v);  /* registers the slot class, takes v */
JSValue js_slot_get(JSContext*, JSClassID* slot);             /* new ref, JS_NULL if unset */
```

`js_slot_get()` must return `JS_NULL` without calling `JS_GetClassProto()` when the slot class is not registered in
this runtime, or it hits the same assert.

A `JS_NULL` slot means this context has not imported the module: initialise it then, as `js_location_wrap()` does
now. Atoms become string values in a slot, or are created per use where the path is cold (`inspect`).

### Class ids: once per process

```c
static JSClassID X_class_id;                      /* not thread_local */
JS_NewClassID(JS_GetRuntime(ctx), &X_class_id);   /* allocates once */
if(!JS_IsRegisteredClass(JS_GetRuntime(ctx), X_class_id))
  JS_NewClass(JS_GetRuntime(ctx), X_class_id, &X_class);
```

**quickjs-ng needs more.** Its counter is per runtime (read, `third_party/quickjs-ng/quickjs.c:4369`), so an id
taken from runtime A can be handed out again in runtime B. Candidate: give our classes preassigned ids in a high
range, one block per module (`JS_NewClassID` keeps a non-zero id). Unverified: check the memory cost of the class
table and the collision rules before choosing it.

### C state

C memory and value references that need teardown go into the opaque of an object held in a slot. Its finalizer gets
only the `JSRuntime`: it may free memory and call `JS_FreeValueRT()`, never call JS. That gives child-process and
async-closure a place per context.

`misc.atexit` runs JS functions, so a finalizer cannot replace it: the list moves into the slot, and the host runs
it explicitly while the context is alive, before `JS_FreeContext()` (see the open questions).

A callback without a user pointer (`glob`) gets a `thread_local` that is saved and restored around the call.

## Steps

Each step ends with the named check green.

| # | Work | Check |
|---|---|---|
| 1 | `tests/two-runtimes.c` under ctest: two runtimes, two contexts, A freed before B, threads; a module list | passes, the list starts with modules that already work |
| 2 | `js_slot_*` in `src/utils.c`, registration guard in `js_class_define()` | unit cases in step 1 |
| 3 | The two registration bugs (`cclosure`, `connectparams`) | `immutableClass` case |
| 4 | Convert section 1 after the json/xml pattern, `blob` first, a few modules per commit | each added to the step 1 list |
| 5 | Section 2: `utils.c`, `inspect`, `wasm` | ASan and valgrind on step 1 |
| 6 | Section 4: atexit, glob, async-closure, child-process, wamr lock | threaded case under TSan |
| 7 | Class ids without `thread_local`, after the quickjs-ng decision | ids do not grow with new threads, ng build |
| 8 | Section 5 and `src/qjsm.c` audit | `nm` check below |
| 9 | Guard: a ctest listing writable symbols against an allow list | new statics fail the build |

## Open questions

- Is one process-wide handler set for `misc.atexit` enough, or must handlers run when their context is freed?
- Should SIGCHLD and other signals be main-thread only, as `os.signal` is?
- The sibling projects (qjs-lws, qjs-ffi, ...) likely share the `static JSValue proto` pattern, not surveyed here.
