import { writeAtomic } from '../utilities/lib/write-atomic.js';

let passed = 0;
let failed = 0;

function assert(condition, message) {
  if (condition) {
    passed++;
  } else {
    failed++;
    throw new Error(message);
  }
}

function assertDirContents(dir, expected) {
  const entries = require('sys').readdirSync(dir);
  const entrySet = new Set(entries);
  const expectedSet = new Set(expected);
  // Check that the directory contains exactly the expected files
  for (const e of expectedSet) {
    if (!entrySet.has(e)) throw new Error(`Expected '${e}' in ${dir}, but missing`);
  }
  for (const e of entrySet) {
    if (!expectedSet.has(e)) throw new Error(`Unexpected '${e}' in ${dir}`);
  }
}

function cleanupDir(dir) {
  try {
    const entries = require('sys').readdirSync(dir);
    for (const e of entries) {
      const path = dir + '/' + e;
      try {
        const stat = require('fs').statSync(path);
        if (stat.isFile()) require('fs').unlinkSync(path);
        else if (stat.isDirectory()) cleanupDir(path);
      } catch(e) {}
    }
  } catch(e) {}
}

// Test 1: string replaces the content
try {
  const testDir = '/tmp/test-write-atomic-1';
  cleanupDir(testDir);
  require('fs').mkdirSync(testDir, { recursive: true });
  const testFile = testDir + '/test.txt';
  require('fs').writeFileSync(testFile, 'original content');
  
  writeAtomic(testFile, 'new content');
  
  const content = require('fs').readFileSync(testFile, 'utf8');
  assert(content === 'new content', 'Test 1: string replace - content mismatch');
  assertDirContents(testDir, ['test.txt']);
  cleanupDir(testDir);
} catch(e) {
  failed++;
  console.log('Test 1 FAILED:', e.message);
}

// Test 2: ArrayBuffer replaces the content, bytes equal
try {
  const testDir = '/tmp/test-write-atomic-2';
  cleanupDir(testDir);
  require('fs').mkdirSync(testDir, { recursive: true });
  const testFile = testDir + '/test.bin';
  const originalBuf = Buffer.from([0x01, 0x02, 0x03, 0x04]);
  require('fs').writeFileSync(testFile, originalBuf);
  
  const newBuf = Buffer.from([0x05, 0x06, 0x07, 0x08]);
  writeAtomic(testFile, newBuf);
  
  const content = require('fs').readFileSync(testFile);
  assert(content.equals(newBuf), 'Test 2: ArrayBuffer replace - bytes mismatch');
  assertDirContents(testDir, ['test.bin']);
  cleanupDir(testDir);
} catch(e) {
  failed++;
  console.log('Test 2 FAILED:', e.message);
}

// Test 3: mode 0o755 is kept
try {
  const testDir = '/tmp/test-write-atomic-3';
  cleanupDir(testDir);
  require('fs').mkdirSync(testDir, { recursive: true });
  const testFile = testDir + '/test.sh';
  require('fs').writeFileSync(testFile, '#!/bin/bash\necho hello', { mode: 0o755 });
  
  const oldMode = require('fs').statSync(testFile).mode;
  writeAtomic(testFile, 'new content');
  
  const newMode = require('fs').statSync(testFile).mode;
  // Mode should be preserved (may have some umask bits, check the lower 12 bits)
  assert((newMode & 0o7777) === (oldMode & 0o7777), 'Test 3: mode 0o755 not kept');
  assertDirContents(testDir, ['test.sh']);
  cleanupDir(testDir);
} catch(e) {
  failed++;
  console.log('Test 3 FAILED:', e.message);
}

// Test 4: mode 0o600 is kept
try {
  const testDir = '/tmp/test-write-atomic-4';
  cleanupDir(testDir);
  require('fs').mkdirSync(testDir, { recursive: true });
  const testFile = testDir + '/test.private';
  require('fs').writeFileSync(testFile, 'secret', { mode: 0o600 });
  
  const oldMode = require('fs').statSync(testFile).mode;
  writeAtomic(testFile, 'new secret');
  
  const newMode = require('fs').statSync(testFile).mode;
  assert((newMode & 0o7777) === (oldMode & 0o7777), 'Test 4: mode 0o600 not kept');
  assertDirContents(testDir, ['test.private']);
  cleanupDir(testDir);
} catch(e) {
  failed++;
  console.log('Test 4 FAILED:', e.message);
}

// Test 5: missing file throws and creates nothing
try {
  const testDir = '/tmp/test-write-atomic-5';
  cleanupDir(testDir);
  require('fs').mkdirSync(testDir, { recursive: true });
  const testFile = testDir + '/nonexistent.txt';
  
  try {
    writeAtomic(testFile, 'content');
    failed++;
    assert(false, 'Test 5: should have thrown for missing file');
  } catch(e) {
    // File should not exist
    try {
      require('fs').statSync(testFile);
      failed++;
      assert(false, 'Test 5: file should not exist after error');
    } catch(e2) {
      // Expected - file doesn't exist
    }
  }
  assertDirContents(testDir, []);
  cleanupDir(testDir);
} catch(e) {
  failed++;
  console.log('Test 5 FAILED:', e.message);
}

// Test 6: file in a read-only dir throws, content unchanged (skip when root)
try {
  if (process.getuid && process.getuid() === 0) {
    console.log('Test 6 SKIPPED: running as root, read-only dir test skipped');
    passed++;
  } else {
    const testDir = '/tmp/test-write-atomic-6';
    cleanupDir(testDir);
    require('fs').mkdirSync(testDir, { recursive: true });
    const readonlyDir = testDir + '/readonly';
    require('fs').mkdirSync(readonlyDir, { mode: 0o40755 });
    const testFile = readonlyDir + '/test.txt';
    require('fs').writeFileSync(testFile, 'original');
    
    let threw = false;
    try {
      writeAtomic(testFile, 'new content');
    } catch(e) {
      threw = true;
    }
    assert(threw, 'Test 6: should have thrown for read-only dir');
    
    // File content should be unchanged
    const content = require('fs').readFileSync(testFile, 'utf8');
    assert(content === 'original', 'Test 6: file content changed after error');
    assertDirContents(testDir, ['readonly']);
    cleanupDir(testDir);
  }
} catch(e) {
  failed++;
  console.log('Test 6 FAILED:', e.message);
}

console.log(`\nResults: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);