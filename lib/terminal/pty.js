/* terminal/pty.js: Pty, a pseudo terminal inside the process: a master
 * and a slave end with a termios line discipline between them.
 * depends on: terminal/core (charWidth), terminal/internal (TextDecoder,
 * TextEncoder), terminal/capture (VirtualScreen).
 * rule: nothing here touches a descriptor of the system, a native program
 * can not be run on it.
 *
 *   const pty = new Pty({ columns: 80, rows: 24 });
 *
 *   pty.slave.readAsync().then(line => pty.slave.write('got ' + text(line)));
 *   pty.write('hello\r');        // what the user types
 *   pty.screen.text();           // 'hello\ngot hello' */

import { charWidth } from 'terminal/core';
import { TextDecoder, TextEncoder } from 'terminal/internal';
import { VirtualScreen } from 'terminal/capture';

/* termios bits and cc[] indexes, the values of Linux */
export const termios = Object.freeze({
  INLCR: 0x40,
  IGNCR: 0x80,
  ICRNL: 0x100,
  OPOST: 0x1,
  ONLCR: 0x4,
  OCRNL: 0x8,
  ISIG: 0x1,
  ICANON: 0x2,
  ECHO: 0x8,
  ECHOE: 0x10,
  ECHOK: 0x20,
  ECHONL: 0x40,
  NOFLSH: 0x80,
  ECHOCTL: 0x200,
  IEXTEN: 0x8000,
  VINTR: 0,
  VQUIT: 1,
  VERASE: 2,
  VKILL: 3,
  VEOF: 4,
  VTIME: 5,
  VMIN: 6,
  VSUSP: 10,
  VEOL: 11,
  VWERASE: 14,
});

const { INLCR, IGNCR, ICRNL, OPOST, ONLCR, OCRNL, ISIG, ICANON, ECHO, ECHOE, ECHOK, ECHONL, NOFLSH, ECHOCTL, IEXTEN } = termios;
const { VINTR, VQUIT, VERASE, VKILL, VEOF, VTIME, VMIN, VSUSP, VEOL, VWERASE } = termios;

/* output nobody reads is kept up to this, then the oldest goes */
const MAX_UNREAD = 1 << 20;

const EMPTY = new Uint8Array(0);

const encoder = new TextEncoder();

const toBytes = data => (typeof data == 'string' ? new Uint8Array(encoder.encode(data)) : data instanceof ArrayBuffer ? new Uint8Array(data) : data);

function concat(chunks) {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;

  for(const c of chunks) {
    out.set(c, at);
    at += c.length;
  }

  return out;
}

/* bytes of an UTF-8 character that is not complete yet, at the end */
function unfinished(bytes) {
  let i = bytes.length - 1;

  while(i >= 0 && bytes.length - i < 4 && (bytes[i] & 0xc0) == 0x80) i--;

  const lead = bytes[i],
    need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;

  return need > bytes.length - i ? bytes.length - i : 0;
}

function defaultAttributes() {
  const cc = new Uint8Array(32);

  cc[VINTR] = 3;
  cc[VQUIT] = 28;
  cc[VERASE] = 127;
  cc[VKILL] = 21;
  cc[VEOF] = 4;
  cc[VMIN] = 1;
  cc[VSUSP] = 26;
  cc[VWERASE] = 23;

  return { iflag: ICRNL, oflag: OPOST | ONLCR, lflag: ISIG | ICANON | ECHO | ECHOE | ECHOK | ECHOCTL | IEXTEN, cc };
}

/* the state both ends share and the line discipline */
class Discipline {
  attr = defaultAttributes();
  columns;
  rows;
  screen;
  slave;
  onData = null;
  onClose = null;
  hungUp = false;
  closed = false;
  interrupted = false;

  #line = [];
  #queue = [];
  #waiters = [];
  #echo = [];
  #unread = [];
  #size = 0;
  #partial = EMPTY;
  #decoder = new TextDecoder();
  #column = 0;
  #start = 0;
  #escape = 0;

  constructor(columns, rows, screen) {
    this.columns = columns;
    this.rows = rows;
    this.screen = screen ? new VirtualScreen({ columns, rows, newline: false }) : null;
  }

  /* typed bytes, master to slave */
  input(bytes) {
    if(this.hungUp || this.closed) return;

    for(const b of bytes) this.#byte(b);

    this.#flushEcho();
    this.wake();
  }

  /* written by the program, slave to master */
  output(bytes) {
    if(this.hungUp || this.closed) return 0;

    this.#post(bytes);

    return bytes.length;
  }

