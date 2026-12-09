/* worker fixture: a slow top-level await; messages sent meanwhile are queued */
await new Promise(r => setTimeout(r, 100));
self.addEventListener('message', e => postMessage('late:' + e.data));
