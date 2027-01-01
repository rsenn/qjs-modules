/* test-migrate-plan-script: extract-js.js --migrate-plan makes a plan script, running it migrates the sample entry
   point (same output before and after, every file parses, no undefined names), rollback restores it. needs bun. */
import * as std from 'std';

if(!std.getenv('PATH').split(':').some(d => std.open(`${d}/bun`, 'r')?.close() === 0)) {
  console.log('test-migrate-plan-script: skipped, no bun');
  std.exit(0);
}

const check = (what, ok) => {
  if(!ok) {
    console.log(`FAIL test-migrate-plan-script: ${what}`);
    std.exit(1);
  }
};
const sh = cmd => {
  const p = std.popen(`${cmd} 2>&1`, 'r');
  const out = p.readAsString();
  p.close();
  return out;
};
const tools = `${std.getenv('PWD')}/utilities`;
const fx = `${std.getenv('PWD')}/tests/fixtures/migrate-sample`;
const dir = '/tmp/phalanx-test-migrate';
const git = 'git -c user.email=t@t -c user.name=t';
sh(`rm -rf ${dir}; mkdir -p ${dir}; cp -r ${fx}/. ${dir}/; ln -s ${tools} ${dir}/tools`);
sh(`cd ${dir} && printf '#!/bin/sh\\nqjsm entry.js >/dev/null\\n' > smoke.sh && git init -q . && echo tools >> .gitignore && git add -A && ${git} commit -qm init`);
const before = sh(`cd ${dir} && qjsm entry.js`);
check('sample runs', /hello a/.test(before));

const dry = sh(`cd ${dir} && bun tools/extract-js.js --migrate-plan entry.js --phase-lines=4 --dry-run`);
check('dry run prints the script', /#!\/bin\/sh/.test(dry) && /step 1\//.test(dry));
check('dry run writes nothing', sh(`cd ${dir} && ls plan.sh 2>&1`).includes('No such file'));

const gen = sh(`cd ${dir} && bun tools/extract-js.js --migrate-plan entry.js --phase-lines=4 --out=plan.sh --smoke='sh smoke.sh'`);
check(`script written: ${gen}`, /wrote plan.sh/.test(gen));
const run = sh(`cd ${dir} && sh plan.sh`);
check(`plan ran: ${run.slice(-400)}`, /MIGRATION-RESULT: ok/.test(run));
check('paths are listed', /added \(1\): lib\/session\/state.js/.test(run) && /deleted \(0\)/.test(run));
check('same output after', sh(`cd ${dir} && qjsm entry.js`) === before);
const entry = std.loadFile(`${dir}/entry.js`);
check('entry has an orientation header', /thin entry point/.test(entry) && /sample entry point/.test(entry));
check('boot phases exist', std.loadFile(`${dir}/lib/boot/phase1.js`) !== null && std.loadFile(`${dir}/lib/session/state.js`) !== null);
check('resume is a no-op', /Migration complete: 16\/16/.test(sh(`cd ${dir} && sh plan.sh`)));
const rb = sh(`cd ${dir} && sh plan.sh rollback`);
check(`rollback: ${rb}`, /Rollback complete/.test(rb) && std.loadFile(`${dir}/lib/boot/phase1.js`) === null);
check('entry runs after rollback', sh(`cd ${dir} && qjsm entry.js`) === before);
sh(`rm -rf ${dir}`);
console.log('test-migrate-plan-script: ok');
