import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAgentRegistry } from '../lib/agents.js';

test('agent registry requires consent and creates isolated persistent workspaces', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'deltacodex-agents-'));
  const appData = path.join(root, 'app-data');
  const dexRoot = path.join(root, 'srv', 'dex');
  mkdirSync(appData, { recursive: true });

  try {
    const registry = createAgentRegistry({ appData, agentRoot: dexRoot });
    assert.throws(
      () => registry.create({ name: 'Auditor', role: 'auditor', backgroundConsent: false }),
      /Explicit background-work consent/
    );

    const agent = registry.create({ name: 'Auditor', role: 'auditor', backgroundConsent: true });
    const workspace = registry.workspacePath(agent.id);
    assert.equal(agent.workspace, workspace);
    assert.equal(workspace.startsWith(path.join(dexRoot, 'agents') + path.sep), true);
    assert.equal(statSync(workspace).isDirectory(), true);
    assert.equal(statSync(path.join(appData, 'agents.json')).mode & 0o777, 0o600);

    registry.setThread(agent.id, 'thread-auditor-1');
    registry.setTask(agent.id, 'Inspect the authentication boundary.', 'turn-1', 'running');

    const restored = createAgentRegistry({ appData, agentRoot: dexRoot }).get(agent.id);
    assert.equal(restored.threadId, 'thread-auditor-1');
    assert.equal(restored.status, 'interrupted');
    assert.equal(restored.activeTurnId, null);
    assert.equal(restored.lastTask, 'Inspect the authentication boundary.');
    assert.equal(restored.backgroundConsent, true);

    rmSync(workspace, { recursive: true, force: true });
    assert.throws(
      () => createAgentRegistry({ appData, agentRoot: dexRoot }),
      /Private workspace for worker .* is missing/
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
