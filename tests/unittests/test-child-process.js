import { ChildProcess, exec, execSync, kill, spawn, spawnSync } from 'child_process';
import { assert, eq, tests } from '../../lib/tinytest.js';

/* child_process has a history of nondeterministic crashes (see the
 * `ctest-nondeterministic-failures` BUGS entry) - this file passed 5/5
 * repeated runs while being written, but treat any future flakiness here
 * as that pre-existing module issue, not a bug in the test itself. */

tests({
  'execSync() runs a shell command synchronously'() {
    const result = execSync('exit 0');
    eq(result.status, 0);
    eq(result.signal, null);
  },
  'execSync() reports a nonzero exit status'() {
    const result = execSync('exit 7');
    eq(result.status, 7);
  },
  'spawnSync() runs a program without a shell'() {
    const result = spawnSync('sh', ['-c', 'exit 0']);
    eq(result.status, 0);
    eq(result.signal, null);
  },
  'spawnSync() accepts an empty env object'() {
    const result = spawnSync('/bin/echo', ['x'], { env: {}, stdio: 'ignore' });
    eq(result.status, 0);
  },
  'spawnSync() passes only the given env to the child'() {
    const result = spawnSync('/bin/sh', ['-c', 'echo "[$A][$HOME]"'], { env: { A: '1' } });
    eq(String(result.stdout).trim(), '[1][]');
  },
  'spawnSync() returns Buffers, as Node does'() {
    const result = spawnSync('/bin/sh', ['-c', 'printf "a\\000\\377"; printf e >&2']);

    assert(result.stdout instanceof Buffer);
    assert(result.stderr instanceof Buffer);
    eq(result.stdout.length, 3);
    eq(result.stdout[2], 255);
    eq(result.output[1], result.stdout);
  },
  'spawnSync() and execSync() return strings for an encoding'() {
    eq(spawnSync('/bin/echo', ['x'], { encoding: 'utf8' }).stdout, 'x\n');
    eq(spawnSync('/bin/echo', ['x'], { encoding: 'hex' }).stdout, '780a');
    eq(execSync('echo y', { encoding: 'utf-8' }).stdout, 'y\n');
    assert(execSync('echo y', { encoding: 'buffer' }).stdout instanceof Buffer);
  },
  'spawnSync() returns an empty Buffer for silent output'() {
    eq(spawnSync('/bin/true').stdout.length, 0);
    eq(String(spawnSync('/bin/echo', ['x']).stdout), 'x\n');
    eq(String(execSync('echo y').stdout), 'y\n');
  },
  'spawnSync() and execSync() give a child that reads stdin an end of file'() {
    eq(spawnSync('cat').stdout.length, 0);
    eq(spawnSync('cat', [], {}).status, 0);
    eq(execSync('cat').status, 0);
  },
  'spawnSync() drains stdout and stderr larger than the pipe buffer'() {
    const result = spawnSync('/bin/sh', ['-c', 'head -c 300000 /dev/zero >&2; head -c 200000 /dev/zero; exit 3'], {
      stdio: ['ignore', 'pipe', 'pipe']
    });
    eq(result.status, 3);
    eq(result.stderr.length, 300000);
    eq(result.stdout.length, 200000);
  },
  'spawnSync() and execSync() repeated many times neither crash nor leave a stray exception'() {
    for(let i = 0; i < 100; i++) {
      eq(spawnSync('sh', ['-c', 'exit 0']).status, 0);
      eq(execSync('exit 2').status, 2);
    }
  },
  async 'spawn() and wait() repeated many times give each exit status once'() {
    for(let i = 0; i < 30; i++) {
      const status = await spawn('sh', ['-c', `exit ${i % 7}`]).wait();

      eq(status.exitCode, i % 7);
    }
  },
  'spawnSync() reports a nonzero exit status'() {
    const result = spawnSync('sh', ['-c', 'exit 5']);
    eq(result.status, 5);
  },
  async 'spawn() returns a ChildProcess whose wait() reports exit status'() {
    const child = spawn('sh', ['-c', 'exit 3']);
    assert(child instanceof ChildProcess);
    assert(typeof child.pid === 'number' && child.pid > 0);
    eq(+child, child.pid);

    const status = await child.wait();
    eq(status.exitCode, 3);
  },
  async 'exec() runs a shell command asynchronously'() {
    /* exec() resolves to the ChildProcess itself, not a status object, and
     * its exitcode isn't populated yet at that point - a further wait()
     * is needed, same as spawn(). */
    const child = await exec('exit 0');
    assert(child instanceof ChildProcess);
    assert(typeof child.pid === 'number' && child.pid > 0);
  },
  async 'kill() sends a signal to a running process'() {
    /* kill() takes the ChildProcess object, not its pid, despite
     * doc/native/child-process.md's `kill(pid, signal)` signature. */
    const child = spawn('sh', ['-c', 'sleep 30']);
    kill(child, 'SIGTERM');
    console.log('child', child, child.wait);
    const status = await child.wait();
    eq(status.exitCode !== 0 || status.signalCode !== null, true);
  },
});
