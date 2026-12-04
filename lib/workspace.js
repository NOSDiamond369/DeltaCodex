import path from 'node:path';
import { lstatSync, realpathSync } from 'node:fs';

export function resolveWorkspacePath(root, relative = '') {
  const workspace = realpathSync(path.resolve(root));
  const value = String(relative ?? '').replace(/\\/g, '/');

  if (
    value.includes('\\0') ||
    value.startsWith('/') ||
    /^[A-Za-z]:/.test(value) ||
    value.split('/').some(part => part === '..')
  ) {
    throw new Error('Invalid workspace path.');
  }

  const target = path.resolve(workspace, value || '.');
  if (target !== workspace && !target.startsWith(workspace + path.sep)) {
    throw new Error('Path is outside the workspace.');
  }

  let cursor = workspace;
  for (const part of value.split('/').filter(Boolean)) {
    cursor = path.join(cursor, part);
    let info;
    try {
      info = lstatSync(cursor);
    } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw new Error('Symbolic links are not available in the file browser.');
    }
    const real = realpathSync(cursor);
    if (real !== workspace && !real.startsWith(workspace + path.sep)) {
      throw new Error('Path resolves outside the workspace.');
    }
  }

  return target;
}
