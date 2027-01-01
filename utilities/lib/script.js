/* utilities/lib/script.js: the shell script of a migration: state file, backups, mover calls, smoke test, rollback
 *
 *   opts  { file, smokeTestCmd, commitEach, requireCleanTree, noRollbackOnFailure, commentsCmd,
 *           smokeEvery, smokeTimeout, specFile }
 *
 * smokeEvery   run the smoke test after every Nth step and after the last (default 1)
 * smokeTimeout seconds after which a smoke test counts as failed (default none)
 * specFile     the plan spec the script was made from; copied into the state dir at the start
 * requireCleanTree  refuse to start with changes in tracked files (a bad step is then one `git checkout`)
 *
 * The script ends with one line `MIGRATION-RESULT: ok N/N` or `MIGRATION-RESULT: failed ...` (also in
 * $STATE_DIR/result), and a step whose functions are no longer in the source is skipped, not aborted.
 */

/* shell prologue of a migration script: state file, backups, smoke test, rollback */
export function scriptPrologue(opts, stepCount) {
  const { file, smokeTestCmd, commitEach, specFile } = opts;
  const lines = [];
  const smokeTemplate = smokeTestCmd ?? "";
  lines.push('SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"');
  lines.push('STATE_DIR="$SCRIPT_DIR/.migration-state"');
  lines.push('STATE_FILE="$STATE_DIR/state.env"');
  lines.push('BACKUP_DIR="$STATE_DIR/backups"');
  /* identifies this plan: the checksum of the script text itself */
  lines.push('PLAN_ID_NOW="$(cksum < "$0" | cut -d" " -f1)"');
  lines.push(`SRC_FILE=${JSON.stringify(file)}`);
  lines.push(`SMOKE_EVERY=${Math.max(1, opts.smokeEvery ?? 1)}`);
  lines.push(`SMOKE_TIMEOUT=${Math.max(0, opts.smokeTimeout ?? 0)}`);
  lines.push(`RUNNING=0`);
  lines.push("");

  lines.push(`shquote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }`);
  lines.push(`escape_sed() { printf '%s' "$1" | sed 's/[&|\\\\]/\\\\&/g'; }`);
  lines.push("");

  lines.push(`log()  { printf "\\033[36m[migrate]\\033[0m %s\\n" "$*"; }`);
  lines.push(`warn() { printf "\\033[33m[migrate]\\033[0m %s\\n" "$*" >&2; }`);
  lines.push(`fail() { printf "\\033[31m[migrate]\\033[0m %s\\n" "$*" >&2; exit 1; }`);
  /* one unambiguous last line for a watcher: the word "fail" also occurs in names (failover) */
  lines.push(`on_exit() {`);
  lines.push(`  rc=$?`);
  lines.push(`  [ "$RUNNING" = 1 ] || return 0`);
  lines.push(`  if [ "$rc" = 0 ] && [ "\${STEP_DONE:-0}" = "\${TOTAL_STEPS:-x}" ]; then msg="ok \${STEP_DONE}/\${TOTAL_STEPS}"; else msg="failed exit=$rc after step \${STEP_DONE:-0}/\${TOTAL_STEPS:-?}"; fi`);
  lines.push(`  printf 'MIGRATION-RESULT: %s\\n' "$msg"`);
  lines.push(`  printf 'MIGRATION-RESULT: %s\\n' "$msg" > "$STATE_DIR/result" 2>/dev/null || true`);
  lines.push(`}`);
  lines.push(`trap on_exit EXIT`);
  lines.push("");

  lines.push(`init_state() {`);
  lines.push(`  if [ -f "$STATE_FILE" ]; then`);
  lines.push(`    . "$STATE_FILE"`);
  /* a state file of another plan (an earlier run) would skip steps that were never done here */
  lines.push(`    [ "\${PLAN_ID:-}" = "$PLAN_ID_NOW" ] || fail "$STATE_FILE belongs to another plan (steps \${TOTAL_STEPS:-?}, base \${BASE_COMMIT:-none}): move $STATE_DIR away to start this one"`);
  lines.push(`    log "Resuming migration (base=\${BASE_COMMIT:-none}, step=\${STEP_DONE:-0}/\${TOTAL_STEPS:-?})"`);
  lines.push(`    return 0`);
  lines.push(`  fi`);
  if(opts.requireCleanTree !== false) {
    lines.push(`  if [ -n "$(git status --porcelain --untracked-files=no 2>/dev/null || true)" ]; then`);
    lines.push(`    fail "tracked files have changes: commit or stash first, so a bad step is one git checkout (--allow-dirty skips this)"`);
    lines.push(`  fi`);
  }
  lines.push(`  mkdir -p "$BACKUP_DIR"`);
  if(specFile) lines.push(`  cp -p ${JSON.stringify(specFile)} "$STATE_DIR/plan-spec.json" 2>/dev/null || warn "cannot copy the plan spec ${specFile}"`);
  lines.push(`  BASE_COMMIT="$(git rev-parse HEAD 2>/dev/null || echo none)"`);
  lines.push(`  STEP_DONE=0`);
  lines.push(`  MADE_COMMITS=0`);
  lines.push(`  TOTAL_STEPS=${stepCount}`);
  lines.push(`  printf 'BASE_COMMIT=%s\\nSTEP_DONE=%s\\nMADE_COMMITS=%s\\nTOTAL_STEPS=%s\\nPLAN_ID=%s\\n' "$(shquote "$BASE_COMMIT")" "$STEP_DONE" "$MADE_COMMITS" "$TOTAL_STEPS" "$PLAN_ID_NOW" > "$STATE_FILE"`);
  lines.push(`  log "Init state: base=$BASE_COMMIT, steps=$TOTAL_STEPS"`);
  lines.push(`}`);
  lines.push("");

  lines.push(`save_state() {`);
  lines.push(`  printf 'BASE_COMMIT=%s\\nSTEP_DONE=%s\\nMADE_COMMITS=%s\\nTOTAL_STEPS=%s\\nPLAN_ID=%s\\n' "$(shquote "$BASE_COMMIT")" "$STEP_DONE" "$MADE_COMMITS" "$TOTAL_STEPS" "$PLAN_ID_NOW" > "$STATE_FILE"`);
  lines.push(`}`);
  lines.push("");

  lines.push(`backup_file() {`);
  lines.push(`  local f="$1" slot="$2"`);
  lines.push(`  local dest="$BACKUP_DIR/step-\${slot}-\$(echo "$f" | tr '/' '_')"`);
  lines.push(`  mkdir -p "$(dirname "$dest")"`);
  lines.push(`  [ -f "$f" ] && cp -p "$f" "$dest" || true`);
  lines.push(`}`);
  lines.push("");

  lines.push(`restore_backup() {`);
  lines.push(`  local f="$1" slot="$2"`);
  lines.push(`  local src="$BACKUP_DIR/step-\${slot}-\$(echo "$f" | tr '/' '_')"`);
  lines.push(`  if [ -f "$src" ]; then cp -p "$src" "$f"; return 0; fi`);
  lines.push(`  return 1`);
  lines.push(`}`);
  lines.push("");

  lines.push(`run_smoke() {`);
  lines.push(`  local file="$1" name="$2" dest="$3"`);
  lines.push(`  local cmd=${JSON.stringify(smokeTemplate)}`);
  lines.push(`  if [ -z "$cmd" ]; then log "smoke: (disabled)"; return 0; fi`);
  lines.push(`  cmd=$(printf '%s' "$cmd" | sed -e "s|%F|$(escape_sed "$file")|g" -e "s|%N|$(escape_sed "$name")|g" -e "s|%D|$(escape_sed "$dest")|g")`);
  lines.push(`  log "smoke: $cmd"`);
  lines.push(`  if [ "$SMOKE_TIMEOUT" -gt 0 ]; then cmd="timeout --foreground $SMOKE_TIMEOUT sh -c $(shquote "$cmd")"; fi`);
  lines.push(`  if ! eval "$cmd"; then`);
  lines.push(`    warn "smoke test FAILED for $name"`);
  lines.push(`    return 1`);
  lines.push(`  fi`);
  lines.push(`  return 0`);
  lines.push(`}`);
  lines.push("");

  lines.push(`rollback() {`);
  lines.push(`  if [ ! -f "$STATE_FILE" ]; then`);
  lines.push(`    fail "no state file at $STATE_FILE; nothing to roll back"`);
  lines.push(`  fi`);
  lines.push(`  . "$STATE_FILE"`);
  lines.push(`  log "Rolling back \${STEP_DONE:-0} step(s) (base=\${BASE_COMMIT:-none}, commits=\${MADE_COMMITS:-0})"`);
  if(commitEach) {
    lines.push(`  if [ "\${MADE_COMMITS:-0}" -gt 0 ]; then`);
    lines.push(`    log "Resetting git history past \${MADE_COMMITS} commit(s)"`);
    lines.push(`    git reset --hard "\${BASE_COMMIT}" >/dev/null 2>&1 || git reset --soft HEAD~\${MADE_COMMITS} >/dev/null 2>&1 || true`);
    lines.push(`  fi`);
  }
  /* newest first: the last file written is the backup of step 1, the state before the plan */
  lines.push(`  s="\${STEP_DONE:-0}"`);
  lines.push(`  while [ "$s" -ge 1 ]; do`);
  lines.push(`    restore_backup "$SRC_FILE" "$s" || true`);
  lines.push(`    s=$((s - 1))`);
  lines.push(`  done`);
  lines.push(`  rm -f "$STATE_FILE"`);
  lines.push(`  log "Rollback complete."`);
  lines.push(`  if [ -n "$(git status --porcelain 2>/dev/null || true)" ]; then`);
  lines.push(`    warn "working tree is dirty after rollback; review with: git status"`);
  lines.push(`  fi`);
  lines.push(`}`);
  lines.push("");

  lines.push(`case "\${1:-}" in`);
  lines.push(`  rollback)`);
  lines.push(`    rollback`);
  lines.push(`    exit 0`);
  lines.push(`    ;;`);
  if(opts.commentsCmd) {
    /* "$0 comments" shows the comments the local model would write, "$0 comments --yes" writes them */
    lines.push(`  comments)`);
    lines.push(`    shift`);
    lines.push(`    ${opts.commentsCmd} "$@"`);
    lines.push(`    exit 0`);
    lines.push(`    ;;`);
  }
  lines.push(`  "")`);
  lines.push(`    init_state`);
  lines.push(`    RUNNING=1`);
  lines.push(`    ;;`);
  lines.push(`  *)`);
  lines.push(`    echo "Usage: $0 [rollback${opts.commentsCmd ? "|comments [--yes]" : ""}]" >&2`);
  lines.push(`    exit 2`);
  lines.push(`    ;;`);
  lines.push(`esac`);
  lines.push("");
  lines.push(`log "Starting migration plan (${stepCount} steps)"`);
  lines.push("");
  return lines;
}

