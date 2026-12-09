/* worker.js: Worker, the Web/Bun Worker class over QuickJS os.Worker.
 *
 * ```js
 * const w = new Worker('./task.js');            // module path, relative to the caller's cwd
 * w.addEventListener('message', e => log(e.data));
 * w.onerror = e => log(e.message);
 * w.postMessage({ n: 1 });
 * w.terminate();
 * ```
 *
 * | member                        | behaviour                                          |
 * | ----------------------------- | -------------------------------------------------- |
 * | extends EventTarget           | addEventListener, removeEventListener, dispatch    |
 * | onmessage, onerror, onopen,   | event handler properties                           |
 * | onmessageerror, onclose       |                                                    |
 * | postMessage(msg)              | cloned, Map and Set too (no transfer list)         |
 * | terminate()                   | detaches: no more events, process may exit         |
 * | events                        | open (Bun), message, messageerror, error, close    |
 * | close.code                    | the worker's process.exit(code), else 0            |
 * | threadId                      | 1, 2, ... in creation order, as in Bun             |
 * | options                       | name, workerData, preload (string or array), ref   |
 * | specifier                     | path, file: URL, URL, or a blob: URL of            |
 * |                               | URL.createObjectURL() (a File named x.ts is TS)    |
 * | ref(), unref()                | accepted, flag only (the engine cannot unref)      |
 * | process.on('worker', fn)      | called with each new Worker                        |
 *
 * worker side: the module runs behind lib/worker-entry.js, which gives it the
 * browser/Bun scope: self, postMessage, onmessage, addEventListener, close(),
 * process.exit(code); messages posted before the module finished loading are
 * queued, Map and Set are cloned by a tagged encoder (encodeMessage).
 *
 * limits of os.Worker: the thread cannot be killed, so terminate() only detaches
 * the handle, and unref() cannot let the process exit; options other than name,
 * workerData, preload and ref are ignored; an exception
 * thrown while the worker module loads is reported as error, one thrown later
 * in a callback is not.
 */
import * as os from 'os';
import { EventTarget } from 'events';
import { URL, resolveObjectURL } from 'url';
import { existsSync, unlinkSync, writeFileSync } from 'fs';
import { isAbsolute, resolve } from 'path';
import { environmentEntries } from 'node/worker_threads';

const MARK = '@@worker-clone';

const dataCloneError = message => Object.assign(new Error(message), { name: 'DataCloneError', code: 25 });

/* does v hold a Map, a Set or an object with the MARK key (which needs escaping)? */
const special = (v, seen = new Set()) => {
  if(typeof v != 'object' || v === null || seen.has(v)) return false;
  if(v instanceof Map || v instanceof Set) return true;

  const proto = Object.getPrototypeOf(v);

  if(!Array.isArray(v) && proto !== Object.prototype && proto !== null) return false;
  if(MARK in v) return true;

  seen.add(v);
  for(const k of Object.keys(v)) if(special(v[k], seen)) return true;
  return false;
};

/* encodeMessage(value): { x, d }, d is value with Map and Set turned into tagged plain data
 * (x tells decodeMessage whether to walk d); only arrays and plain objects are rebuilt,
 * everything else is left to the os.Worker clone. throws DataCloneError on a cycle that
 * contains a Map or Set. */
export function encodeMessage(value) {
  if(!special(value)) return { x: false, d: value };

  const path = new Set();
  const enc = v => {
    if(typeof v != 'object' || v === null) return v;

    const isMap = v instanceof Map, isSet = v instanceof Set, proto = Object.getPrototypeOf(v);

    if(!isMap && !isSet && !Array.isArray(v) && proto !== Object.prototype && proto !== null) return v;
    if(path.has(v)) throw dataCloneError('Cannot clone a cyclic Map or Set');

    path.add(v);

    let r;

    if(isMap) r = { [MARK]: 'Map', e: [...v].map(([k, x]) => [enc(k), enc(x)]) };
    else if(isSet) r = { [MARK]: 'Set', e: [...v].map(enc) };
    else if(Array.isArray(v)) r = v.map(enc);
    else {
      r = {};
      for(const k of Object.keys(v)) r[k] = enc(v[k]);
      if(MARK in v) r = { [MARK]: 'Object', o: r };
    }

    path.delete(v);
    return r;
  };

  return { x: true, d: enc(value) };
}

