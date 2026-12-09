/* worker fixture: no message handler while loading, one is installed 150 ms later */
setTimeout(() => {
  self.onmessage = e => postMessage('got:' + e.data);
}, 150);
