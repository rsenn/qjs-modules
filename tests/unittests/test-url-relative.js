/* @portable */
/* a relative URL resolves against its base like the WHATWG URL does */
import { eq, tests } from '../../lib/tinytest.js';

const resolve = (rel, base) => new URL(rel, base).pathname;

tests({
  'parent directory'() {
    eq(resolve('../x', 'file:///a/b/c.js'), '/a/x');
  },

  'child path'() {
    eq(resolve('x/y', 'file:///a/b/c.js'), '/a/b/x/y');
    eq(resolve('./x', 'file:///a/b/'), '/a/b/x');
  },

  '.. above the root stays at the root'() {
    eq(resolve('../../../x', 'file:///a/b/c'), '/x');
  },

  'trailing . and .. keep the slash'() {
    eq(resolve('..', 'file:///a/b/c'), '/a/');
    eq(resolve('.', 'file:///a/b/c'), '/a/b/');
  },

  'URLSearchParams serializes as a form'() {
    eq(new URLSearchParams({ a: " !'()~*-._+&=" }).toString(), 'a=+%21%27%28%29%7E*-._%2B%26%3D');
    eq(new URLSearchParams({ a: '\0\u00e9\u20ac\n' }).toString(), 'a=%00%C3%A9%E2%82%AC%0A');
  },

  'search is the query as written'() {
    eq(new URL('http://h/?a=%20b').search, '?a=%20b');
    eq(new URL('http://h/?a=%20b c"<>\'\u00e9#x').search, '?a=%20b%20c%22%3C%3E%27%C3%A9');
    eq(new URL("foo://h/?'a b").search, "?'a%20b");
    eq(new URL('  http://h/?a ').search, '?a');
    eq(new URL('http://h/?').search, '');
  },

  'search and searchParams follow each other'() {
    const url = new URL('http://h/?a=%20b');
    const params = url.searchParams;

    url.search = '?x=1 2';
    eq(url.search, '?x=1%202');
    eq(url.searchParams, params);
    eq(params.get('x'), '1 2');

    params.append('y', '3');
    eq(url.search, '?x=1+2&y=3');

    params.delete('x');
    params.delete('y');
    eq(url.href, 'http://h/');
  },

  'a bad escape stays, bad UTF-8 is replaced'() {
    const entries = JSON.stringify([...new URLSearchParams('b=%zz&c=%ff%41&d=%E2%82&abc&%&f=%2').entries()]);

    eq(entries, JSON.stringify([['b', '%zz'], ['c', '\ufffdA'], ['d', '\ufffd'], ['abc', ''], ['%', ''], ['f', '%2']]));
  },

  'directory of a script URL'() {
    eq(resolve('../../lib', 'file:///t/tests/unittests/t.js'), '/t/lib');
  },
});
