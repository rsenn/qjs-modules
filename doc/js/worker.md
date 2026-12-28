# worker

Source: `lib/worker.js`, `lib/worker-entry.js`, `lib/node/worker_threads.js` — `Worker`, `MessageEvent`, `ErrorEvent` and `CloseEvent` are also
globals after `import 'globals'` (qjsm only)

`Worker` as in the browser and Bun, on top of QuickJS `os.Worker` (which is not an EventTarget).
In a build without threads (WASI) the module loads and `new Worker()` throws a `TypeError`.

```js
// main.js
const w = new Worker('./task.js');        // relative path: resolved against the cwd
w.addEventListener('message', e => console.log(e.data));
w.onclose = e => console.log('exit code', e.code);
w.postMessage({ seen: new Set([1, 2]) });

// task.js: the browser/Bun worker scope
self.onmessage = e => {
  postMessage({ echo: e.data });
  if(e.data.stop) process.exit(3);   // or close()
};
```

| Export | Description |
| --- | --- |
| `Worker` | extends `EventTarget`; `postMessage()`, `terminate()`, `ref()`, `unref()`, `name`, `threadId` (1, 2, ... in creation order), handlers `onopen`, `onmessage`, `onmessageerror`, `onerror`, `onclose` |
| `MessageEvent`, `ErrorEvent`, `CloseEvent` | event classes, with `data`, `message`/`error`, `code`/`reason` |
| `encodeMessage`, `decodeMessage` | internal: [structured-data](structured-data.md) as used by both sides |

A specifier may also be a `blob:` URL from `URL.createObjectURL(blob)`: the bytes go to a temp file
(`$TMPDIR/.qjs-worker-<pid>-<threadId>.mjs`, `.ts` when the blob type contains `typescript` or the `File` is named
`*.ts`), removed once the module loaded; an unknown or revoked URL fires `error`, then `close` with code 1.

Options: `name`, `workerData` (what `worker_threads.workerData` returns), `preload` (string or array of modules
loaded in the worker, in order, before the worker module; relative paths against the cwd). A path may be absolute,
relative to the cwd, a `file:` URL or a `URL`; `.ts` and `.mts` worker and preload modules load through the
TypeScript loader (needs node 22.13+ in `PATH`, see `lib/loaders/typescript.js`).

`process.on('worker', fn)` is called with every new `Worker`, before the constructor returns. `Bun.isMainThread` is
`false` inside a worker. `ref()` and `unref()` (and the `ref: false` option) are accepted but only record a flag:
`os.Worker` keeps the loop alive while its message handler is set and the engine has no way to unref it, so an
unref'd worker still keeps the process running until `terminate()`.

The `on<type>` properties run in registration order among the listeners (set `onmessage` first and it runs
first); while an event is dispatched the getter reports `null`, so a handler that reads `w.onmessage` sees that.

Events: `open` (Bun; fires once the worker module has loaded), `message`, `messageerror` (`postMessage` could not
clone), `error`, `close` (`code` is the worker's `process.exit(code)`, else 0).

## Worker side

The worker module runs behind `lib/worker-entry.js`, which loads the `node` loader hook and `globals`, then provides:

| Global | Behaviour |
| --- | --- |
| `self` | `globalThis` |
| `postMessage(data)` | message event on the parent `Worker` |
| `onmessage`, `onmessageerror`, `addEventListener`, `removeEventListener`, `dispatchEvent` | the worker scope's `EventTarget` |
| `close()`, `process.exit(code)` | end the worker; `code` reaches `close` on the parent |
| `name` | the `name` option |

Messages posted before the module finished loading (including a top-level `await`) are queued and delivered after it.
An exception thrown while the module loads fires `error`, then `close` with code 1.

## What can be sent

Messages, `workerData` and environment data are cloned by [structured-data](structured-data.md): cycles, `Map`,
`Set`, errors, `URL`, `Blob`, `File` and `SharedArrayBuffer` among the rest. `postMessage()` of a value that cannot be
cloned (a function, a `Promise`, ...) fires `messageerror` on the parent `Worker` and throws `DataCloneError` inside the
worker; a value the receiving side cannot rebuild fires `error`.

A custom class crosses after the receiving side has called `register()`, on the parent before the message arrives, in
the worker in the worker module or a `preload`. For `workerData` and environment data it has to be a `preload`.

## node:worker_threads

`isMainThread`, `threadId` (0 on the main thread), `workerData`, `parentPort` (`on('message', data)`, `postMessage`,
`close`, `addEventListener`), `setEnvironmentData`, `getEnvironmentData`. The environment data of the creating thread
is copied into a Worker when it starts (a key set to `undefined` is removed). Not provided: `Worker` (the global
`Worker` is a Web Worker, not an EventEmitter), `MessageChannel`, `resourceLimits`, `SHARE_ENV`.

A message that finds no `message` handler once the module has loaded is dropped, as in Bun; install the handler
before the first `await` of the module.

## Limits

- `terminate()` only detaches (no more events, the process may exit); the thread cannot be killed.
  A worker that ends by itself without `close()`/`process.exit()` gives no `close`.
- no transfer list, no `MessageChannel`/`MessagePort`, `MessageEvent.ports` is empty
- an exception thrown later in a callback is not reported to the parent
- constructor options other than `name`, `workerData`, `preload` and `ref` (`type`, `smol`, ...) are ignored; `blob:` URLs are not accepted in `preload`
- `.tsx` and `.jsx` workers are not loaded (the TypeScript loader strips types only)
- `process.exit()` in a worker throws an internal exception to stop the running code, so a `try/catch` around it can swallow it