/* decodeMessage({ x, d }): the inverse of encodeMessage, in place on the received copy */
export function decodeMessage({ x, d }) {
  if(!x) return d;

  const dec = v => {
    if(typeof v != 'object' || v === null) return v;

    if(Array.isArray(v)) {
      for(let i = 0; i < v.length; i++) v[i] = dec(v[i]);
      return v;
    }

    const proto = Object.getPrototypeOf(v);

    if(proto !== Object.prototype && proto !== null) return v;

    switch(v[MARK]) {
      case 'Map': return new Map(v.e.map(([k, x]) => [dec(k), dec(x)]));
      case 'Set': return new Set(v.e.map(dec));
      case 'Object': {
        const o = v.o;

        for(const k of Object.keys(o)) o[k] = dec(o[k]);
        return o;
      }
    }

    for(const k of Object.keys(v)) v[k] = dec(v[k]);
    return v;
  };

  return dec(d);
}

const kWorker = Symbol('worker');
const kState = Symbol('state');
const EVENTS = ['open', 'message', 'messageerror', 'error', 'close'];

class WorkerEvent {
  #type;
  #defaultPrevented = false;

  constructor(type, init = {}) {
    this.#type = String(type);
    this.cancelable = !!init.cancelable;
    this.target = null;
    this.timeStamp = Date.now();
  }

  get type() {
    return this.#type;
  }

  get defaultPrevented() {
    return this.#defaultPrevented;
  }

  preventDefault() {
    if(this.cancelable) this.#defaultPrevented = true;
  }

  stopPropagation() {}
  stopImmediatePropagation() {}
}

export class MessageEvent extends WorkerEvent {
  constructor(type, { data = null, origin = '', lastEventId = '', source = null, ports = [], ...init } = {}) {
    super(type, init);
    Object.assign(this, { data, origin, lastEventId, source, ports });
  }
}

export class ErrorEvent extends WorkerEvent {
  constructor(type, { message = '', filename = '', lineno = 0, colno = 0, error = null, ...init } = {}) {
    super(type, init);
    Object.assign(this, { message, filename, lineno, colno, error });
  }
}

export class CloseEvent extends WorkerEvent {
  constructor(type, { wasClean = false, code = 0, reason = '', ...init } = {}) {
    super(type, init);
    Object.assign(this, { wasClean, code, reason });
  }
}

const dispatch = (worker, event) => {
  if(worker[kState].terminated && event.type != 'close') return;

  worker.dispatchEvent(event);
};

/* a script path, or a file: URL: relative to the cwd (os.Worker would use lib/), as in Bun */
const specifierPath = specifier => {
  const url = specifier instanceof URL ? specifier.href : String(specifier);
  const file = url.startsWith('file://') ? decodeURIComponent(url.slice(7)) : url;

  return [file, /^(\.\.?\/|[^/:]+\.[cm]?[jt]sx?$)/.test(file) ? resolve(file) : file];
};

let nextThreadId = 1;

/* the bytes of a blob: URL in a temp file the worker can import; undefined for an unknown URL */
const blobFile = (url, threadId) => {
  const blob = resolveObjectURL(url);

  if(!blob) return;

  const parts = blob[Symbol.for('qjs.blob.segments')]();
  const bytes = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));

  parts.reduce((at, p) => (bytes.set(p, at), at + p.byteLength), 0);

  const typescript = /typescript/.test(blob.type ?? '') || /\.m?ts$/.test(blob.name ?? '');
  const path = `${globalThis.process?.env?.TMPDIR || '/tmp'}/.qjs-worker-${globalThis.process?.pid ?? 0}-${threadId}${typescript ? '.ts' : '.mjs'}`;

  writeFileSync(path, bytes);
  return path;
};

const removeTemp = state => {
  if(!state.temp) return;

  try {
    unlinkSync(state.temp);
  } catch(error) {}

  state.temp = null;
};

