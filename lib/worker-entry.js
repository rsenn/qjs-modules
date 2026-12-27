/* worker-entry.js: the module every Worker thread starts with; not for import.
 * It gives the worker module the browser/Bun scope, then loads it.
 *
 * | global in the worker                    | behaviour                              |
 * | --------------------------------------- | -------------------------------------- |
 * | self                                    | globalThis                             |
 * | postMessage(data)                       | message event on the parent Worker     |
 * | onmessage, onmessageerror               | handler properties                     |
 * | addEventListener, removeEventListener,  | the scope's EventTarget                |
 * | dispatchEvent                           |                                        |
 * | close(), process.exit(code)             | ends the worker, code goes to close    |
 *
 * wire protocol, parent to worker:
 * init { path, preload, name, threadId, workerData, environment }, msg { d };
 * worker to parent: open, msg { d }, error { message, stack }, exit { code }.
 */
import * as os from 'os';

/* only os is imported statically: the loader hooks that resolve node:<spec>
 * are installed by the dynamic import of node in boot(), before anything else */
const parent = os.Worker.parent;
const queue = [];
let ready = false,
  closed = false,
  booted = null,
  scope,
  rt;

/* thrown by close() and process.exit() to stop the running module */
class WorkerExit extends Error {
  constructor(code) {
    super('worker exit');
    this.code = code;
  }
}

const send = envelope => parent.postMessage(envelope);

function exit(code = 0) {
  if(!closed) {
    closed = true;
    send({ t: 'exit', code: Number(code) | 0 });
    parent.onmessage = null;
  }

  throw new WorkerExit(code);
}

function report(error) {
  if(error instanceof WorkerExit) return;

  send({ t: 'error', message: String(error?.message ?? error), stack: String(error?.stack ?? '') });
}

function deliver({ data }) {
  try {
    scope.dispatchEvent(new rt.MessageEvent('message', { data: rt.decodeMessage(data.d) }));
  } catch(error) {
    report(error);
  }
}

/* the node loader first (it needs registerHooks and resolves node:<spec>),
 * then globals and the scope */
async function boot() {
  try {
    await import('node');
  } catch(error) {
    await import('loaders_node').catch(() => {});
  }

  await import('globals');

  const { default: process } = await import('process');
  const { decodeMessage, encodeMessage, MessageEvent } = await import('worker');

  rt = { decodeMessage, encodeMessage, MessageEvent };
  scope = new EventTarget();

  for(const type of ['message', 'messageerror']) {
    let handler = null;

    Object.defineProperty(scope, 'on' + type, {
      get: () => handler,
      set: v => void (handler = typeof v == 'function' ? v : null),
    });
    Object.defineProperty(globalThis, 'on' + type, {
      configurable: true,
      get: () => scope['on' + type],
      set: v => void (scope['on' + type] = v),
    });
  }

  Object.assign(globalThis, {
    self: globalThis,
    postMessage: data => send({ t: 'msg', d: encodeMessage(data) }),
    addEventListener: (...a) => scope.addEventListener(...a),
    removeEventListener: (...a) => scope.removeEventListener(...a),
    dispatchEvent: e => scope.dispatchEvent(e),
    close: () => exit(0),
  });

  process.exit = exit;
  if(!('process' in globalThis)) globalThis.process = process;

  /* as qjsm does at startup, when the bun builtin is compiled in */
  if(!('Bun' in globalThis)) globalThis.Bun = await import('bun').then(m => m.default, () => undefined);
}

async function start({ path, preload, name, threadId, workerData, environment }) {
  try {
    await booted;
    globalThis.name = name;

    /* the state node:worker_threads reports to the worker module */
    const threads = await import('node/worker_threads');

    const received = () => ({ workerData: rt.decodeMessage(workerData), environment: rt.decodeMessage(environment) });
    let values,
      late = false;

    /* a class registered by a preload is only known after the preload ran */
    try {
      values = received();
    } catch(error) {
      values = { workerData: undefined, environment: [] };
      late = true;
    }

    threads.initWorker({
      threadId,
      ...values,
      scope,
      post: data => send({ t: 'msg', d: rt.encodeMessage(data) }),
    });

    /* the TypeScript loader is opt-in, installed once when a .ts or .mts file is first needed */
    if([...preload, path].some(f => /\.m?ts$/.test(f))) (await import('loaders/typescript')).default();

    for(const file of preload) await import(file);

    if(late) threads.initData(received());

    await import(path);
  } catch(error) {
    if(!(error instanceof WorkerExit)) {
      report(error);
      closed = true;
      send({ t: 'exit', code: 1 });
      parent.onmessage = null;
    }

    return;
  }

  ready = true;
  send({ t: 'open' });
  for(const m of queue.splice(0)) deliver(m);
}

/* imported on the main thread (a check that every builtin loads) there is no parent: stay inert */
if(parent) {
  booted = boot();

  parent.onmessage = e => {
    const m = e.data;

    if(closed) return;

    switch(m.t) {
      case 'init': return void start(m);
      case 'msg': return ready ? deliver(e) : void queue.push(e);
    }
  };
}
