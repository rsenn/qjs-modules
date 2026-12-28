/* utilities/extract-structs.js: declarations and binding tables. */
import { readFileSync, unlinkSync, writeFileSync } from 'fs';
import { getpid, open, O_WRONLY, O_CREAT, O_TRUNC, exec, close } from 'os';
import { resolve, dirname, join } from 'path';
import { getenv } from 'std';
import { assert, eq, tests } from '../../lib/tinytest.js';

const script = resolve(dirname(scriptArgs[0]), '../../utilities/extract-structs.js');
const tmp = join(getenv('TMPDIR') || '/tmp', `extract-structs-${getpid()}`);
const source = tmp + '.c',
  log = tmp + '.log',
  out = tmp + '.out';

const SOURCE = `#include <quickjs.h>

struct point {
  int x, y; /* } */
};

typedef struct point Point;

typedef int (*cb)(void);

struct point* point_new(void) {
  return 0;
}

static const JSCFunctionListEntry js_point_funcs[] = {
    JS_CFUNC_DEF("norm", 0, js_point_norm),
#ifdef X
    JS_CGETSET_MAGIC_DEF("x", js_point_get, js_point_set, 0),
#endif
};

static int js_point_init(JSContext* ctx) {
  JS_NewClass(JS_GetRuntime(ctx), js_point_class_id, &js_point_class);
  point_ctor = JS_NewCFunction2(ctx, js_point_constructor, "Point", 1, JS_CFUNC_constructor, 0);
  point_proto = JS_NewObject(ctx);
  JS_SetPropertyFunctionList(ctx, point_proto, js_point_funcs, countof(js_point_funcs));
  JS_SetClassProto(ctx, js_point_class_id, point_proto);
}
`;

const DECLARATIONS = `struct point {
  int x, y; /* } */
};

typedef struct point Point;

typedef int (*cb)(void);

`;

/* runs the script with -o, returns what it wrote there */
function run(...args) {
  const fd = open(log, O_WRONLY | O_CREAT | O_TRUNC, 0o644);

  eq(exec([process.execPath, script, '-o', out, ...args, source], { stdout: fd, block: true }), 0);
  close(fd);
  return readFileSync(out, 'utf-8');
}

writeFileSync(source, SOURCE);

tests({
  'prints struct and typedef declarations only'() {
    eq(run(), DECLARATIONS);
    assert(!readFileSync(log, 'utf-8').includes('cFuncListObjects'));
  },
  '-c adds the binding tables as JSON'() {
    const text = run('-c');

    assert(text.startsWith(DECLARATIONS), text);

    const [[[name, location], entries]] = JSON.parse(text.slice(DECLARATIONS.length));

    eq(name, 'js_point_funcs');
    assert(location.endsWith('.c:15:14'), location);
    eq(entries.map(e => e.slice(0, 2).join(' ')).join(), 'JS_CFUNC_DEF "norm",JS_CGETSET_MAGIC_DEF "x"');

    const objects = readFileSync(log, 'utf-8');

    for(const key of ['js_point_class_id', 'point_ctor', 'point_proto', 'js_point_funcs']) assert(objects.includes(key + ':'), key);
  },
  '-S leaves out the declarations'() {
    assert(run('-S', '-c').startsWith('['));

    for(const file of [source, log, out]) unlinkSync(file);
  },
});
