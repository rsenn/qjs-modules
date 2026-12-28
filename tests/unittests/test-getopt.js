import { getOpt } from '../../lib/util.js';
import { eq, tests } from '../../lib/tinytest.js';

const OPTIONS = () => ({
  types: [false, null, 't'],
  list: [false, null, 'l'],
  loc: [true, null, 'L'],
  pattern: [true, null, 'p'],
  '@': 'files',
});

const INPLACE = () => ({
  quiet: [false, null, 'q'],
  'in-place': ['[SUFFIX]', null, 'i'],
  output: [true, null, 'o'],
  '@': 'files',
});

tests({
  'getOpt() parses a long option with a value after a short flag'() {
    const r = getOpt(OPTIONS(), ['-t', '--loc', 'loc,range', 'f.c']);
    eq(r.types, true);
    eq(r.loc, 'loc,range');
    eq(r['@'].join(), 'f.c');
  },
  'getOpt() parses --name=value after a short flag'() {
    const r = getOpt(OPTIONS(), ['-t', '--pattern=^s$', 'f.c']);
    eq(r.pattern, '^s$');
    eq(r['@'].join(), 'f.c');
  },
  'getOpt() still parses short options after long ones'() {
    const r = getOpt(OPTIONS(), ['--loc', 'range', '-t', '-L', 'line', 'f.c']);
    eq(r.types, true);
    eq(r.loc, 'line');
    eq(r['@'].join(), 'f.c');
  },
  'getOpt() takes an optional argument only when it is attached'() {
    const parse = (...args) => {
      const r = getOpt(INPLACE(), [...args, 'f.c']);
      return [r.quiet, r['in-place'], r['@'].join()].join(' ');
    };

    eq(parse('-i'), ' true f.c');
    eq(parse('-i.bak'), ' .bak f.c');
    eq(parse('--in-place'), ' true f.c');
    eq(parse('--in-place=~'), ' ~ f.c');
    eq(parse('-qi'), 'true true f.c');
    eq(parse('-qi.orig'), 'true .orig f.c');
    eq(parse('-iq'), ' q f.c');
  },
  'getOpt() gives the rest of a cluster to the option with an argument'() {
    const r = getOpt(INPLACE(), ['-qofile', 'f.c']);
    eq(r.quiet, true);
    eq(r.output, 'file');
    eq(r['@'].join(), 'f.c');
  },
  'getOpt() splits clustered short flags'() {
    const r = getOpt(OPTIONS(), ['-tl', 'f.c']);
    eq(r.types, true);
    eq(r.list, true);
  },
});
