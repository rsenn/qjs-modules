/* lib/worker.js: Worker is an EventTarget over os.Worker (qjsm only) */
import '../../lib/globals.js';
import { resolveObjectURL } from 'url';
import { existsSync } from 'fs';
import { relative } from 'path';
import { File } from 'file';
import { setEnvironmentData } from 'node:worker_threads';
import { assert, eq, tests } from '../../lib/tinytest.js';
import { Point } from '../fixtures/worker-point.js';

const fixture = import.meta.filename.replace(/unittests\/[^/]*$/, 'fixtures/worker-echo.js');
const fx = name => import.meta.filename.replace(/unittests\/[^/]*$/, 'fixtures/' + name);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const once = (target, type) => new Promise(resolve => target.addEventListener(type, resolve, { once: true }));

tests({
  'a Worker is an EventTarget with event handler properties'() {
    const w = new Worker(fixture);

    assert(w instanceof EventTarget);
    eq(String(w), '[object Worker]');
    eq(w.onmessage, null);
    w.onmessage = () => {};
    eq(typeof w.onmessage, 'function');
    w.terminate();
  },
  async 'open fires once the module has loaded, messages reach listeners and onmessage'() {
    const w = new Worker(fixture, { name: 'w1' }), seen = [];

    w.onmessage = e => seen.push(['on', e.data.echo.n]);
    w.addEventListener('message', e => seen.push(['ev', e.data.echo.n, e.target === w, e instanceof MessageEvent]));
    await once(w, 'open');
    w.postMessage({ n: 1 });
    const e = await once(w, 'message');
    eq(JSON.stringify(seen.sort()), '[["ev",1,true,true],["on",1]]');
    assert(e.data.isSelf);
    eq(e.data.name, 'w1');
    w.postMessage({ bye: true });
    await once(w, 'close');
  },
  async 'close() in the worker fires close with code 0'() {
    const w = new Worker(fixture);

    w.postMessage({ bye: true });
    const e = await once(w, 'close');
    eq(e.code, 0);
    assert(e instanceof CloseEvent);
  },
  async 'process.exit(code) in the worker ends it and sets close.code'() {
    const w = new Worker(fixture);

    w.postMessage({ code: 7 });
    eq((await once(w, 'close')).code, 7);
  },
  async 'messages sent before the module finished loading are queued'() {
    const w = new Worker(import.meta.filename.replace(/unittests\/[^/]*$/, 'fixtures/worker-late.js'));

    w.postMessage('a');
    w.postMessage('b');
    const got = [];
    w.onmessage = e => got.push(e.data);
    await once(w, 'open');
    await new Promise(r => setTimeout(r, 50));
    eq(JSON.stringify(got), '["late:a","late:b"]');
    w.terminate();
  },
  async 'Map, Set and nested containers survive postMessage'() {
    const w = new Worker(fixture);
    const msg = { m: new Map([[1, new Set([2, 3])], ['k', { a: [new Map()] }]]), plain: [1, { x: 2 }], '@@worker-clone': 'Map' };

    w.postMessage(msg);
    const { echo } = (await once(w, 'message')).data;
    assert(echo.m instanceof Map);
    assert(echo.m.get(1) instanceof Set);
    eq(JSON.stringify([...echo.m.get(1)]), '[2,3]');
    assert(echo.m.get('k').a[0] instanceof Map);
    eq(JSON.stringify(echo.plain), '[1,{"x":2}]');
    eq(echo['@@worker-clone'], 'Map');
    w.terminate();
  },
  async 'registered classes, cycles, Blob, URL and RegExp cross in both directions'() {
    setEnvironmentData('point', new Point(3));

    const w = new Worker(fx('worker-codec.js'), { workerData: { p: new Point(2) }, preload: fx('worker-point.js') });
    const map = new Map();

    setEnvironmentData('point', undefined);
    map.set('self', map);
    w.postMessage({ point: new Point(1), map, blob: new Blob(['b']), url: new URL('http://x/y'), regexp: /a/g });

    const { data } = await once(w, 'message');

    assert(data.point instanceof Point);
    eq(data.point.x, 2);
    eq(JSON.stringify(data.seen), '[true,true,true,true,"b","http://x/y","/a/g",2,3]');
    w.terminate();
  },
  async 'postMessage() of what cannot be cloned fires messageerror'() {
    const w = new Worker(fixture), failed = once(w, 'messageerror');

    w.postMessage({ f: () => 1 });
    await failed;
    w.terminate();
  },
  async 'an exception while the module loads fires error then close(1)'() {
    const w = new Worker(import.meta.filename.replace(/unittests\/[^/]*$/, 'fixtures/worker-throw.js')), log = [];

    w.onerror = e => log.push('error:' + e.message);
    w.onclose = e => log.push('close:' + e.code);
    await new Promise(r => setTimeout(r, 200));
    eq(JSON.stringify(log), '["error:boom","close:1"]');
  },
  async 'terminate() stops events and fires close once'() {
    const w = new Worker(fixture);
    let n = 0, closed = 0;

    w.onmessage = () => n++;
    w.onclose = () => closed++;
    w.terminate();
    w.terminate();
    w.postMessage({ n: 1 });
    await new Promise(r => setTimeout(r, 50));
    eq(n, 0);
    eq(closed, 1);
  },
  async 'a missing module fires error then close'() {
    const w = new Worker('./does-not-exist.js'), log = [];

    w.onerror = e => log.push(e.type + ':' + (e instanceof ErrorEvent));
    w.onclose = e => log.push(e.type + ':' + e.code);
    await new Promise(r => setTimeout(r, 50));
    eq(JSON.stringify(log), '["error:true","close:1"]');
  },
  'a missing argument throws TypeError'() {
    let err;

    try { new Worker(); } catch(e) { err = e; }
    assert(err instanceof TypeError);
  },

  /* #21: on<type> runs in registration order among the listeners, and once per event */
  async 'an on<type> handler runs in registration order among the listeners'() {
    const w1 = new Worker(fixture), a = [];

    w1.onmessage = () => a.push('prop');
    w1.addEventListener('message', () => a.push('ev'));
    w1.postMessage({ n: 1 });
    await once(w1, 'message');
    w1.terminate();

    const w2 = new Worker(fixture), b = [];

    w2.addEventListener('message', () => b.push('ev'));
    w2.onmessage = () => b.push('prop');
    w2.onmessage = () => b.push('prop2');
    w2.postMessage({ n: 1 });
    await once(w2, 'message');
    w2.terminate();

    eq(JSON.stringify(a), '["prop","ev"]');
    eq(JSON.stringify(b), '["ev","prop2"]');
  },
  async 'an on<type> handler is visible through the property and can be cleared'() {
    const w = new Worker(fixture), f = () => {}, a = [];

    w.onmessage = f;
    assert(w.onmessage === f);
    w.onmessage = e => a.push(1);
    w.onmessage = null;
    eq(w.onmessage, null);
    w.postMessage({ n: 1 });
    await once(w, 'message');
    eq(a.length, 0);
    w.terminate();
  },

  /* #2: threadId counts up from 1 in creation order, and the worker sees the same id */
  async 'threadId increases per Worker and matches the worker side'() {
    const w1 = new Worker(fx('worker-info.js')), w2 = new Worker(fx('worker-info.js'));
    const [i1, i2] = await Promise.all([once(w1, 'message'), once(w2, 'message')]);

    assert(w1.threadId >= 1);
    eq(w2.threadId, w1.threadId + 1);
    eq(i1.data.threadId, w1.threadId);
    eq(i2.data.threadId, w2.threadId);
    eq(i1.data.isMainThread, false);
    eq(i1.data.port, 'object');
    w1.terminate();
    w2.terminate();
  },
  async 'parentPort of node:worker_threads posts and receives'() {
    const w = new Worker(fx('worker-info.js'));

    await once(w, 'message');
    w.postMessage('hi');
    eq(JSON.stringify((await once(w, 'message')).data), '{"viaPort":"hi"}');
    w.terminate();
  },

  /* #3: preload modules run in order before the worker module */
  async 'preload (array and string) runs before the worker module, in order'() {
    const w1 = new Worker(fx('worker-info.js'), { preload: [fx('worker-pre-a.js'), fx('worker-pre-b.js')] });
    const w2 = new Worker(fx('worker-info.js'), { preload: fx('worker-pre-a.js') });
    const none = new Worker(fx('worker-info.js'));
    const [a, b, c] = (await Promise.all([once(w1, 'message'), once(w2, 'message'), once(none, 'message')])).map(e => e.data.pre);

    eq(JSON.stringify(a), '["a","b"]');
    eq(JSON.stringify(b), '["a"]');
    eq(c, null);
    [w1, w2, none].forEach(w => w.terminate());
  },
  async 'a preload that does not exist fires error then close(1)'() {
    const w = new Worker(fx('worker-info.js'), { preload: './no-such-preload.js' }), log = [];

    w.onerror = e => log.push('error');
    w.onclose = e => log.push('close:' + e.code);
    await sleep(300);
    eq(JSON.stringify(log), '["error","close:1"]');
  },

  /* #8: environment data is copied into a new Worker when it starts */
  async 'setEnvironmentData reaches the worker, undefined removes a key'() {
    setEnvironmentData('k', { a: new Map([[1, 2]]) });
    setEnvironmentData('gone', 1);
    setEnvironmentData('gone', undefined);

    const w = new Worker(fx('worker-info.js'), { workerData: { x: new Set([1]) } });
    const { data } = await once(w, 'message');

    eq(data.env, true);
    eq(data.gone, null);
    assert(data.workerData.x instanceof Set);
    w.terminate();
  },

  /* #5: the path forms a Worker accepts: relative to the cwd, file: URL, absolute, TypeScript */
  async 'a specifier can be absolute, relative to the cwd, a file: URL or a URL object'() {
    const abs = fx('worker-info.js'), rel = relative(process.cwd(), abs);
    const forms = [abs, rel.startsWith('.') ? rel : './' + rel, 'file://' + abs, new URL('file://' + abs)];

    for(const form of forms) {
      const w = new Worker(form);

      eq((await once(w, 'message')).data.isMainThread, false);
      w.terminate();
    }
  },
  async 'a TypeScript worker module loads'() {
    const w = new Worker(fx('worker-ts.ts'));

    eq((await once(w, 'message')).data, 42);
    w.terminate();
  },

  /* #9: a message that finds no handler is dropped, as in Bun */
  async 'a message that finds no handler is dropped, a later one is delivered'() {
    const w = new Worker(fx('worker-nohandler.js')), got = [];

    w.onmessage = e => got.push(e.data);
    w.postMessage('early');
    await once(w, 'open');
    await sleep(300);
    w.postMessage('late');
    await sleep(100);
    eq(JSON.stringify(got), '["got:late"]');
    w.terminate();
  },

  /* #1: ref() and unref() exist and are flag only: the engine cannot let the process exit */
  async 'ref(), unref() and the ref option are accepted and delivery continues'() {
    const w = new Worker(fixture, { ref: false });

    eq(typeof w.ref, 'function');
    eq(typeof w.unref, 'function');
    eq(w.unref(), undefined);
    eq(w.ref(), undefined);
    w.unref();
    w.postMessage({ n: 1 });
    eq((await once(w, 'message')).data.echo.n, 1);
    w.terminate();
  },

  /* #7: process emits 'worker' with each new Worker, before the constructor returns */
  async 'process.on(worker) is called with the new Worker'() {
    const seen = [], listener = w => seen.push([w, w.threadId]);

    process.on('worker', listener);

    const w1 = new Worker(fixture), w2 = new Worker('./does-not-exist.js');

    process.off('worker', listener);
    new Worker(fixture).terminate();
    eq(seen.length, 2);
    assert(seen[0][0] === w1);
    assert(seen[1][0] === w2);
    eq(seen[1][1], seen[0][1] + 1);
    w1.terminate();
  },

  /* #12: Bun.isMainThread is true on the main thread and false inside a Worker */
  async 'Bun.isMainThread is true here and false in a worker'() {
    const w = new Worker(fx('worker-info.js'));

    eq(globalThis.Bun?.isMainThread, true);
    eq((await once(w, 'message')).data.bunMain, false);
    w.terminate();
  },

  /* #4: blob: specifiers, from URL.createObjectURL() */
  'URL.createObjectURL registers a Blob until revokeObjectURL'() {
    const blob = new Blob(['1']), url = URL.createObjectURL(blob);

    assert(/^blob:null\/[0-9a-f-]{36}$/.test(url), url);
    assert(resolveObjectURL(url) === blob);
    URL.revokeObjectURL(url);
    eq(resolveObjectURL(url), undefined);

    let err;

    try { URL.createObjectURL({}); } catch(e) { err = e; }
    assert(err instanceof TypeError);
  },
  async 'a Worker runs a blob: URL, as a module, and removes its temp file'() {
    const code = "postMessage({ sum: [1, 2, 3].reduce((a, b) => a + b), isMain: self.name });";
    const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
    const w = new Worker(url, { name: 'blobby' });
    const temp = `${process.env.TMPDIR || '/tmp'}/.qjs-worker-${process.pid}-${w.threadId}.mjs`;
    const { data } = await once(w, 'message');

    eq(data.sum, 6);
    await once(w, 'open');
    assert(!existsSync(temp), 'temp file removed');
    w.terminate();
  },
  async 'a blob: URL of a File named .ts is loaded as TypeScript'() {
    const url = URL.createObjectURL(new File(['const n: number = 6; postMessage(n * 7);'], 'w.ts'));
    const w = new Worker(url);

    eq((await once(w, 'message')).data, 42);
    w.terminate();
  },
  async 'an unknown or revoked blob: URL fires error then close(1)'() {
    const url = URL.createObjectURL(new Blob(['1'])), log = [];

    URL.revokeObjectURL(url);

    const w = new Worker(url);

    w.onerror = e => log.push('error');
    w.onclose = e => log.push('close:' + e.code);
    await sleep(100);
    eq(JSON.stringify(log), '["error","close:1"]');
  },
});