export class Worker extends EventTarget {
  constructor(specifier, options = {}) {
    if(arguments.length == 0) throw new TypeError("Failed to construct 'Worker': 1 argument required, but only 0 present.");

    super();

    const [file, specified] = specifierPath(specifier);
    const preload = [options?.preload ?? []].flat().map(p => specifierPath(p)[1]);
    const state = { terminated: false, dispatching: false, name: options?.name ?? '', threadId: nextThreadId++, temp: null };
    let path = specified;

    if(path.startsWith('blob:') && (state.temp = blobFile(path, state.threadId))) path = state.temp;

    Object.defineProperty(this, kState, { value: state });

    /* an on<type> handler is a listener added when it is first set, so it runs in
     * registration order among the listeners; EventTarget would run it last, so the
     * getter hides it from that fallback while an event is dispatched */
    for(const type of EVENTS) {
      let handler = null,
        wired = false;

      Object.defineProperty(this, 'on' + type, {
        configurable: true,
        enumerable: true,
        get: () => (state.dispatching ? null : handler),
        set: v => {
          handler = typeof v == 'function' ? v : null;

          if(handler && !wired) {
            wired = true;
            this.addEventListener(type, function(event) {
              handler?.call(this, event);
            });
          }
        },
      });
    }

    let inner;

    if(path.startsWith('blob:') || (isAbsolute(path) && !existsSync(path))) {
      const error = new Error(`Cannot find module '${file}'`);

      Object.defineProperty(this, kWorker, { value: { postMessage() {}, set onmessage(v) {} } });
      state.terminated = true;
      queueMicrotask(() => {
        this.dispatchEvent(new ErrorEvent('error', { message: error.message, error }));
        this.dispatchEvent(new CloseEvent('close', { code: 1 }));
      });
      globalThis.process?.emit?.('worker', this);
      return;
    }

    try {
      inner = new os.Worker('worker-entry');
    } catch(error) {
      throw new SyntaxError(`Failed to construct 'Worker': ${error?.message ?? error}`);
    }

    Object.defineProperty(this, kWorker, { value: inner });

    /* envelopes from worker-entry: open, msg { x, d }, error { message, stack }, exit { code } */
    inner.onmessage = ({ data: m }) => {
      try {
        switch(m.t) {
          case 'open':
            removeTemp(state);
            return dispatch(this, new WorkerEvent('open'));
          case 'msg': return dispatch(this, new MessageEvent('message', { data: decodeMessage(m) }));
          case 'error': {
            const error = Object.assign(new Error(m.message), { stack: m.stack });

            removeTemp(state);
            return dispatch(this, new ErrorEvent('error', { message: m.message, error }));
          }
          case 'exit': return this.#finish(m.code);
        }
      } catch(error) {
        dispatch(this, new ErrorEvent('error', { message: String(error?.message ?? error), error }));
      }
    };

    inner.postMessage({
      t: 'init',
      path,
      preload,
      name: state.name,
      threadId: state.threadId,
      workerData: encodeMessage(options?.workerData),
      environment: encodeMessage(environmentEntries()),
    });

    /* Bun: ref: false is unref() */
    state.ref = options?.ref !== false;

    globalThis.process?.emit?.('worker', this);
  }

  /* flag only: os.Worker keeps the event loop alive while its message handler is set */
  ref() {
    this[kState].ref = true;
  }

  unref() {
    this[kState].ref = false;
  }

  get name() {
    return this[kState].name;
  }

  get threadId() {
    return this[kState].threadId;
  }

  dispatchEvent(event) {
    const state = this[kState],
      outer = state.dispatching;

    state.dispatching = true;

    try {
      return super.dispatchEvent(event);
    } finally {
      state.dispatching = outer;
    }
  }

  postMessage(message) {
    if(this[kState].terminated) return;

    try {
      this[kWorker].postMessage({ t: 'msg', ...encodeMessage(message) });
    } catch(error) {
      queueMicrotask(() => dispatch(this, new MessageEvent('messageerror', { data: message })));
      if(error instanceof TypeError || error?.name == 'DataCloneError') return;
      throw error;
    }
  }

  terminate() {
    this.#finish(0);
  }

  /* detach from the thread and fire close once, with the worker's exit code */
  #finish(code) {
    const state = this[kState];

    if(state.terminated) return;

    state.terminated = true;
    removeTemp(state);
    /* a null handler lets the event loop (and the process) end */
    this[kWorker].onmessage = null;
    queueMicrotask(() => dispatch(this, new CloseEvent('close', { code, wasClean: code == 0 })));
  }
}

Worker.prototype[Symbol.toStringTag] = 'Worker';

export default Worker;
