// @portable: also run on node, bun and deno by ctest (tests/deno-import-map.json for deno)
/* lib/terminal/capture.js: record(), Recorder and VirtualScreen. */
import { tests, eq } from '../../lib/tinytest.js';
import { record, Screen, ttyWrite, VirtualScreen } from '../../lib/terminal.js';

/* qjsm only, a static import would fail elsewhere */
const misc = typeof scriptArgs != 'undefined' ? await import('misc') : undefined,
  std = typeof scriptArgs != 'undefined' ? await import('std') : undefined,
  os = typeof scriptArgs != 'undefined' ? await import('os') : undefined;

const screen = (data, columns = 10, rows = 3) => new VirtualScreen({ columns, rows }).write(data).text();

/* a stream that swallows what is written, on a fd no terminal has.
 * qjsm's ttyWrite hands it an ArrayBuffer, node's a string */
const sink = () => ({ fd: 99, writes: 0, write() { this.writes++; } });

tests({
  'cursor moves and erases'() {
    eq(screen('hello\x1b[1;1HJ'), 'Jello\n\n');
    eq(screen('abcdef\x1b[3D\x1b[K'), 'abc\n\n');
    eq(screen('one\ntwo\nthree\x1b[2;1H\x1b[2K'), 'one\n\nthree');
    eq(screen('one\ntwo\x1b[2J'), '\n\n');
    eq(screen('one\ntwo\x1b[1A\x1b[2Gx\x1b[J'), 'ox\n\n');
    eq(screen('abc\rX\bY\tz'), 'Ybc     z\n\n');
  },

  'the last column wraps only when more text arrives'() {
    eq(screen('0123456789\nx'), '0123456789\nx\n');
    eq(screen('0123456789ab'), '0123456789\nab\n');
    eq(screen('\x1b[?7l0123456789ab'), '012345678b\n\n');
  },

  'scrolling and the scroll region'() {
    eq(screen('1\n2\n3\n4'), '2\n3\n4');
    eq(screen('1\n2\n3\x1b[1;2r\x1b[2;1H\nX'), '2\nX\n3');
    eq(screen('1\n2\n3\x1b[T'), '\n1\n2');
    eq(screen('1\n2\n3\x1b[1;1H\x1b[M'), '2\n3\n');
    eq(screen('1\n2\n3\x1b[2;1H\x1b[L'), '1\n\n2');
  },

  'wide and combining characters'() {
    eq(screen('漢字x'), '漢字x\n\n');
    eq(screen('漢字\x1b[1;2Hy'), ' y字\n\n');
    eq(screen('e\u0301!'), 'e\u0301!\n\n');
    eq(screen('123456789漢'), '123456789\n漢\n');
  },

  'split sequences and ignored ones'() {
    const v = new VirtualScreen({ columns: 10, rows: 1 });

    v.write('a\x1b').write('[3').write('1mb\x1b]0;ti').write('tle\x07c\x1b[?2004h\x1b[>1u\x1b[6 q');

    eq(v.text(), 'abc');
    eq(v.text({ ansi: true }), 'a\x1b[0;31mbc\x1b[0m');
  },

  'styles and erased backgrounds'() {
    const v = new VirtualScreen({ columns: 5, rows: 1 });

    v.write('\x1b[1;38;2;1;2;3ma\x1b[22mb\x1b[0m\x1b[44m\x1b[K');

    eq(v.text(), 'ab');
    eq(v.text({ ansi: true }), '\x1b[0;1;38;2;1;2;3ma\x1b[0;38;2;1;2;3mb\x1b[0;44m   \x1b[0m');
  },

  'ASCII over half of a wide character, and at the last column'() {
    eq(screen('漢字\x1b[1;1Hy'), 'y 字\n\n');
    eq(screen('漢', 1, 1), '漢');
    eq(screen('漢\rab', 1, 2), 'a\nb');
    eq(screen('\x1b[?7labc漢de', 4, 1), 'ab e');
  },

  /* blanks of one background share a cell */
  'blanks keep their background when the pen changes'() {
    const v = new VirtualScreen({ columns: 3, rows: 3 });

    v.write('\x1b[41m\x1b[K\x1b[2;1H\x1b[44m\x1b[K\x1b[0m\x1b[1;2Hx');

    eq(v.text({ ansi: true }), '\x1b[0;41m \x1b[0mx\x1b[0;41m \x1b[0m\n\x1b[0;44m   \x1b[0m\n');
  },

  'a cursor saved on the alternate screen stays there'() {
    eq(screen('main\x1b[?1049h\x1b[2;3H\x1b7\x1b[?1049l!'), 'main!\n\n');
  },

  'a lower screen keeps the cursor row'() {
    const v = new VirtualScreen({ columns: 3, rows: 4 }).write('1\n2\n3\n4');

    v.resize(3, 2);
    v.write('!');
    eq(v.text(), '3\n4!');
  },

  'bytes, and a character split across writes'() {
    const f = sink(),
      rec = record(f, { columns: 10, rows: 1 }),
      bytes = new Uint8Array([0xe6, 0xbc, 0xa2]);

    ttyWrite(f, 'a');
    f.write(bytes.subarray(0, 1));
    f.write(bytes.subarray(1));
    rec.stop();

    eq(rec.screenshot(), 'a漢');
  },

  'the alternate screen leaves the main one alone'() {
    eq(screen('main\x1b[?1049h\x1b[Halt'), 'alt\n\n');
    eq(screen('main\x1b[?1049h\x1b[Halt\x1b[?1049l!'), 'main!\n\n');
  },

  'resize cuts and pads'() {
    const v = new VirtualScreen({ columns: 5, rows: 2 }).write('abcde\nfg');

    v.resize(3, 3);
    eq(v.text(), 'abc\nfg\n');
    v.write('!');
    eq(v.text(), 'abc\nfg!\n');
  },

  'one ttyWrite is one event'() {
    const f = sink(),
      rec = record(f, { columns: 10, rows: 2 });

    ttyWrite(f, 'a\nb');
    rec.stop();
    ttyWrite(f, 'after');

    const [header, ...events] = rec.cast().trimEnd().split('\n').map(line => JSON.parse(line));

    eq(header.version, 2);
    eq(header.width, 10);
    eq(header.height, 2);
    eq(events.length, 1);
    eq(events[0][1], 'o');
    eq(events[0][2], 'a\r\nb');
    eq(rec.screenshot(), 'a\nb');
    eq(f.writes, 2);
  },

  'the stream method is recorded and restored'() {
    const f = sink(),
      write = f.write,
      rec = record(f, { columns: 10, rows: 1 });

    f.write('direct');
    rec.stop();

    eq(f.write, write);
    eq(rec.screenshot(), 'direct');
  },

  'puts and write of the same stream, and byte chunks'() {
    const f = Object.assign(sink(), { puts() {} }),
      rec = record(f, { columns: 20, rows: 1 });

    f.puts('a ');
    f.write(new Uint8Array([98, 32]));
    f.write(new Uint8Array([120, 99, 120]).buffer, 1, 1);
    rec.stop();

    eq(rec.screenshot(), 'a b c');
  },

  'a Screen frame replayed from the cast'() {
    const f = sink(),
      rec = record(f, { columns: 12, rows: 4 });

    new Screen(f).clear(2).box(1, 1, 12, 4).moveTo(2, 3).fg(255, 0, 0).write('hi').resetAttrs().flush();
    rec.stop();

    const replay = new VirtualScreen({ columns: 12, rows: 4 });

    for(const line of rec.cast().trimEnd().split('\n').slice(1)) replay.write(JSON.parse(line)[2]);

    eq(rec.screenshot().split('\n')[1].slice(2, 4), 'hi');
    eq(replay.text({ ansi: true }), rec.screenshot({ ansi: true }));
  },

  'screenshots between writes, and after stop'() {
    const f = sink(),
      rec = record(f, { columns: 10, rows: 2 });

    ttyWrite(f, 'one');
    eq(rec.screenshot(), 'one\n');
    ttyWrite(f, '\ntwo');
    eq(rec.screenshot(), 'one\ntwo');
    ttyWrite(f, '!');
    rec.stop();
    eq(rec.screenshot(), 'one\ntwo!');
    eq(rec.screenshot(), 'one\ntwo!');
  },

  'the size of the terminal is followed'() {
    /* windowSize() falls back to 80x24 for a sink, which has no terminal */
    const f = sink(),
      rec = record(f);

    ttyWrite(f, 'x');
    rec.stop();

    const [header, ...events] = rec.cast().trimEnd().split('\n').map(line => JSON.parse(line));

    eq(header.width, 80);
    eq(events.map(e => e[1]).join(''), 'o');
    eq(rec.screenshot().split('\n').length, 24);
  },

  'a std FILE is recorded by misc, in the order of the writes'() {
    /* qjsm only: a sink as above never reaches the native log */
    if(typeof scriptArgs == 'undefined') return;

    const f = std.tmpfile(),
      rec = record(f, { columns: 20, rows: 4 });

    ttyWrite(f, 'a ');
    f.puts('b ');
    /* past the tap of lib/terminal.js, only misc's log sees this */
    misc.ttyWrite(f.fileno(), 'c ');
    f.write(new Uint8Array([0, 0, 0, 100, 32, 0]).buffer, 3, 2);
    misc.clearLine(f, 0);
    misc.setCursorPosition(f, 8, 0);
    ttyWrite(f, 'e');
    rec.stop();
    ttyWrite(f, 'after');
    f.close();

    eq(rec.screenshot(), 'a b c d e\n\n\n');

    const [, ...events] = rec.cast().trimEnd().split('\n').map(line => JSON.parse(line));

    eq(events.length, 7);
    eq(events.map(e => e[2]).join(''), 'a b c d \x1b[0K\x1b[1;9He');
    eq(
      events.every((e, i) => i == 0 || e[0] >= events[i - 1][0]),
      true,
    );
  },

  'ttyRecord'() {
    if(typeof scriptArgs == 'undefined') return;

    const f = std.tmpfile(),
      log = misc.ttyRecord(f.fileno());

    ttyWrite(f, 'x\n');
    log.push(new Uint8Array([0, 0, 0, 'y'.charCodeAt(0), 0]).subarray(3, 4));

    const entries = log.read();

    eq(entries.length, 2);
    eq([...new Uint8Array(entries[1][1])].join(), String('y'.charCodeAt(0)));
    eq(entries[0][2], 0);
    eq(log.read().length, 0);
    log.close();
    ttyWrite(f, 'z');
    log.push('z');
    eq(log.read().length, 0);
    f.close();
  },

  'all: true records what printf and a child write to the fd'() {
    if(typeof scriptArgs == 'undefined') return;

    const f = std.tmpfile(),
      rec = record(f, { all: true, columns: 20, rows: 4 }),
      big = 'x'.repeat(100000);

    f.printf('%s ', 'printf');
    f.flush();
    os.exec(['sh', '-c', 'printf "child "'], { stdout: f.fileno() });
    f.puts(big);
    eq(rec.cast().includes('child '), true);
    f.puts('end');
    rec.stop();
    f.puts(' after');
    f.flush();
    f.seek(0);

    eq(f.readAsString(), 'printf child ' + big + 'end after');
    eq(
      rec
        .cast()
        .trimEnd()
        .split('\n')
        .slice(1)
        .map(line => JSON.parse(line)[2])
        .join(''),
      'printf child ' + big + 'end',
    );
  },

  'all: a redirection during the capture gets no marker and stays'() {
    if(typeof scriptArgs == 'undefined') return;

    const f = std.tmpfile(),
      g = std.tmpfile(),
      rec = record(f, { all: true }),
      saved = os.dup(f.fileno());

    os.dup2(g.fileno(), f.fileno());
    rec.screenshot();
    f.puts('to g');
    f.flush();
    rec.stop();
    g.seek(0);
    eq(g.readAsString(), 'to g');

    os.dup2(saved, f.fileno());
    os.close(saved);
    g.close();
    f.close();
  },

  'all: a reader stalling for seconds loses nothing'() {
    if(typeof scriptArgs == 'undefined') return;

    /* fits the two pipes, so only the recorder has to wait */
    const [rd, wr] = os.pipe(),
      pid = os.exec(['sh', '-c', 'sleep 2; cat >/dev/null'], { stdin: rd, block: false }),
      rec = record(wr, { all: true, columns: 20, rows: 4 });

    os.close(rd);

    const data = new Uint8Array(120000).fill('y'.charCodeAt(0));

    eq(os.write(wr, data.buffer, 0, data.length), data.length);
    eq(rec.cast().split('y').length - 1, data.length);
    rec.stop();
    os.close(wr);
    os.waitpid(pid, 0);
  },

  'all: stop returns although a child keeps writing'() {
    if(typeof scriptArgs == 'undefined') return;

    const null_ = os.open('/dev/null', os.O_WRONLY),
      rec = record(null_, { all: true }),
      pid = os.exec(['yes'], { stdout: null_, block: false });

    os.sleep(20);
    rec.stop();
    os.kill(pid, 9);
    os.waitpid(pid, 0);
    os.close(null_);
  },

  'all: exit without stop() writes everything out'() {
    if(typeof scriptArgs == 'undefined') return;

    const f = std.tmpfile(),
      code = "import('misc').then(m => ((globalThis.log = m.ttyCapture(1)), import('std'))).then(std => std.out.puts('at exit'))";

    eq(os.exec(['/proc/self/exe', '-e', code], { stdout: f.fileno() }), 0);
    f.seek(0);
    eq(f.readAsString(), 'at exit');
    f.close();
  },

  'all: a non-blocking fd with a stalled reader loses nothing'() {
    if(typeof scriptArgs == 'undefined') return;

    const [rd, wr] = os.pipe(),
      pid = os.exec(['sh', '-c', 'sleep 2; cat >/dev/null'], { stdin: rd, block: false }),
      rec = record(wr, { all: true, columns: 20, rows: 4 });

    os.close(rd);
    /* F_SETFL, O_NONBLOCK */
    misc.fcntl(wr, 4, 0o4000);

    /* more than both pipes hold, the marker finds no room */
    const data = new Uint8Array(400000).fill('y'.charCodeAt(0)),
      written = os.write(wr, data.buffer, 0, data.length);

    eq(rec.cast().split('y').length - 1, written);
    rec.stop();
    os.close(wr);
    os.waitpid(pid, 0);
  },

  'all: on a terminal isatty, the text and a resize'() {
    if(typeof scriptArgs == 'undefined') return;

    const base = `${std.getenv('TMPDIR') || '/tmp'}/qjs-capture-${misc.getpid()}`,
      lib = import.meta.url.replace(/^file:\/\//, '').replace(/tests\/unittests\/[^/]*$/, 'lib/terminal.js'),
      out = std.open(base + '.js', 'w');

    /* stty on fd 0 resizes the real terminal, which the capture follows */
    out.puts(`import { record } from '${lib.startsWith('/') ? lib : os.getcwd()[0] + '/' + lib}';
import * as std from 'std';
import * as os from 'os';
const rec = record(std.out, { all: true });
std.out.printf('a\\n');
std.out.flush();
os.exec(['stty', 'cols', '50', 'rows', '12'], { stdin: 0 });
os.sleep(500);
std.out.puts('b\\n');
const tty = os.isatty(1);
rec.stop();
const f = std.open('${base}.json', 'w');
f.puts(JSON.stringify({ tty, screen: rec.screenshot().trim(), cast: rec.cast() }));
f.close();
`);
    out.close();

    const nul = os.open('/dev/null', os.O_RDWR),
      command = `stty cols 40 rows 10; exec '${os.readlink('/proc/self/exe')[0]}' '${base}.js'`,
      status = os.exec(['script', '-qec', command, '/dev/null'], { stdin: nul, stdout: nul });

    os.close(nul);

    const result = std.loadFile(base + '.json');

    os.remove(base + '.js');
    os.remove(base + '.json');

    /* no script(1) here */
    if(status == 127) return;

    const { tty, screen, cast } = JSON.parse(result),
      [header, ...events] = cast.trimEnd().split('\n').map(line => JSON.parse(line));

    eq(tty, true);
    eq(screen, 'a\nb');
    eq(`${header.width}x${header.height}`, '40x10');

    /* other programs may write to a new terminal too (seen: mouse off) */
    const own = events.map(e => e[1] + ':' + e[2]).filter(e => /^(r:|o:[ab])/.test(e));

    eq(own.join(' '), 'o:a\r\n r:50x12 o:b\r\n');
  },

  'console.log is recorded once'() {
    /* bun and deno print it without going through process.stdout */
    if(typeof Bun != 'undefined' || typeof Deno != 'undefined') return;

    const rec = record(typeof process != 'undefined' && !globalThis.scriptArgs ? process.stdout : globalThis.std.out, { columns: 40, rows: 3 });

    console.log('captured');
    if(typeof process != 'undefined') process.stdout.write('and this\n');
    rec.stop();

    eq(rec.screenshot(), typeof process != 'undefined' ? 'captured\nand this\n' : 'captured\n\n');
  },
});