/* one step of a migration script: backup, mover call, commit, smoke test, rollback on failure */
export function scriptStepBlock(opts, slot, stepCount, st) {
  const { noRollbackOnFailure } = opts;
  const smokeEvery = Math.max(1, opts.smokeEvery ?? 1);
  const lines = [];
  const shq = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
  lines.push(`if [ "\${STEP_DONE:-0}" -lt ${slot} ]; then`);
  lines.push(`  log "Step ${slot}/${stepCount}: ${st.name} -> ${st.destLabel}"`);
  lines.push(`  backup_file "$SRC_FILE" ${slot}`);
  lines.push(`  backup_file ${shq(st.destFile)} ${slot} || true`);
  /* the mover refuses a step whose functions are gone (moved earlier): skip it, do not abort the plan */
  lines.push(`  mover_out="$(${st.argsLine} 2>&1)" && mover_rc=0 || mover_rc=$?`);
  lines.push(`  printf '%s\\n' "$mover_out"`);
  lines.push(`  if [ "$mover_rc" != 0 ]; then`);
  lines.push(`    if printf '%s' "$mover_out" | grep -q 'not found'; then`);
  lines.push(`      warn "step ${slot} skipped: its names are not in the source any more (moved earlier)"`);
  lines.push(`      STEP_DONE=${slot}`);
  lines.push(`      save_state`);
  lines.push(`      SKIPPED=1`);
  lines.push(`    else`);
  lines.push(`      restore_backup "$SRC_FILE" ${slot} || true`);
  lines.push(`      fail "the mover failed at step ${slot} (${st.name}), exit $mover_rc"`);
  lines.push(`    fi`);
  lines.push(`  fi`);
  lines.push(`  if [ "\${SKIPPED:-0}" = 1 ]; then SKIPPED=0; else`);
  if(st.commit) {
    lines.push(`  git add -- "$SRC_FILE" ${shq(st.destFile)} 2>/dev/null || git add -A`);
    lines.push(`  commit_msg_subject=${shq(st.commit.subject)}`);
    lines.push(`  commit_msg_body=$(cat <<'__COMMIT_MSG_EOF__'`);
    lines.push(st.commit.body);
    lines.push(`__COMMIT_MSG_EOF__`);
    lines.push(`  )`);
    lines.push(`  if git diff --cached --quiet 2>/dev/null; then`);
    lines.push(`    warn "nothing to commit for step ${slot}"`);
    lines.push(`  else`);
    lines.push(`    git commit -m "$commit_msg_subject" -m "$commit_msg_body" >/dev/null`);
    lines.push(`    MADE_COMMITS=$((MADE_COMMITS+1))`);
    lines.push(`  fi`);
  }
  lines.push(`  if [ $((${slot} % SMOKE_EVERY)) -ne 0 ] && [ ${slot} -ne ${stepCount} ]; then log "smoke: skipped (every $SMOKE_EVERY steps)"; elif ! run_smoke "$SRC_FILE" ${shq(st.name)} ${shq(st.destFile)}; then`);
  if(noRollbackOnFailure) {
    lines.push(`    warn "smoke failed for step ${slot} (continuing due to --no-rollback-on-fail)"`);
  } else {
    lines.push(`    warn "rolling back step ${slot}..."`);
    lines.push(`    restore_backup "$SRC_FILE" ${slot} || true`);
    lines.push(`    restore_backup ${shq(st.destFile)} ${slot} || true`);
    if(st.commit) {
      lines.push(`    if [ "\${MADE_COMMITS:-0}" -gt 0 ]; then`);
      lines.push(`      git reset --soft HEAD~1 >/dev/null 2>&1 || true`);
      lines.push(`      git checkout -- "$SRC_FILE" 2>/dev/null || true`);
      lines.push(`      MADE_COMMITS=$((MADE_COMMITS-1))`);
      lines.push(`    fi`);
    }
    lines.push(`    save_state`);
    lines.push(`    fail "smoke test failed at step ${slot} (${st.name}); aborted"`);
  }
  lines.push(`  fi`);
  lines.push(`  STEP_DONE=${slot}`);
  lines.push(`  save_state`);
  lines.push(`  fi`);
  lines.push(`fi`);
  lines.push("");
  return lines;
}
