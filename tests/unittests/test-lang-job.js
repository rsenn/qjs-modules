import { eq, tests } from '../../lib/tinytest.js';
import { startJob } from '../../lib/lang/job.js';
import { sleep } from 'os';

const wait = job => {
  while(job.running()) sleep(10);
  return job;
};

tests({
  'startJob() runs beside the caller and reports the exit code'() {
    const job = startJob('sleep 0.3; exit 3');

    eq(job.running(), true);
    eq(job.code(), null);
    eq(wait(job).code(), 3);
  },
  'cancel() ends the command, which then has no exit code'() {
    const job = startJob('exec sleep 30');

    job.cancel();
    eq(job.running(), false);
    eq(job.code(), null);
    job.cancel();
  },
});
