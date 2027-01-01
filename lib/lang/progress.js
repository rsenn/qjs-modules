/* lang/progress.js: a hook for long loops, so a UI can show that work goes on.
 * rule: progress() is cheap and does nothing until a hook is set. */
let hook = null;

/* sets the function progress() calls, null for none, returns the one before */
export function setProgress(fn) {
  const before = hook;

  hook = fn;
  return before;
}

/* now: the work that follows blocks long and cannot call again */
export function progress(now = false) {
  hook?.(now);
}
