/* worker fixture, browser-style scope: echoes every message, {bye} closes, {code} process.exit()s */
self.onmessage = e => {
  if(e.data.code !== undefined) process.exit(e.data.code);

  postMessage({ echo: e.data, isSelf: self === globalThis, name: self.name });

  if(e.data.bye) close();
};
