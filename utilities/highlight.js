#!/usr/bin/env qjsm
/* highlight.js: syntax-highlight source files, the lexer is chosen by the
 * file name.
 *
 * writes ANSI colours to a terminal or HTML, -l lists the output formats. */
import { readFileSync } from 'fs';
import { getOpt } from 'util';
import { puts, exit, err, open, out as std_out } from 'std';
import { lexerFor } from 'lexers';
import { indexMap } from 'lexer/offsets.js';

/* Each lexer names its tokens differently, so rule names are mapped onto a small
 * fixed set of categories that every output format styles the same way. */
function classify({ type, lexeme }) {
  const t = (type ?? '').toLowerCase();

  if(/comment|preprocessor|directive|shebang/.test(t)) return 'comment';
  if(/regex|template/.test(t) || lexeme[0] == '`') return 'regex';
  if(t == 'keyword' || t == lexeme.toLowerCase()) return 'keyword';
  if(/numeric|number|integer|float/.test(t) || /^[+-]?\d/.test(lexeme)) return 'number';
  if((/string|literal|quoted/.test(t) && !/boolean|null/.test(t)) || lexeme[0] == '"' || lexeme[0] == "'") return 'string';
  if(/identifier|name/.test(t) || /^\$[@*#?!]$/.test(lexeme)) return 'identifier';
  if(t == 'punctuator' || /^[^\w\s]+$/.test(lexeme)) return 'punct';
  return 'other';
}

/* An uncategorised lexeme (shell `x="a $FOO"`) is split into its parts: backticks,
 * quoted strings, identifiers and punctuation get a category, whitespace stays 'other'.
 * `state.quote` carries an unterminated quote over to the next lexeme. */
function* refine(text, state) {
  const re = /(\s+)|(`[^`]*`)|(["'])|(\$(?:[A-Za-z_]\w*|\d|[@*#?!])|[A-Za-z_]\w*)|(\d+)|((?:[^\w\s"'`$]|\$(?![A-Za-z_\d@*#?!]))+)/gy;
  const cats = [, 'other', 'regex', 'string', 'identifier', 'number', 'punct'];
  let pos = 0, m;

  while(pos < text.length) {
    if(state.quote) {
      let i = pos;

      while(i < text.length && text[i] != state.quote) i += text[i] == '\\' && state.quote == '"' ? 2 : 1;

      const closed = i < text.length && text[i] == state.quote;

      if(i < text.length) state.quote = null;
      const end = closed ? i + 1 : i;

      if(end > pos) yield ['string', text.slice(pos, end)];
      i = end;
      pos = i;
      continue;
    }

    re.lastIndex = pos;
    if(!(m = re.exec(text))) break;

    if(m[3]) state.quote = m[3];
    else {
      yield [cats[m.findIndex((v, i) => i && v !== undefined)], m[0]];
      pos = re.lastIndex;
      continue;
    }
    yield ['string', m[3]];
    pos = re.lastIndex;
  }

  if(pos < text.length) yield ['other', text.slice(pos)];
}

/* Some lexers (xml, bnf) skip whitespace instead of emitting it as a token, so the gaps
 * between tokens are filled back in from the source text to keep the output lossless. */
function* tokens(str, lexer) {
  const state = { quote: null },
    at = indexMap(str);
  let pos = 0;

  for(const tok of lexer) {
    const start = at(tok.loc.charOffset);

    if(start > pos) yield* refine(str.slice(pos, start), state);

    const cat = classify(tok);

    if(cat == 'other') yield* refine(tok.lexeme, state);
    else yield [cat, tok.lexeme];

    pos = at(tok.loc.charOffset + tok.charLength);
  }

  if(pos < str.length) yield ['other', str.slice(pos)];
}

const AnsiColors = {
  keyword: '\x1b[1;31m',
  identifier: '\x1b[1;33m',
  comment: '\x1b[1;32m',
  string: '\x1b[1;36m',
  number: '\x1b[1;34m',
  punct: '\x1b[1;36m',
  regex: '\x1b[1;35m',
  other: '\x1b[0;37m',
};

/* One palette feeds every non-legacy format; the 8-colour `ansi` format keeps AnsiColors
 * because the basic terminal palette can't be derived from RGB. */
const Palette = {
  keyword: '#d73a49',
  identifier: '#b08800',
  comment: '#6a737d',
  string: '#032f62',
  number: '#005cc5',
  punct: '#032f62',
  regex: '#6f42c1',
  other: '#24292e',
};

const Categories = Object.keys(Palette);
const rgb = cat => [1, 3, 5].map(i => parseInt(Palette[cat].substr(i, 2), 16));
const cube = c => Math.round((c / 255) * 5);

const escapeHtml = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/* RTF is 7-bit: non-ASCII becomes \uN? with N a signed UTF-16 code unit. */
const escapeRtf = s =>
  s.replace(/[\\{}\n\t]|[^\x00-\x7f]/g, ch => {
    if(ch == '\n') return '\\par\n';
    if(ch == '\t') return '\\tab ';
    if(ch < '\x80') return '\\' + ch;

    const unit = ch.charCodeAt(0);
    return `\\u${unit > 32767 ? unit - 65536 : unit}?`;
  });

/* the color is reset and re-applied on every line, so a pager that drops SGR state
 * at a newline still colors the lines of a multiline token. */
const ansiWrap = (start, text) => text.split('\n').map(l => (l ? start + l + '\x1b[0m' : l)).join('\n');
const ansiFg = (code, text) => ansiWrap(`\x1b[${code}m`, text);

/* A format is a set of string-returning hooks: head/foot wrap the whole output,
 * begin/end wrap each file, token renders one classified lexeme. opts holds the
 * command-line flags. */
const Formats = {
  ansi: {
    description: 'ANSI escape codes for the terminal (8 colors)',
    head: () => '',
    begin: () => '',
    token: (cat, text) => ansiWrap(AnsiColors[cat], text),
    end: () => '\n',
    foot: () => '',
  },
  ansi256: {
    description: 'ANSI escape codes, 256-color palette',
    head: () => '',
    begin: () => '',
    token: (cat, text) => {
      const [r, g, b] = rgb(cat);
      return ansiFg(`38;5;${16 + 36 * cube(r) + 6 * cube(g) + cube(b)}`, text);
    },
    end: () => '\n',
    foot: () => '',
  },
  truecolor: {
    description: 'ANSI escape codes, 24-bit color',
    head: () => '',
    begin: () => '',
    token: (cat, text) => ansiFg('38;2;' + rgb(cat).join(';'), text),
    end: () => '\n',
    foot: () => '',
  },
  html: {
    description: 'standalone HTML page, colors as CSS classes (--fragment: bare <pre>, inline styles)',
    head: opts =>
      opts.fragment
        ? ''
        : '<!DOCTYPE html>\n<html><head><meta charset="utf-8"><title>highlight</title>\n<style>\n' +
          'pre.hl { padding: 1em; overflow: auto; background: #f6f8fa; color: #24292e; }\n' +
          Categories.map(cat => `.hl .${cat} { color: ${Palette[cat]}; }`).join('\n') +
          '\n.hl .comment { font-style: italic; }\n</style></head><body>\n',
    begin: (file, opts) => (opts.fragment ? '<pre class="hl">' : `<h3>${escapeHtml(file)}</h3>\n<pre class="hl">`),
    token: (cat, text, opts) => {
      if(cat == 'other') return escapeHtml(text);

      return opts.fragment ? `<span style="color:${Palette[cat]}">${escapeHtml(text)}</span>` : `<span class="${cat}">${escapeHtml(text)}</span>`;
    },
    end: () => '</pre>\n',
    foot: opts => (opts.fragment ? '' : '</body></html>\n'),
  },
  json: (() => {
    let files = 0,
      tokens = 0;

    return {
      description: 'JSON array, one {file, tokens: [{category, text}]} object per file',
      head: () => '[',
      begin: file => {
        tokens = 0;
        return `${files++ ? ',\n' : ''}{"file":${JSON.stringify(file)},"tokens":[`;
      },
      token: (cat, text) => (tokens++ ? ',' : '') + JSON.stringify({ category: cat, text }),
      end: () => ']}',
      foot: () => ']\n',
    };
  })(),
  rtf: {
    description: 'Rich Text Format with a color table, pastes into word processors',
    head: () =>
      '{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Courier New;}}{\\colortbl;' +
      Categories.map(cat => {
        const [r, g, b] = rgb(cat);
        return `\\red${r}\\green${g}\\blue${b};`;
      }).join('') +
      '}\\f0\\fs20\n',
    begin: file => `{\\b ${escapeRtf(file)}}\\par\n`,
    token: (cat, text) => `{\\cf${Categories.indexOf(cat) + 1} ${escapeRtf(text)}}`,
    end: () => '\\par\n',
    foot: () => '}\n',
  },
};

function usage(exitCode) {
  puts(
    `Usage: ${scriptArgs[0]} [OPTIONS] <files...>\n\n` +
      `Syntax-highlights files using the lexers in lib/lexer/, chosen by file name.\n\n` +
      `  -f, --format NAME  output format (default: ansi, see --list)\n` +
      `  -F, --fragment     html: emit only the <pre>, with inline styles\n` +
      `  -o, --output FILE  write to FILE instead of stdout\n` +
      `  -l, --list         list output formats\n` +
      `  -h, --help         show this help\n`,
  );
  exit(exitCode);
}

function listFormats() {
  for(const [name, { description }] of Object.entries(Formats)) puts(`${name.padEnd(10)} ${description}\n`);
  exit(0);
}

function main(...args) {
  const params = getOpt(
    {
      help: [false, () => usage(0), 'h'],
      list: [false, listFormats, 'l'],
      format: [true, null, 'f'],
      fragment: [false, null, 'F'],
      output: [true, null, 'o'],
      '@': 'files',
    },
    args,
  );

  const files = params['@'];
  const format = Formats[params.format ?? 'ansi'];

  if(!format) {
    err.puts(`unknown format '${params.format}', see --list\n`);
    exit(1);
  }

  if(!files.length) usage(1);

  const out = params.output ? open(params.output, 'w+') : std_out;
  const opts = { fragment: !!params.fragment };
  let failed = false;

  out.puts(format.head(opts));

  for(const file of files) {
    const make = lexerFor(file);

    if(!make) {
      err.puts(`${file}: no lexer for this file type\n`);
      failed = true;
      continue;
    }

    try {
      const str = readFileSync(file, 'utf-8');
      const lexed = [...tokens(str, make(str, file))];
      const parts = [format.begin(file, opts)];

      for(const [category, text] of lexed) parts.push(format.token(category, text, opts));

      parts.push(format.end(file, opts));
      out.puts(parts.join(''));
    } catch(error) {
      err.puts(`${file}: ${error.message}\n`);
      failed = true;
    }
  }

  out.puts(format.foot(opts));
  out.flush();

  if(failed) exit(1);
}

main(...scriptArgs.slice(1));
