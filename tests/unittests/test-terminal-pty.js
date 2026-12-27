// @portable: also run on node, bun and deno by ctest (tests/deno-import-map.json for deno)
/* lib/terminal/pty.js: Pty, its line discipline and the screen. */
import { tests, eq } from '../../lib/tinytest.js';
import { Pty, termios } from '../../lib/terminal.js';

const { ICANON, ECHO, VINTR, VQUIT, VERASE, VKILL, VEOF, VTIME, VMIN, VSUSP, VWERASE } = termios;

const str = bytes => (bytes === null ? null : String.fromCharCode(...bytes));
const utf8 = bytes => new TextDecoder().decode(bytes);
const typed = (keys, options) => {
  const pty = new Pty(options);

  pty.write(keys);

  return pty;
};
const screen = pty => pty.screen.text().replace(/\n+$/, '');

tests({
  'interrupted() is true once after ^C'() {
    const pty = typed('\x03');

    eq(pty.slave.interrupted(), true);
    eq(pty.slave.interrupted(), false);

    pty.slave.setRaw();
    pty.write('\x03');
    eq(pty.slave.interrupted(), false);
    eq(str(pty.slave.read()), '\x03');
  },
  'a line is read after return, and echoed'() {
    const pty = typed('hel');

    eq(pty.slave.read(), null);
    pty.write('lo\r');
    eq(str(pty.slave.read()), 'hello\n');
    eq(pty.slave.read(), null);
    eq(str(pty.read()), 'hello\r\n');
    eq(str(pty.read()), '');
    eq(screen(pty), 'hello');
  },

  'a short read leaves the rest of the line, lines stay apart'() {
    const { slave } = typed('abc\rde\r');

    eq(str(slave.read(2)), 'ab');
    eq(str(slave.read()), 'c\n');
    eq(str(slave.read()), 'de\n');
  },

  'erase, word erase and kill edit the line and the screen'() {
    let pty = typed('helXY\x7f\x08lo\r');

    eq(str(pty.slave.read()), 'hello\n');
    eq(screen(pty), 'hello');

    pty = typed('one two  \x17x\r');
    eq(str(pty.slave.read()), 'one x\n');
    eq(screen(pty), 'one x');

    pty = typed('gone\x15kept\r');
    eq(str(pty.slave.read()), 'kept\n');
    eq(screen(pty), 'kept');

    pty = typed('\x7f\x17\x15\r');
    eq(str(pty.slave.read()), '\n');
  },

  'erase takes a whole character, of any width'() {
    for(const ch of ['é', '€', '漢', '😀', '\x01']) {
      const pty = typed('a' + ch + '\x7fb\r');

      eq(str(pty.slave.read()), 'ab\n');
      eq(screen(pty), 'ab');
    }
  },

  'erasing a tab goes back to where it started, also after a prompt'() {
    const pty = new Pty();

    pty.slave.write('\x1b[1m$ \x1b[0m');
    pty.write('a\t\x7fb\r');
    eq(str(pty.slave.read()), 'ab\n');
    eq(screen(pty), '$ ab');
  },

  'control D ends the input once, or releases the line'() {
    const { slave } = typed('ab\x04\x04');

    eq(str(slave.read()), 'ab');
    eq(str(slave.read()), '');
    eq(slave.read(), null);
  },

  'signal keys call onSignal, drop the input and are echoed'() {
    const pty = new Pty(),
      got = [];

    pty.slave.onSignal = name => {
      got.push(name);
      pty.slave.write('!');
    };
    pty.write('abc\x03');
    eq(got.join(), 'SIGINT');
    eq(pty.slave.read(), null);
    eq(screen(pty), 'abc^C!');
    pty.write('\x1c\x1a');
    eq(got.join(), 'SIGINT,SIGQUIT,SIGTSTP');
  },

  'output turns a newline into CR LF, a raw slave does not'() {
    const pty = new Pty();

    eq(pty.slave.write('a\nb\n'), 4);
    eq(str(pty.read()), 'a\r\nb\r\n');
    pty.slave.setRaw();
    pty.slave.write('c\nd');
    eq(str(pty.read()), 'c\nd');
    eq(screen(pty), 'a\nb\nc\n d');
  },

  'raw mode reads keys as typed, without echo'() {
    const pty = typed('ab');

    pty.slave.setRaw();
    eq(str(pty.slave.read()), 'ab');
    pty.write('\x03\r\x7f');
    eq(str(pty.slave.read()), '\x03\r\x7f');
    eq(str(pty.read()), 'ab');
    eq(pty.slave.read(), null);
    pty.slave.setRaw(false);
    eq(!!(pty.slave.getAttr().lflag & ICANON), true);
  },

  'VMIN waits for that many bytes, VMIN 0 does not wait'() {
    const pty = new Pty(),
      attr = pty.slave.getAttr();

    attr.lflag &= ~(ICANON | ECHO);
    attr.cc[VMIN] = 3;
    pty.slave.setAttr(attr);
    pty.write('ab');
    eq(pty.slave.read(), null);
    pty.write('cd');
    eq(str(pty.slave.read()), 'abcd');

    attr.cc[VMIN] = 0;
    pty.slave.setAttr(attr);
    eq(str(pty.slave.read()), '');
  },

  async 'readAsync resolves when the line is there, in the order asked'() {
    const pty = new Pty(),
      first = pty.slave.readAsync(),
      second = pty.slave.readAsync();

    pty.write('one\rtwo\r');
    eq(str(await first), 'one\n');
    eq(str(await second), 'two\n');
  },

  async 'VTIME ends a read that got nothing'() {
    const { slave } = new Pty(),
      attr = slave.getAttr();

    attr.lflag &= ~ICANON;
    attr.cc[VMIN] = 0;
    attr.cc[VTIME] = 1;
    slave.setAttr(attr);
    eq(str(await slave.readAsync()), '');
  },

  async 'a program loop runs until the master hangs up'() {
    const pty = new Pty(),
      got = [],
      signals = [];

    pty.slave.onSignal = name => signals.push(name);

    const program = (async () => {
      for await(const line of pty.slave) pty.slave.write('got ' + str(line));
    })();

    pty.write('x\r');
    await new Promise(resolve => setTimeout(resolve, 10));
    pty.close();
    await program;
    eq(screen(pty), 'x\ngot x');
    eq(signals.join(), 'SIGHUP');
    eq(pty.slave.write('late'), 0);
  },

  'resize tells the slave and the screen'() {
    const pty = new Pty({ columns: 20, rows: 5 }),
      signals = [];

    pty.slave.onSignal = name => signals.push(name);
    pty.resize(20, 5);
    pty.resize(40, 10);
    eq(signals.join(), 'SIGWINCH');
    eq(pty.slave.columns, 40);
    eq(pty.screen.rows, 10);
  },

  'onData gets the output, the kept part first'() {
    const pty = new Pty({ screen: false }),
      got = [];
    let closed = 0;

    pty.slave.write('a');
    pty.onData = bytes => got.push(str(bytes));
    pty.slave.write('b');
    eq(got.join(), 'a,b');
    eq(pty.screen, null);
    pty.onClose = () => closed++;
    pty.slave.close();
    pty.slave.close();
    eq(closed, 1);
    eq(pty.slave.write('c'), 0);
  },

  'a character split between two writes reaches the screen whole'() {
    const pty = new Pty(),
      bytes = new TextEncoder().encode('é漢😀');

    for(const b of bytes) pty.slave.write(new Uint8Array([b]));

    eq(screen(pty), 'é漢😀');
    eq(utf8(new Uint8Array(pty.read())), 'é漢😀');
  },

  async 'closing the slave ends pending and later reads'() {
    const pty = new Pty(),
      pending = pty.slave.readAsync();

    pty.slave.close();
    eq(str(await pending), '');
    eq(str(pty.slave.read()), '');
    eq(str(await pty.slave.readAsync()), '');
  },

  async 'the program may close its end from inside its read loop'() {
    const pty = new Pty(),
      got = [];
    const program = (async () => {
      for await(const line of pty.slave) {
        got.push(str(line));
        pty.slave.close();
      }
    })();

    pty.write('exit\r');
    await program;
    eq(got.join(), 'exit\n');
  },

  'a control character of 0 is off'() {
    const pty = new Pty(),
      attr = pty.slave.getAttr(),
      signals = [];

    for(const i of [VINTR, VQUIT, VSUSP, VERASE, VKILL, VEOF, VWERASE]) attr.cc[i] = 0;

    pty.slave.setAttr(attr);
    pty.slave.onSignal = name => signals.push(name);
    pty.write('a\0b\r');
    eq(str(pty.slave.read()), 'a\0b\n');
    eq(signals.length, 0);
  },

  'what was typed in raw mode is one read after setRaw(false)'() {
    const pty = new Pty();

    pty.slave.setRaw();
    pty.write('ls\r');
    pty.slave.setRaw(false);
    eq(str(pty.slave.read()), 'ls\r');
  },

  'unread output is bounded'() {
    const pty = new Pty({ screen: false });

    for(let i = 0; i < 40; i++) pty.slave.write('x'.repeat(65536));

    eq(pty.read().length, 1 << 20);
  },
});
