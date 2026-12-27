/* terminal/capture.js: record(), Recorder and VirtualScreen: what a program
 * writes, as screenshots and as an asciinema .cast.
 * depends on: terminal/core (charWidth, windowSize), terminal/internal.js (CSI,
 * TextDecoder, tapTtyWrite, ttyWriting).
 * rule: a screenshot is the recorded bytes applied to a virtual screen, the
 * real terminal is never read. */

import { charWidth, windowSize } from 'terminal/core';
import { CSI, TextDecoder, tapTtyWrite, ttyCapture, ttyRecord, ttyWriting } from 'terminal/internal';

/* one complete sequence, and the unfinished tail a later write may complete */
const CSI_SEQ = /\x1b\[([0-?]*)([ -\/]*)([@-~])/y;
const STRING_SEQ = /\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)/y;
const ESC_SEQ = /\x1b([ -\/]*)([0-OQ-WYZ\\`-~])/y;
const UNFINISHED = /^\x1b(?:\[[0-?]*[ -\/]*|[\]PX^_][^\x07\x1b]*\x1b?|[ -\/]*)$/;

/* SGR parameter that sets an attribute -> the ones that clear it */
const ATTRIBUTES = { 1: [22], 2: [22], 3: [23], 4: [24], 5: [25], 7: [27], 8: [28], 9: [29] };

const plainPen = () => ({ attributes: new Set(), fg: '', bg: '' });

/* applies the parameters of one SGR sequence to pen */
function applySgr(pen, params) {
  const p = params.split(';').map(Number);

  for(let i = 0; i < p.length; i++) {
    const c = p[i];

    if(c == 0) Object.assign(pen, plainPen());
    else if(c in ATTRIBUTES) pen.attributes.add(c);
    else if((c >= 30 && c <= 37) || (c >= 90 && c <= 97)) pen.fg = String(c);
    else if((c >= 40 && c <= 47) || (c >= 100 && c <= 107)) pen.bg = String(c);
    else if(c == 39) pen.fg = '';
    else if(c == 49) pen.bg = '';
    else if(c == 38 || c == 48) {
      const n = p[i + 1] == 5 ? 3 : p[i + 1] == 2 ? 5 : 1;

      pen[c == 38 ? 'fg' : 'bg'] = n > 1 ? p.slice(i, i + n).join(';') : '';
      i += n - 1;
    } else for(const a in ATTRIBUTES) if(ATTRIBUTES[a].includes(c)) pen.attributes.delete(+a);
  }
}

const penStyle = pen => [...pen.attributes, pen.fg, pen.bg].filter(x => x !== '').join(';');

/**
 * VirtualScreen: a terminal screen in memory.
 *
 *   const screen = new VirtualScreen({ columns: 20, rows: 3 });
 *   screen.write('\x1b[31mhello\x1b[0m\x1b[1;1HJ');
 *   screen.text()                 // 'Jello\n\n'
 *   screen.text({ ansi: true })   // the same with the colors
 *
 * applies cursor moves, erases, scrolling, the scroll region, the alternate
 * screen, autowrap and SGR, and skips every other sequence. a newline also
 * returns the carriage, as a tty does.
 */
export class VirtualScreen {
  #columns;
  #rows;
  #cells;
  #x = 0;
  #y = 0;
  #top = 0;
  #bottom;
  #pen = plainPen();
  #style = '';
  #pending = '';
  #wrapNext = false;
  #autowrap = true;
  #newline;
  #saved;
  #main;
  #spare;

  /* newline: a line feed returns the cursor too, as on a tty with ONLCR.
   * false for bytes that went through a line discipline already */
  constructor({ columns = 80, rows = 24, newline = true } = {}) {
    this.#newline = newline;
    this.#columns = columns;
    this.#rows = rows;
    this.#bottom = rows - 1;
    this.#cells = this.#blankScreen();
  }

  get columns() {
    return this.#columns;
  }

  get rows() {
    return this.#rows;
  }

  /* feeds output, a sequence may be split across two calls. returns this */
  write(data) {
    const s = this.#pending + data;

    this.#pending = '';

    for(let i = 0; i < s.length; ) {
      const code = s.codePointAt(i);

      if(code == 27) {
        const used = this.#escape(s, i);

        if(used == 0) {
          this.#pending = s.slice(i);
          break;
        }

        i += used;
        continue;
      }

      if(code >= 32 && code < 127) {
        i = this.#printAscii(s, i);
        continue;
      }

      const ch = String.fromCodePoint(code);

      if(code < 32 || (code >= 127 && code < 160)) this.#control(ch);
      else this.#print(ch);

      i += ch.length;
    }

    return this;
  }

  /* cuts or pads to the new size, lines are not reflowed. a lower screen
   * loses rows from the top when the cursor would not fit */
  resize(columns, rows) {
    const drop = y => Math.max(0, y - rows + 1),
      fit = (screen, from) => Array.from({ length: rows }, (_, y) => Array.from({ length: columns }, (_, x) => screen[from + y]?.[x] ?? { ch: ' ', style: '' })),
      from = drop(this.#y);

    this.#cells = fit(this.#cells, from);
    this.#y -= from;

    if(this.#main) {
      const { cursor } = this.#main,
        n = drop(cursor?.y ?? 0);

      this.#main.cells = fit(this.#main.cells, n);
      if(cursor) cursor.y -= n;
    }

    this.#columns = columns;
    this.#rows = rows;
    this.#top = 0;
    this.#bottom = rows - 1;
    this.#move(this.#x, this.#y);
  }

  /* text({ ansi }): the screen as rows joined by newlines
   *
   *   screen.text()                 // trailing blanks cut
   *   screen.text({ ansi: true })   // SGR sequences kept */
  text({ ansi = false } = {}) {
    return this.#cells
      .map(row => {
        let end = row.length,
          out = '',
          style = '';

        while(end > 0 && row[end - 1].ch == ' ' && !(ansi && row[end - 1].style)) end--;

        for(const cell of row.slice(0, end)) {
          if(ansi && cell.style != style) {
            style = cell.style;
            out += CSI + (style ? '0;' + style : '0') + 'm';
          }

          out += cell.ch;
        }

        return style ? out + CSI + '0m' : out;
      })
      .join('\n');
  }

  /* a blank cell, it takes the current background. blanks of one background
   * are one object: a cell is replaced, never changed */
  #blank() {
    const style = this.#pen.bg;

    if(this.#spare?.style !== style) this.#spare = { ch: ' ', style };

    return this.#spare;
  }

  #blankRow() {
    return new Array(this.#columns).fill(this.#blank());
  }

  #blankScreen() {
    return Array.from({ length: this.#rows }, () => this.#blankRow());
  }

  #move(x, y) {
    this.#x = Math.max(0, Math.min(x, this.#columns - 1));
    this.#y = Math.max(0, Math.min(y, this.#rows - 1));
    this.#wrapNext = false;
  }

  /* up and down stop at the scroll region when the cursor is inside it */
  #vertical(n) {
    const lo = this.#y >= this.#top ? this.#top : 0,
      hi = this.#y <= this.#bottom ? this.#bottom : this.#rows - 1;

    this.#move(this.#x, Math.max(lo, Math.min(this.#y + n, hi)));
  }

  /* moves the rows from top to the region's bottom up by n, down for -n */
  #scroll(n, top = this.#top) {
    const height = this.#bottom - top + 1;

    for(let i = 0; i < Math.min(Math.abs(n), height); i++) {
      this.#cells.splice(n > 0 ? top : this.#bottom, 1);
      this.#cells.splice(n > 0 ? this.#bottom : top, 0, this.#blankRow());
    }
  }

  #lineFeed() {
    if(this.#y == this.#bottom) this.#scroll(1);
    else if(this.#y < this.#rows - 1) this.#y++;

    this.#wrapNext = false;
  }

  #control(ch) {
    if(ch == '\n') {
      if(this.#newline) this.#x = 0;

      this.#lineFeed();
    } else if(ch == '\r') this.#move(0, this.#y);
    else if(ch == '\b') this.#move(this.#x - 1, this.#y);
    else if(ch == '\t') this.#move((this.#x & ~7) + 8, this.#y);
  }

  /* overwriting one half of a wide character blanks the other half */
  #split(x, y) {
    const row = this.#cells[y];

    if(row[x]?.ch === '' && x > 0) row[x - 1] = { ch: ' ', style: row[x - 1].style };
    if(row[x + 1]?.ch === '') row[x + 1] = { ch: ' ', style: row[x + 1].style };
  }

  #print(ch) {
    const width = charWidth(ch);

    /* a combining mark joins the character before the cursor */
    if(width == 0) {
      const row = this.#cells[this.#y];
      let x = this.#wrapNext ? this.#x : this.#x - 1;

      if(row[x]?.ch === '') x--;
      if(row[x]) row[x] = { ch: row[x].ch + ch, style: row[x].style };
      return;
    }

    if(this.#autowrap && (this.#wrapNext || this.#x + width > this.#columns)) {
      this.#x = 0;
      this.#lineFeed();
    }

    const x = Math.max(0, Math.min(this.#x, this.#columns - width)),
      row = this.#cells[this.#y],
      style = this.#style;

    this.#split(x, this.#y);
    row[x] = { ch, style };

    if(width == 2) {
      this.#split(x + 1, this.#y);
      row[x + 1] = { ch: '', style };
    }

    /* the cursor stays in the last column until the next character arrives */
    this.#wrapNext = x + width >= this.#columns;
    this.#x = this.#wrapNext ? this.#columns - 1 : x + width;
  }

  /* #print() for the run of printable ASCII at s[i], one cell each, without
   * a width lookup. returns the index past it */
  #printAscii(s, i) {
    const columns = this.#columns,
      style = this.#style;
    let row = this.#cells[this.#y];

    for(; i < s.length; i++) {
      const code = s.charCodeAt(i);

      if(code < 32 || code >= 127) break;

      if(this.#autowrap && (this.#wrapNext || this.#x >= columns)) {
        this.#x = 0;
        this.#lineFeed();
        row = this.#cells[this.#y];
      }

      const x = this.#x < columns ? this.#x : columns - 1;

      if(x > 0 && row[x].ch === '') row[x - 1] = { ch: ' ', style: row[x - 1].style };
      if(row[x + 1]?.ch === '') row[x + 1] = { ch: ' ', style: row[x + 1].style };

      row[x] = { ch: s[i], style };
      this.#wrapNext = x + 1 >= columns;
      this.#x = this.#wrapNext ? columns - 1 : x + 1;
    }

    return i;
  }

  /* handles the sequence at s[i], returns its length, 0 when unfinished */
  #escape(s, i) {
    let m;

    CSI_SEQ.lastIndex = STRING_SEQ.lastIndex = ESC_SEQ.lastIndex = i;

    if((m = CSI_SEQ.exec(s))) {
      this.#csi(m[1], m[2], m[3]);
      return m[0].length;
    }

    if((m = STRING_SEQ.exec(s))) return m[0].length;

    if((m = ESC_SEQ.exec(s))) {
      if(!m[1]) this.#esc(m[2]);
      return m[0].length;
    }

    return UNFINISHED.test(s.slice(i)) ? 0 : 1;
  }

  /* the cursor and pen, as ESC 7 and ?1049 keep them */
  #cursor() {
    return { x: this.#x, y: this.#y, pen: { ...this.#pen, attributes: new Set(this.#pen.attributes) } };
  }

  #restore(saved) {
    const { x = 0, y = 0, pen = plainPen() } = saved ?? {};

    this.#pen = { ...pen, attributes: new Set(pen.attributes) };
    this.#style = penStyle(this.#pen);
    this.#move(x, y);
  }

  #esc(final) {
    if(final == '7') this.#saved = this.#cursor();
    else if(final == '8') this.#restore(this.#saved);
    else if(final == 'c') {
      this.#pen = plainPen();
      this.#style = '';
      this.#cells = this.#blankScreen();
      this.#main = this.#saved = undefined;
      this.#top = 0;
      this.#bottom = this.#rows - 1;
      this.#autowrap = true;
      this.#move(0, 0);
    }
  }

  /* CSI ? mode h and l */
  #mode(mode, set) {
    if(mode == 7) this.#autowrap = set;
    else if(mode == 47 || mode == 1047 || mode == 1049) {
      if(set && !this.#main) {
        this.#main = { cells: this.#cells, cursor: mode == 1049 ? this.#cursor() : undefined };
        this.#cells = this.#blankScreen();
      } else if(!set && this.#main) {
        const { cells, cursor } = this.#main;

        this.#cells = cells;
        this.#main = undefined;
        if(cursor) this.#restore(cursor);
      }
    }
  }

  #csi(params, intermediate, final) {
    if(intermediate) return;

    if(params[0] == '?') {
      if(final == 'h' || final == 'l') for(const mode of params.slice(1).split(';')) this.#mode(+mode, final == 'h');
      return;
    }

    /* < = > mark private sequences, the kitty keyboard ones among them */
    if(/^[<=>]/.test(params)) return;

    if(final == 'm') {
      applySgr(this.#pen, params);
      this.#style = penStyle(this.#pen);
      return;
    }

    const [a, b] = params.split(';').map(Number),
      n = a || 1;

    switch (final) {
      case 'A':
        this.#vertical(-n);
        break;
      case 'B':
        this.#vertical(n);
        break;
      case 'C':
        this.#move(this.#x + n, this.#y);
        break;
      case 'D':
        this.#move(this.#x - n, this.#y);
        break;
      case 'E':
        this.#x = 0;
        this.#vertical(n);
        break;
      case 'F':
        this.#x = 0;
        this.#vertical(-n);
        break;
      case 'G':
        this.#move(n - 1, this.#y);
        break;
      case 'd':
        this.#move(this.#x, n - 1);
        break;
      case 'H':
      case 'f':
        this.#move((b || 1) - 1, n - 1);
        break;
      case 'J':
        this.#eraseDisplay(a || 0);
        break;
      case 'K':
        this.#eraseLine(a || 0);
        break;
      case 'L':
      case 'M':
        if(this.#y >= this.#top && this.#y <= this.#bottom) {
          this.#scroll(final == 'M' ? n : -n, this.#y);
          this.#move(0, this.#y);
        }

        break;
      case 'S':
        this.#scroll(n);
        break;
      case 'T':
        this.#scroll(-n);
        break;
      case 'r': {
        const top = n - 1,
          bottom = Math.min(b || this.#rows, this.#rows) - 1;

        if(top < bottom) {
          this.#top = top;
          this.#bottom = bottom;
          this.#move(0, 0);
        }

        break;
      }
      case 's':
        this.#saved = this.#cursor();
        break;
      case 'u':
        this.#restore(this.#saved);
        break;
    }
  }

  /* blanks columns from to end, end excluded, of row y */
  #erase(y, from, end) {
    if(from >= end) return;

    this.#split(from, y);
    this.#split(end - 1, y);

    for(let x = from; x < end; x++) this.#cells[y][x] = this.#blank();
  }

  /* 0: cursor to end of line, 1: start to cursor, 2: the whole line */
  #eraseLine(n) {
    this.#erase(this.#y, n == 0 ? this.#x : 0, n == 1 ? this.#x + 1 : this.#columns);
    this.#wrapNext = false;
  }

  /* 0: cursor to end of screen, 1: start to cursor, 2: everything.
   * 3 erases the scrollback, there is none */
  #eraseDisplay(n) {
    if(n > 2) return;

    for(let y = 0; y < this.#rows; y++) if(n == 2 || (n == 0 ? y > this.#y : y < this.#y)) this.#erase(y, 0, this.#columns);

    if(n != 2) this.#eraseLine(n);
    this.#wrapNext = false;
  }
}

const fdOf = f => (typeof f == 'number' ? f : (f.fileno?.() ?? f.fd));

/**
 * Recorder: the output written to one terminal, made by record().
 *
 *   screenshot({ ansi })   the screen as it is now, see VirtualScreen#text
 *   cast()                 the recording as asciinema v2 text
 *   stop()                 ends the recording, both stay readable
 */
export class Recorder {
  #f;
  #screen;
  /* events the screen has seen, it is brought up to date on demand */
  #applied = 0;
  #size;
  #fixed;
  #header;
  #events = [];
  #start = Date.now();
  #time = 0;
  #untap;
  #unwrap;
  #stopped = false;
  #inside = false;
  /* one per recording, a character may be split across two writes */
  #decoder = new TextDecoder();
  /* misc's log of an fd or a std FILE, null elsewhere */
  #log = null;

  constructor(f, options = {}) {
    const { columns, rows } = options;
    const [w, h] = columns && rows ? [columns, rows] : windowSize(f);

    this.#f = f;
    this.#fixed = !!(columns && rows);
    this.#screen = new VirtualScreen({ columns: w, rows: h });
    this.#size = [w, h];
    this.#header = { version: 2, width: w, height: h, timestamp: Math.floor(this.#start / 1000) };

    const fd = fdOf(f);

    /* all: misc sees every byte of the fd, nothing is left to tap here */
    if(options.all) {
      if(!ttyCapture || fd === undefined) throw new Error('record: all: true needs a file descriptor, on qjsm');

      this.#log = ttyCapture(fd);
      return;
    }

    if(ttyRecord && fd !== undefined) this.#log = ttyRecord(fd);

    /* an object with a write of its own is not logged by misc */
    if(this.#log && !this.#log.logs(f)) {
      this.#log.close();
      this.#log = null;
    }

    this.#untap = tapTtyWrite((to, str) => {
      if(this.#log?.logs(to)) return;
      if(this.#inside || !(to === f || (fd !== undefined && fdOf(to) === fd))) return;

      this.#drain();
      this.#chunk(str);
    });

    /* a std FILE has both, console.log uses puts and process.stdout write */
    this.#unwrap = ['puts', 'write'].map(name => this.#wrap(name));
  }

  screenshot(options) {
    this.#drain();

    for(; this.#applied < this.#events.length; this.#applied++) {
      const [, code, data] = this.#events[this.#applied];

      if(code == 'o') this.#screen.write(data);
      else this.#screen.resize(...data.split('x').map(Number));
    }

    return this.#screen.text(options);
  }

  cast() {
    this.#drain();

    return [this.#header, ...this.#events].map(line => JSON.stringify(line) + '\n').join('');
  }

  stop() {
    if(this.#stopped) return;

    this.#drain();
    this.#log?.close();
    this.#stopped = true;
    this.#untap?.();
    for(const unwrap of this.#unwrap ?? []) unwrap();
  }

  /* records what goes through the stream's own method, console.log does */
  #wrap(name) {
    const f = this.#f,
      original = f?.[name];

    if(typeof original != 'function') return () => {};

    const own = Object.prototype.hasOwnProperty.call(f, name),
      wrapper = (...args) => {
        /* ttyWrite calls this method on node, its tap has the bytes then */
        const record = !this.#stopped && !ttyWriting && !this.#inside,
          inside = this.#inside;

        this.#inside = inside || record;

        try {
          const result = original.apply(f, args);

          if(record) this.#store(...args);

          return result;
        } finally {
          this.#inside = inside;
        }
      };

    f[name] = wrapper;

    return () => {
      if(f[name] !== wrapper) return;
      if(own) f[name] = original;
      else delete f[name];
    };
  }

  /* into misc's log, which keeps the order of the two, or straight to the
   * events. ignored by push() while ttyWrite calls this method */
  #store(data, offset, length) {
    if(data instanceof ArrayBuffer) data = new Uint8Array(data, typeof offset == 'number' ? offset : 0, typeof length == 'number' ? length : undefined);
    if(typeof data != 'string' && !ArrayBuffer.isView(data)) return;

    if(this.#log) this.#log.push(data);
    else this.#chunk(data);
  }

  /* moves misc's log into the events */
  #drain() {
    for(const [time, data, columns, rows] of this.#log?.read() ?? []) this.#chunk(new Uint8Array(data), time, columns && [columns, rows]);
  }

  /* a string or bytes written at time, size [columns, rows] of the terminal
   * then, without one it is asked for now */
  #chunk(data, time = Date.now(), size) {
    if(typeof data != 'string' && !ArrayBuffer.isView(data)) return;

    this.#output(typeof data == 'string' ? data : this.#decoder.decode(data, { stream: true }), time, size);
  }

  #event(code, data, time) {
    /* a clock set back must not make the times run backwards */
    this.#time = Math.max(this.#time, (time - this.#start) / 1000);
    this.#events.push([this.#time, code, data]);
  }

  #output(str, time, size) {
    if(!str) return;

    /* misc gives 0 for no terminal, which windowSize() answers with 80x24 */
    if(!this.#fixed && size !== 0) {
      const [w, h] = size ?? windowSize(this.#f);

      if(w != this.#size[0] || h != this.#size[1]) {
        this.#size = [w, h];
        this.#event('r', `${w}x${h}`, time);
      }
    }

    /* the tty turns \n into \r\n after this point, a player needs both */
    const data = String(str).replace(/\r?\n/g, '\r\n');

    this.#event('o', data, time);
  }
}

/**
 * record(f, { columns, rows }): records what this program writes to f
 *
 *   const rec = record(std.out);
 *   console.log('hello');
 *   rec.stop();
 *   rec.screenshot()     // 'hello\n\n...'
 *   rec.cast()           // for asciinema play
 *
 * seen are ttyWrite() on the same fd, which the terminal modules, repl and
 * readline use, and f.puts and f.write. with { all: true } (qjsm, Unix) a
 * pseudo-terminal is put in front of the fd, which sees printf and child
 * processes too. without columns and rows the size of
 * f is followed. the screen starts blank, earlier output is unknown.
 */
export const record = (f, options) => new Recorder(f, options);
