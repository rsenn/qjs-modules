/**
 * runtime: the live objects of the running session.
 *
 * ```js
 * // a boot phase or a state module (lib/session/state.js, lib/agent/state.js, lib/gateway/state.js) sets it:
 * runtime.opts = parseArgs(argv);
 *
 * // anywhere in lib/:
 * import { runtime } from '../session/runtime.js';
 * const { opts } = runtime;      // read once, at the start of a function
 * runtime.tui = null;            // assigned in place, every reader sees it
 * ```
 *
 * No declarations: a property exists once its owner assigns it, and the owner is the file that does the assigning.
 * A value nothing reassigns is not here: its state module exports it and the readers import it.
 */
export const runtime = {};
/* the tandem supervisor monitor, or null when off: the task-24 client and the CLI option set it */
runtime.supervisor = null;
/* the bounded prompt being run { id, spec } (lib/agent/bounded-prompt.js), or null: its id goes on the usage and turn rows */
runtime.boundedPrompt = null;
/* the triad architect, or null when off: the architect-client and the CLI option set it */
runtime.architect = null;
/* the triad routing table { mode, workerModel, supervisorModel, architectModel }, or null when solo */
runtime.triad = null;
