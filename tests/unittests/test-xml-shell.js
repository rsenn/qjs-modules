/* utilities/xml-shell.js: documents given as http URLs, needs qjs-lws */
import { spawn } from 'node:child_process';
import { assert, eq, tests } from '../../lib/tinytest.js';

/* runs the shell on arg, feeds it input, resolves to its status and output */
function shell(arg, input, ...options) {
  const child = spawn(process.argv[0], ['utilities/xml-shell.js', arg, ...options], { timeout: 30000 });
  let output = '';

  child.stdout.on('data', data => (output += data));
  child.stderr.on('data', data => (output += data));
  child.stdin.end(input);

  return new Promise(resolve => child.on('close', status => resolve({ status, output })));
}

if(typeof globalThis.Bun?.serve != 'function') {
  console.log('SKIP: no Bun.serve (qjs-lws not installed)');
  process.exit(0);
}

/* gzip of <root><item>zipped text</item></root> with an XML declaration */
const zipped = Uint8Array.from(atob('H4sIAAAAAAACA7Oxr8jNUShLLSrOzM+zVTLUM1Cyt7Mpys8vsbPJLEnNtavKLChITVEoSa0osdEHi9jog6UBMDfLVToAAAA='), c => c.charCodeAt(0));
const gzip = { headers: { 'content-encoding': 'gzip' } };

const server = Bun.serve({
  port: 0,
  fetch: req => req.url.endsWith('/zip.xml') ? new Response(zipped, gzip) : (req.url.endsWith('/doc.xml') ? new Response('<?xml version="1.0"?><root><item id="from-server">text of item</item></root>') : new Response('nope', { status: 404 })),
});
const base = `http://127.0.0.1:${server.port}`;

await tests({
  async 'loads a document from a URL'() {
    const { status, output } = await shell(`${base}/doc.xml`, 'Q("item")\n\\q\n');

    eq(status, 0);
    assert(output.includes('from-server'), output);
  },
  async '-e prints the value of an expression and exits'() {
    const { status, output } = await shell(`${base}/doc.xml`, '', '-e', 'document.querySelector("item").innerText');

    eq(status, 0);
    eq(output, 'text of item\n');
  },
  async '-s prints the text of the selected node, fails without a match'() {
    const found = await shell(`${base}/doc.xml`, '', '-s', 'root > item');

    eq(found.status, 0);
    eq(found.output, 'text of item\n');

    const missing = await shell(`${base}/doc.xml`, '', '-s', 'nothing');

    eq(missing.status, 1);
    assert(missing.output.includes("no node matches 'nothing'"), missing.output);
  },
  async '-e and -s run for every argument, going on after a failure'() {
    const url = `${base}/doc.xml`;
    const all = await shell(url, '', url, '-s', 'item', '-e', 'documents.length');

    eq(all.status, 0);
    /* -e values are coloured */
    eq(all.output.replace(/\x1b\[[\d;]*m/g, ''), `${url} 1\n${url} text of item\n${url} 2\n${url} text of item\n`);

    const some = await shell(`${base}/missing.xml`, '', url, '-s', 'item');

    eq(some.status, 1);
    assert(some.output.includes('HTTP 404'), some.output);
    assert(some.output.includes('text of item'), some.output);
  },
  async 'reads a gzip response for every argument'() {
    const url = `${base}/zip.xml`;
    const { status, output } = await shell(url, '', url, url, '-s', 'item');

    eq(status, 0);
    eq(output, `${url} zipped text\n`.repeat(3));
  },
  async 'prefixes each line with the file name when there are several'() {
    const file = 'tests/fixtures/xml-shell-lines.xml';
    const { status, output } = await shell(file, '', file, '-e', '["one", "two"].join(String.fromCharCode(10))');

    eq(status, 0);
    eq(output, `${file}: one\n${file}: two\n`.repeat(2));
  },
  async 'aligns the results in one column on a terminal'() {
    const file = 'tests/fixtures/xml-shell-lines.xml';
    /* script gives the shell a terminal, which ends lines with CR LF */
    const command = `${process.argv[0]} utilities/xml-shell.js ${file} ./${file} -s item`;
    const child = spawn('script', ['-qec', command, '/dev/null'], { timeout: 30000 });
    let output = '';

    child.stdout.on('data', data => (output += data));
    child.stdin.end();

    eq(await new Promise(resolve => child.on('close', resolve)), 0);
    eq(output.replace(/\r/g, ''), `${file}:   one\n./${file}: one\n`);
  },
  async '--help lists the options and exits'() {
    const { status, output } = await shell('--help', '');

    eq(status, 0);
    assert(output.includes('--selector SELECTOR'), output);
  },
  async 'fails on an HTTP error status'() {
    const { status, output } = await shell(`${base}/missing.xml`, '\\q\n');

    eq(status, 1);
    assert(output.includes('HTTP 404'), output);
  },
});

server.stop();
process.exit(0);
