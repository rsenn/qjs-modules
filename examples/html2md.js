#!/usr/bin/env qjsm
import * as std from 'std';
import { isMainModule } from 'util';
import { XMLParser } from 'xml';

/**
 * Convert HTML/XML markup to Markdown, driven by XMLParser's typed events (for..of).
 *
 * Handles: h1–h6, p, br, b/strong, i/em, ul, ol, li, pre, table, a, img.
 * Dropped: script, style, svg and page chrome (see SKIP_TAGS). A document
 * with a <main> element is reduced to it.
 *
 * @param {string} input  HTML/XML source text
 * @returns {string}      Markdown output
 */
export function html2md(input) {
  const code = [];
  /* the parser drops a line break inside text, a space survives it */
  const source = extractPre(input, code).replace(/\s*\n\s*/g, ' ');
  const p = new XMLParser(source, { tolerant: true, selfClosingTags: VOID_TAGS });
  const stack = [];
  let md = '',
    skip = 0,
    cell = 0,
    pad = false,
    main = null,
    mainEnd = null;

  /* ends the output with at least count newlines. a list marker or a table cell stays on its line */
  function newline(count = 1) {
    if(cell || md == '' || /(^|\n)(-|\d+\.) $/.test(md)) return;

    const end = /[ \n]*$/.exec(md)[0];

    md = md.slice(0, md.length - end.length) + '\n'.repeat(Math.max(count, end.split('\n').length - 1));
    pad = false;
  }

  function ensureSpaceBefore() {
    if(md.length > 0 && !/[\s([]/.test(md[md.length - 1])) md += ' ';
    pad = false;
  }

  /* ends an inline construct, the space is taken back if punctuation follows */
  function inline(str) {
    md += str + ' ';
    pad = true;
  }

  /* closes emphasis, an empty one is removed */
  function close(marker) {
    md = md.replace(/ +$/, '');

    if(md.endsWith(marker)) md = md.slice(0, -marker.length);
    else inline(marker);
  }

  for(const ev of p) {
    switch (ev.type) {
      case XMLParser.ELEMENT_START: {
        const tag = ev.name.toLowerCase();
        const frame = { tag, attrs: {}, skip: SKIP_TAGS.has(tag) };
        const parent = stack[stack.length - 1];

        stack.push(frame);
        if(frame.skip) skip++;
        if(skip) break;

        if(tag === 'main' && main === null) main = md.length;

        if(/^h[1-6]$/.test(tag)) {
          newline(2);
          md += '#'.repeat(+tag[1]) + ' ';
        } else if(BLOCK_TAGS.has(tag)) {
          newline(2);
        } else if(tag === 'tr' || tag === 'dt' || tag === 'dd') {
          newline();
        } else if(tag === 'br') {
          newline();
        } else if(tag === 'th' || tag === 'td') {
          md = md.replace(/ +$/, '') + (cell++, md.endsWith('\n') || md == '' ? '| ' : ' | ');
          pad = false;
        } else if(tag === 'b' || tag === 'strong') {
          ensureSpaceBefore();
          md += '**';
        } else if(tag === 'i' || tag === 'em') {
          ensureSpaceBefore();
          md += '*';
        } else if(tag === 'li') {
          newline();
          if(parent && parent.tag === 'ol') md += (parent.count = (parent.count || 0) + 1) + '. ';
          else md += '- ';
        } else if(tag === 'a') {
          ensureSpaceBefore();
          frame.start = md.length;
        } else if(tag === 'img') {
          ensureSpaceBefore();
        }
        break;
      }

      case XMLParser.ATTRIBUTE: {
        const frame = stack[stack.length - 1];

        if(frame) frame.attrs[ev.name.toLowerCase()] = ev.value;
        break;
      }

      case XMLParser.TEXT: {
        if(skip) break;

        let text = ev.value
          .replace(/\s+/g, ' ')
          .replace(/[\u2018\u2019]/g, "'")
          .replace(/[\u201C\u201D\u00AB\u00BB]/g, '"');

        if(pad && /^ ?[.,;:!?)\]]/.test(text)) {
          md = md.slice(0, -1);
          text = text.trimStart();
        }

        if(md == '' || /[ \n]$/.test(md)) text = text.trimStart();

        if(text) {
          md += text;
          pad = false;
        }
        break;
      }

      case XMLParser.ELEMENT_END: {
        const frame = stack.pop();
        if(!frame) break;

        const { tag, attrs } = frame;

        if(skip) {
          if(frame.skip) skip--;
          break;
        }

        if(tag === 'main') mainEnd ??= md.length;

        if(/^h[1-6]$/.test(tag) || BLOCK_TAGS.has(tag)) {
          newline(2);
        } else if(tag === 'pre') {
          const block = code[attrs['data-code']];

          if(block) {
            /* a label holding just the language name repeats the fence */
            if(block.lang) md = md.replace(new RegExp(`(^|\\n)${block.lang}\\s*$`, 'i'), '$1');

            newline(2);
            md += '```' + block.lang + '\n' + block.text + '\n```\n\n';
          }
        } else if(tag === 'th' || tag === 'td') {
          cell--;
        } else if(tag === 'tr') {
          const row = md.slice(md.lastIndexOf('\n') + 1);

          if(row.startsWith('| ')) {
            md = md.replace(/ +$/, '') + ' |\n';

            const table = stack.findLast(f => f.tag === 'table');

            if(table && !table.head) {
              table.head = true;
              md += '|' + ' --- |'.repeat(row.split(' | ').length) + '\n';
            }
          }
        } else if(tag === 'b' || tag === 'strong') {
          close('**');
        } else if(tag === 'i' || tag === 'em') {
          close('*');
        } else if(tag === 'li') {
          newline();
        } else if(tag === 'ul' || tag === 'ol' || tag === 'dl' || tag === 'table') {
          newline(2);
        } else if(tag === 'a') {
          const text = md.slice(frame.start).trim(),
            href = attrs.href || '';

          md = md.slice(0, frame.start);

          /* an anchor without text is nothing, a self link in a heading is its text */
          if(!text) break;

          if(href.startsWith('#') && stack.some(f => /^h[1-6]$/.test(f.tag))) inline(text);
          else inline(`[${text}](${href})`);
        } else if(tag === 'img') {
          md += `![${attrs.alt ?? ''}](${attrs.src || ''})`;
          newline(2);
        }
        break;
      }
    }
  }

  if(main !== null) md = md.slice(main, mainEnd ?? md.length);

  return md.replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

const VOID_TAGS = ['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr'];

const SKIP_TAGS = new Set(['aside', 'button', 'dialog', 'footer', 'head', 'nav', 'noscript', 'script', 'select', 'style', 'svg', 'template', 'textarea', 'title']);

const BLOCK_TAGS = new Set(['article', 'blockquote', 'div', 'header', 'main', 'p', 'section']);

/* extractPre: replaces the content of each <pre> with an index into code.
 * XMLParser drops whitespace between elements, which a code block needs. */
function extractPre(input, code) {
  return String(input).replace(/(<pre\b[^>]*>)([\s\S]*?)<\/pre\s*>/gi, (match, open, body) => {
    const lang = /(?:\bbrush:\s*|\blang(?:uage)?-)([\w+#-]+)/.exec(open + body.slice(0, 200))?.[1] ?? '';
    const text = body
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/?[a-z][^>]*>/gi, '')
      .replace(/&#?\w+;/g, decodeEntity)
      .replace(/^\r?\n/, '')
      .replace(/\s+$/, '');

    return `<pre data-code="${code.push({ lang, text }) - 1}"></pre>`;
  });
}

function decodeEntity(entity) {
  for(const ev of new XMLParser(`<a>${entity}</a>`, { tolerant: true })) if(ev.type === XMLParser.TEXT) return ev.value;

  return ' ';
}

const isUrl = arg => /^https?:\/\//i.test(arg);

function load(arg) {
  const html = isUrl(arg) ? std.urlGet(arg) : std.loadFile(arg);

  if(html == null) throw new Error(`cannot ${isUrl(arg) ? 'fetch' : 'read'} '${arg}'`);

  return html;
}

function usage() {
  std.err.puts(`Usage: ${scriptArgs[0]} <file|URL>...\n\nConvert HTML files or http(s) URLs to Markdown on stdout.\n`);
}

function main(...args) {
  if(args.length == 0 || args.includes('-h') || args.includes('--help')) {
    usage();
    return args.length == 0 ? 1 : 0;
  }

  const out = [];
  let status = 0;

  for(const arg of args) {
    try {
      out.push(html2md(load(arg)));
    } catch(e) {
      std.err.puts(`${scriptArgs[0]}: ${arg}: ${e.message}\n`);
      status = 1;
    }
  }

  std.out.puts(out.join('\n'));
  return status;
}

if(isMainModule(import.meta.url)) std.exit(main(...scriptArgs.slice(1)));
