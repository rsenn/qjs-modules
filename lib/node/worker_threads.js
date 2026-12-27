/* node/worker_threads.js: node:worker_threads for a Worker of lib/worker.js.
 *
 * ```js
 * import { isMainThread, threadId, workerData, parentPort, getEnvironmentData } from 'node:worker_threads';
 * ```
 *
 * | export                                 | main thread    | inside a Worker                         |
 * | -------------------------------------- | -------------- | --------------------------------------- |
 * | isMainThread                           | true           | false                                   |
 * | threadId                               | 0              | the Worker's threadId (1, 2, ...)       |
 * | workerData                             | undefined      | options.workerData of the constructor   |
 * | parentPort                             | null           | on('message', data), postMessage, close |
 * | setEnvironmentData(key, value)         | per thread; undefined removes the key; the map |
 * | getEnvironmentData(key)                | is copied into a new Worker when it starts     |
 *
 * not provided: Worker (use the global Worker of lib/worker.js, it is a Web Worker and
 * not an EventEmitter), MessageChannel, resourceLimits, SHARE_ENV.
 */
import EventEmitter from 'events';

export let isMainThread = true;
export let threadId = 0;
export let workerData;
export let parentPort = null;

const environment = new Map();

export function setEnvironmentData(key, value) {
  if(value === undefined) environment.delete(key);
  else environment.set(key, value);
}

export function getEnvironmentData(key) {
  return environment.get(key);
}

/* the parentPort of a worker: Node's MessagePort surface over the worker scope */
class ParentPort extends EventEmitter {
  #scope;
  #post;

  constructor(scope, post) {
    super();
    this.#scope = scope;
    this.#post = post;

    /* the scope listener is added with the first 'message' listener, once */
    let wired = false;

    this.on('newListener', type => {
      if(type != 'message' || wired) return;

      wired = true;
      scope.addEventListener('message', e => this.emit('message', e.data));
    });
  }

  postMessage(value) {
    this.#post(value);
  }

  addEventListener(...args) {
    this.#scope.addEventListener(...args);
  }

  removeEventListener(...args) {
    this.#scope.removeEventListener(...args);
  }

  close() {
    globalThis.close();
  }
}

/* internal: the environment data of a Worker's creator, as entries */
export function environmentEntries() {
  return [...environment];
}

/* internal: called by lib/worker-entry.js before the worker module loads */
export function initWorker(init) {
  isMainThread = false;
  threadId = init.threadId;
  parentPort = new ParentPort(init.scope, init.post);
  initData(init);
}

/* internal: workerData and the creator's environment data, once decoded */
export function initData(init) {
  workerData = init.workerData;

  for(const [key, value] of init.environment) environment.set(key, value);
}

export default {
  get isMainThread() {
    return isMainThread;
  },
  get threadId() {
    return threadId;
  },
  get workerData() {
    return workerData;
  },
  get parentPort() {
    return parentPort;
  },
  setEnvironmentData,
  getEnvironmentData,
};
