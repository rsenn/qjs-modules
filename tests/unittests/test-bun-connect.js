/* lib/bun.js: Bun.connect over qjs-lws connect.js, qjsm only, skipped without qjs-lws and socat */
import * as os from 'os';
import * as std from 'std';
import { spawn } from 'child_process';
import { assert, eq, tests } from '../../lib/tinytest.js';

const have = !!locateModule('connect') && os.exec(['sh', '-c', 'command -v socat >/dev/null'], { block: true }) === 0;
const PORT = 20000 + (os.getpid() % 20000);
const SOCK = `${std.getenv('TMPDIR') ?? '/tmp'}/bun-connect-${os.getpid()}.sock`;

/* a socat echo server, killed when the test is done */
function server(addr) {
  const p = spawn('socat', [addr, 'EXEC:cat'], { stdio: 'ignore' });

  return new Promise(r => setTimeout(() => r(p), 300));
}

/* connect, send msg, resolve with what the echo returns */
function echo(options, msg) {
  return new Promise((resolve, reject) => {
    const got = [];
    let opened = false;

    Bun.connect({
      ...options,
      socket: {
        open(s) {
          opened = true;
          eq(7, s.data.tag);
          s.write(msg);
        },
        data(s, d) {
          assert(d instanceof Uint8Array);
          got.push(...d);
          if(got.length >= msg.length) {
            s.end();
            resolve([opened, new TextDecoder().decode(new Uint8Array(got))]);
          }
        },
        error: (s, e) => reject(e),
      },
      data: { tag: 7 },
    }).catch(reject);
  });
}

tests({
  'typeof Bun.connect'() {
    if(!have) return;
    eq('function', typeof Bun.connect);
  },

  async 'tcp echo'() {
    if(!have) return;
    const srv = await server(`TCP-LISTEN:${PORT},bind=127.0.0.1,reuseaddr,fork`);

    try {
      eq('true,hello', String(await echo({ hostname: '127.0.0.1', port: PORT }, 'hello')));
    } finally {
      srv.kill();
    }
  },

  async 'unix echo'() {
    if(!have) return;
    const srv = await server(`UNIX-LISTEN:${SOCK},fork`);

    try {
      eq('true,hello', String(await echo({ unix: SOCK }, 'hello')));
    } finally {
      srv.kill();
      os.remove(SOCK);
    }
  },

  async 'listen: typeof and tcp echo through Bun.connect'() {
    if(!locateModule('listen')) return;
    eq('function', typeof Bun.listen);

    const srv = Bun.listen({
      hostname: '127.0.0.1',
      port: PORT + 1,
      socket: { data: (s, d) => s.write(d) },
    });

    try {
      eq('true,hello', String(await echo({ hostname: '127.0.0.1', port: srv.port }, 'hello')));
    } finally {
      srv.stop();
    }
  },

  async 'listen: unix echo through Bun.connect'() {
    if(!locateModule('listen')) return;
    const path = SOCK + '.listen';
    const srv = Bun.listen({ unix: path, socket: { data: (s, d) => s.write(d) } });

    try {
      eq('true,hello', String(await echo({ unix: path }, 'hello')));
    } finally {
      srv.stop();
      os.remove(path);
    }
  },

  async 'refused connection rejects and calls connectError'() {
    if(!have) return;
    let seen;
    const err = await Bun.connect({ hostname: '127.0.0.1', port: 1, socket: { open() {}, connectError: (s, e) => (seen = e) } }).then(
      () => null,
      e => e,
    );

    assert(err instanceof Error);
    assert(seen instanceof Error);
  },

  async 'missing unix path rejects'() {
    if(!have) return;
    const err = await Bun.connect({ unix: SOCK + '.missing', socket: { open() {}, error() {} } }).then(
      () => null,
      e => e,
    );

    assert(err instanceof Error);
  },
});
