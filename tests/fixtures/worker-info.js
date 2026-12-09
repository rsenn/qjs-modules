/* worker fixture: reports its thread state at load, then echoes through parentPort */
import { threadId, isMainThread, workerData, getEnvironmentData, parentPort } from 'node:worker_threads';

postMessage({
  threadId,
  isMainThread,
  workerData,
  env: getEnvironmentData('k')?.a instanceof Map,
  gone: getEnvironmentData('gone') ?? null,
  pre: globalThis.PRE ?? null,
  port: typeof parentPort,
  bunMain: globalThis.Bun?.isMainThread ?? null,
});

parentPort.on('message', data => parentPort.postMessage({ viaPort: data }));
