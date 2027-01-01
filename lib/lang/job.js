/* job.js: a shell command that runs beside the caller.
 * depends on: os exec, waitpid, kill.
 * rule: nothing here blocks, except cancel() reaping the child it killed. */
import { exec, kill, SIGTERM, waitpid, WNOHANG } from 'os';

/* starts command with sh, returns { running(), cancel(), code() }.
 *
 *   const job = startJob('exec sleep 1');
 *   job.running();  // true, a second later false
 *   job.code();     // 0, null while running or when a signal ended it
 *
 * cancel() kills the shell, so a command that should die with it starts
 * with exec. */
export function startJob(command) {
  const pid = exec(['sh', '-c', command], { block: false });
  let status = null;

  const running = () => {
    if(status === null) {
      const [reaped, value] = waitpid(pid, WNOHANG);

      if(reaped != 0) status = value;
    }

    return status === null;
  };

  return {
    running,
    code: () => (running() || status & 0x7f ? null : status >> 8),
    cancel() {
      if(!running()) return;

      kill(pid, SIGTERM);
      status = waitpid(pid, 0)[1];
    },
  };
}
