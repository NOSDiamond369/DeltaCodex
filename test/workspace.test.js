import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveWorkspacePath } from '../lib/workspace.js';

test('workspace paths resolve only inside the canonical workspace root', () => {
  const parent = mkdtempSync(path.join(os.tmpdir(), 'deltacodex-workspace-'));
  const root = path.join(parent, 'workspace');
  mkdirSync(root);
  mkdirSync(path.join(root, 'src'));
  writeFileSync(path.join(root, 'src', 'main.js'), 'export {};');
  try {
    assert.equal(resolveWorkspacePath(root, 'src/main.js'), path.join(root, 'src', 'main.js'));
    assert.equal(resolveWorkspacePath(root, ''), root);
    for (const input of ['../outside', 'src/../../outside', '/etc/passwd', 'C:/Windows/win.ini', 'src\\\\..\\\\outside', 'bad\\0path']) {
      assert.throws(() => resolveWorkspacePath(root, input), /Invalid workspace path/);
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('workspace paths reject symlinks, including symlinks that point back inside', () => {
  const parent = mkdtempSync(path.join(os.tmpdir(), 'deltacodex-symlink-'));
  const root = path.join(parent, 'workspace');
  const outside = path.join(parent, 'outside');
  mkdirSync(root);
  mkdirSync(outside);
  mkdirSync(path.join(root, 'internal'));
  writeFileSync(path.join(outside, 'secret.txt'), 'not for the browser');
  symlinkSync(outside, path.join(root, 'escape'));
  symlinkSync(path.join(root, 'internal'), path.join(root, 'alias'));
  try {
    assert.throws(() => resolveWorkspacePath(root, 'escape/secret.txt'), /Symbolic links/);
    assert.throws(() => resolveWorkspacePath(root, 'alias/secret.txt'), /Symbolic links/);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