  /* the bytes a read gets now, null when it would block */
  take(max, min = this.attr.cc[VMIN]) {
    const queue = this.#queue;

    if(this.hungUp || this.closed) return EMPTY;

    if(this.attr.lflag & ICANON) {
      if(!queue.length) return null;
      if(queue[0] === null) {
        queue.shift();
        return EMPTY;
      }

      return this.#shift(max);
    }

    const available = queue.reduce((n, c) => n + (c?.length ?? 0), 0);

    if(available == 0) return min == 0 ? EMPTY : null;
    if(available < Math.min(max, min)) return null;

    const out = [];

    for(let left = max; left > 0 && queue.length; left -= out[out.length - 1].length) out.push(this.#shift(left));

    return concat(out);
  }

  readAsync(max) {
    const { lflag, cc } = this.attr,
      timed = !(lflag & ICANON) && cc[VMIN] == 0 && cc[VTIME] > 0 && !this.#queue.length && !this.hungUp && !this.closed;
    let data;

    if(!timed && !this.#waiters.length && (data = this.take(max))) return Promise.resolve(data);

    return new Promise(resolve => {
      const waiter = { max, resolve };

      if(timed) {
        waiter.min = 1;
        waiter.timer = setTimeout(() => {
          this.#waiters.splice(this.#waiters.indexOf(waiter), 1);
          resolve(EMPTY);
        }, cc[VTIME] * 100);
      }

      this.#waiters.push(waiter);
    });
  }

  /* hands queued input to the pending readAsync() calls, oldest first */
  wake() {
    const waiters = this.#waiters;
    let data;

    while(waiters.length && (data = this.take(waiters[0].max, waiters[0].min))) {
      const { resolve, timer } = waiters.shift();

      if(timer !== undefined) clearTimeout(timer);

      resolve(data);
    }
  }

  setAttr({ iflag, oflag, lflag, cc } = {}, flush = false) {
    const attr = this.attr,
      cooked = attr.lflag & ICANON;

    if(iflag !== undefined) attr.iflag = iflag;
    if(oflag !== undefined) attr.oflag = oflag;
    if(lflag !== undefined) attr.lflag = lflag;
    if(cc !== undefined) attr.cc.set(cc);

    if(flush) this.flush();

    /* what was typed in raw mode is one read in canonical mode, not one
     * for every byte */
    if(!cooked && attr.lflag & ICANON && this.#queue.length) this.#queue = [concat(this.#queue)];

    /* the unfinished line is readable at once in raw mode */
    if(cooked && !(attr.lflag & ICANON)) {
      this.#queue = this.#queue.filter(c => c !== null);

      if(this.#line.length) this.#queue.push(new Uint8Array(this.#line));

      this.#line = [];
    }

    this.wake();
  }

  flush() {
    this.#line = [];
    this.#queue = [];
  }

  signal(name) {
    if(name == 'SIGINT') this.interrupted = true;

    this.slave.onSignal?.(name);
  }

  resize(columns, rows) {
    if(columns == this.columns && rows == this.rows) return;

    this.columns = columns;
    this.rows = rows;
    this.screen?.resize(columns, rows);
    this.signal('SIGWINCH');
  }

  /* the master closed: reads return the end, writes go nowhere */
  hangup() {
    if(this.hungUp) return;

    this.hungUp = true;
    this.flush();
    this.signal('SIGHUP');
    this.wake();
  }

  /* all output not yet read */
  drain() {
    const out = concat(this.#unread);

    this.#unread = [];
    this.#size = 0;

    return out;
  }

  #shift(max) {
    const chunk = this.#queue[0];

    if(chunk.length <= max) return this.#queue.shift();

    this.#queue[0] = chunk.subarray(max);

    return chunk.subarray(0, max);
  }

  #emit(bytes) {
    if(this.screen) {
      const data = this.#partial.length ? concat([this.#partial, bytes]) : bytes,
        end = data.length - unfinished(data);

      this.#partial = data.slice(end);
      this.screen.write(this.#decoder.decode(data.slice(0, end)));
    }

    if(this.onData) return void this.onData(bytes);

    this.#unread.push(bytes);
    this.#size += bytes.length;

    while(this.#size > MAX_UNREAD && this.#unread.length > 1) this.#size -= this.#unread.shift().length;
  }

  /* output processing, and the cursor column for erasing a tab */
  #post(bytes) {
    const { oflag } = this.attr,
      out = [];

    for(const b of bytes) {
      if(oflag & OPOST) {
        if(b == 10 && oflag & ONLCR) out.push(13);
        out.push(b == 13 && oflag & OCRNL ? 10 : b);
      } else out.push(b);
    }

    for(const b of out) this.#advance(b);

    if(out.length) this.#emit(new Uint8Array(out));
  }

  #advance(b) {
    if(this.#escape == 1) this.#escape = b == 0x5b ? 2 : b == 0x5d ? 3 : 0;
    else if(this.#escape == 2) this.#escape = b >= 0x40 && b <= 0x7e ? 0 : 2;
    else if(this.#escape == 3) this.#escape = b == 7 ? 0 : b == 27 ? 1 : 3;
    else if(b == 27) this.#escape = 1;
    else if(b == 13) this.#column = 0;
    else if(b == 8) this.#column = Math.max(0, this.#column - 1);
    else if(b == 9) this.#column += 8 - (this.#column % 8);
    else if(b >= 32 && b != 127 && (b & 0xc0) != 0x80) this.#column++;
  }

  #flushEcho() {
    const echo = this.#echo;

    if(!echo.length) return;

    this.#echo = [];
    this.#post(echo);
  }

  #echoChar(b) {
    if(this.attr.lflag & ECHOCTL && (b < 32 || b == 127) && b != 9 && b != 10) this.#echo.push(94, b ^ 64);
    else this.#echo.push(b);
  }

  /* cells the echo of the character ch took, at column */
  #width(ch, column) {
    const c = ch.codePointAt(0);

    if(c == 9) return 8 - (column % 8);
    if(c < 32 || c == 127) return this.attr.lflag & ECHOCTL ? 2 : 0;

    return charWidth(ch);
  }

  /* removes the last character of the line, and its echo */
  #erase() {
    const line = this.#line,
      { lflag } = this.attr;

    if(!line.length) return;

    let i = line.length - 1;

    while(i > 0 && (line[i] & 0xc0) == 0x80) i--;

    const ch = this.#decoder.decode(new Uint8Array(line.splice(i)));

    if((lflag & (ECHO | ECHOE)) != (ECHO | ECHOE)) return;

    let column = this.#start;

    if(ch == '\t') for(const c of this.#decoder.decode(new Uint8Array(line))) column += this.#width(c, column);

    for(let n = this.#width(ch, column); n > 0; n--) this.#echo.push(...(ch == '\t' ? [8] : [8, 32, 8]));
  }

  #byte(b) {
    const { iflag, lflag, cc } = this.attr;

    if(b == 13) {
      if(iflag & IGNCR) return;
      if(iflag & ICRNL) b = 10;
    } else if(b == 10 && iflag & INLCR) b = 13;

    /* a cc[] of 0 turns its key off */
    const is = i => cc[i] != 0 && b == cc[i];

    if(lflag & ISIG && (is(VINTR) || is(VQUIT) || is(VSUSP))) {
      if(!(lflag & NOFLSH)) this.flush();
      if(lflag & ECHO) this.#echoChar(b);

      /* the echo is on the screen before the handler writes */
      this.#flushEcho();
      this.signal(is(VINTR) ? 'SIGINT' : is(VQUIT) ? 'SIGQUIT' : 'SIGTSTP');
      return;
    }

    if(!(lflag & ICANON)) {
      this.#queue.push(new Uint8Array([b]));
      if(lflag & ECHO) this.#echoChar(b);
      return;
    }

    if(is(VERASE) || b == 8) return this.#erase();

    if(lflag & IEXTEN && is(VWERASE)) {
      const blank = () => this.#line[this.#line.length - 1] == 32 || this.#line[this.#line.length - 1] == 9;

      while(this.#line.length && blank()) this.#erase();
      while(this.#line.length && !blank()) this.#erase();
      return;
    }

    if(is(VKILL)) {
      if(lflag & ECHOE) while(this.#line.length) this.#erase();
      else if(lflag & ECHO && lflag & ECHOK) this.#echo.push(10);

      this.#line = [];
      return;
    }

    if(is(VEOF)) {
      this.#queue.push(this.#line.length ? new Uint8Array(this.#line) : null);
      this.#line = [];
      return;
    }

    if(!this.#line.length) {
      /* the column after the echo still pending is where the line starts */
      this.#flushEcho();
      this.#start = this.#column;
    }

    this.#line.push(b);

    if(b == 10 || is(VEOL)) {
      if(lflag & (ECHO | ECHONL)) this.#echo.push(b);

      this.#queue.push(new Uint8Array(this.#line));
      this.#line = [];
    } else if(lflag & ECHO) this.#echoChar(b);
  }
}

/* the program's end of a Pty, made by it and not by the caller
 *
 *   onSignal   function(name): SIGINT, SIGQUIT, SIGTSTP, SIGWINCH, SIGHUP */
export class PtySlave {
  onSignal = null;

  #tty;
  #saved;

  constructor(tty) {
    this.#tty = tty;
  }

  get columns() {
    return this.#tty.columns;
  }

  get rows() {
    return this.#tty.rows;
  }

  /* read(max): like read(2) on a non-blocking terminal
   *
   *   Number  max   most bytes to return
   *
   *   returns  Uint8Array, empty at the end of input, null when it would block */
  read(max = 4096) {
    return this.#tty.take(max);
  }

  /* readAsync(max): the next read(max) that does not block
   *
   *   returns  Promise of a Uint8Array, empty at the end of input */
  readAsync(max = 4096) {
    return this.#tty.readAsync(max);
  }

  /* for await(const chunk of pty.slave), ends at the end of input */
  async *[Symbol.asyncIterator]() {
    let data;

    while((data = await this.readAsync()).length) yield data;
  }

  /* write(data): output of the program, a string or bytes
   *
   *   returns  Number of bytes taken, 0 once either end is closed */
  write(data) {
    return this.#tty.output(toBytes(data));
  }

  /* true once after a SIGINT, for a program that polls instead of taking
   * onSignal */
  interrupted() {
    const tty = this.#tty,
      was = tty.interrupted;

    tty.interrupted = false;

    return was;
  }

  /* a copy of { iflag, oflag, lflag, cc }, see the termios export */
  getAttr() {
    const { attr } = this.#tty;

    return { ...attr, cc: attr.cc.slice() };
  }

  /* setAttr(attr, { flush }): changes the members given, flush drops the
   * input not read yet */
  setAttr(attr, { flush = false } = {}) {
    this.#tty.setAttr(attr, flush);
  }

  /* setRaw(on): cfmakeraw, setRaw(false) puts the attributes back */
  setRaw(on = true) {
    if(!on) {
      if(this.#saved) this.setAttr(this.#saved);
      this.#saved = undefined;
      return;
    }

    const attr = this.getAttr();

    this.#saved ??= this.getAttr();
    attr.iflag &= ~(INLCR | IGNCR | ICRNL);
    attr.oflag &= ~OPOST;
    attr.lflag &= ~(ECHO | ECHONL | ICANON | ISIG | IEXTEN);
    attr.cc[VMIN] = 1;
    attr.cc[VTIME] = 0;
    this.setAttr(attr);
  }

  /* closes the program's end, the master's onClose runs */
  close() {
    const tty = this.#tty;

    if(tty.closed) return;

    tty.closed = true;
    tty.wake();
    tty.onClose?.();
  }
}

/* the master end, the side of a terminal emulator
 *
 *   Number   columns  width
 *   Number   rows     height
 *   Boolean  screen   keep a VirtualScreen of the output */
export class Pty {
  #tty;
  slave;

  constructor({ columns = 80, rows = 24, screen = true } = {}) {
    this.#tty = new Discipline(columns, rows, screen);
    this.slave = this.#tty.slave = new PtySlave(this.#tty);
  }

  get screen() {
    return this.#tty.screen;
  }

  get columns() {
    return this.#tty.columns;
  }

  get rows() {
    return this.#tty.rows;
  }

  get onData() {
    return this.#tty.onData;
  }

  /* onData = function(bytes): output goes there instead of being kept for
   * read(), what was kept goes there at once */
  set onData(fn) {
    this.#tty.onData = fn;

    const kept = fn ? this.#tty.drain() : EMPTY;

    if(kept.length) fn(kept);
  }

  get onClose() {
    return this.#tty.onClose;
  }

  set onClose(fn) {
    this.#tty.onClose = fn;
  }

  /* write(data): what the user types, a string or bytes. returns this */
  write(data) {
    this.#tty.input(toBytes(data));

    return this;
  }

  /* the output since the last read(), empty when there is none */
  read() {
    return this.#tty.drain();
  }

  /* new window size, the slave gets SIGWINCH when it differs */
  resize(columns, rows) {
    this.#tty.resize(columns, rows);
  }

  /* hangup: the slave gets SIGHUP, then the end of input */
  close() {
    this.#tty.hangup();
  }
}
