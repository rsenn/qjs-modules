/* utilities/lib/parse.js: the one place that knows where the JS parser lives.
 *
 * The tools that parse JS run with bun or qjsm; bun is many times faster
 * on a large file, as it has a JIT.
 */

export { parse } from './meriyah.js';
