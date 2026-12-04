import {
  chmodSync,
  chownSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync
} from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STATUS_SET = new Set(['idle', 'starting', 'running', 'paused', 'interrupted', 'error']);
export const AGENT_ROLES = Object.freeze({
  architect: {
    label: 'Architect',
    description: 'Plans systems, boundaries, interfaces, and technical direction.',
    instruction: 'Think in systems. Establish constraints, interfaces, invariants, and sequencing before proposing implementation. Prefer small, verifiable changes.'
  },
  builder: {
    label: 'Builder',
    description: 'Implements scoped changes and carries them through to verification.',
    instruction: 'Implement the assigned outcome end to end. Keep changes scoped, runnable, and consistent with the repository. Verify what you can and report exact evidence.'
  },
  researcher: {
    label: 'Researcher',
    description: 'Investigates unfamiliar territory and returns evidence-led findings.',
    instruction: 'Separate sourced facts, observations, and hypotheses. Prefer primary sources, record dates, and identify uncertainty. Do not modify files unless directly asked.'
  },
  auditor: {
    label: 'Auditor',
    description: 'Looks for defects, security gaps, and failure modes.',
    instruction: 'Review adversarially. Prioritize exploitable paths, data loss, race conditions, permission boundaries, and regressions. Prove findings with concrete file and line references.'
  },
  operator: {
    label: 'Operator',
    description: 'Runs bounded operational tasks and reports the resulting state.',
    instruction: 'Operate cautiously and observably. Inspect before acting, preserve unrelated services and data, and report every state-changing action.'
  }
});

function cleanName(value) {
  const name = String(value ?? '').trim().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 48);
  if (name.length < 2) throw new Error('Agent name must contain at least two characters.');
  return name;
}

function copyAgent(agent, agentsRoot) {
  return {
    id: agent.id,
    name: agent.name,
    role: agent.role,
    roleLabel: AGENT_ROLES[agent.role].label,
    roleDescription: AGENT_ROLES[agent.role].description,
    status: agent.status,
    threadId: agent.threadId,
    workspace: path.join(agentsRoot, agent.id),
    backgroundConsent: agent.backgroundConsent,
    consentedAt: agent.consentedAt,
    lastTask: agent.lastTask,
    lastEvent: agent.lastEvent,
    activeTurnId: agent.activeTurnId,
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt
  };
}

export function createAgentRegistry({ appData, agentRoot = '/srv/dex', agentGid = process.env.CODEX_GID }) {
  const dataRoot = path.resolve(appData);
  const runtimeUid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const runtimeGid = agentGid === undefined ? (typeof process.getgid === 'function' ? process.getgid() : 1000) : Number(agentGid);
  if (!Number.isInteger(runtimeGid) || runtimeGid < 0) throw new Error('The Dex workspace group ID must be a valid non-negative integer.');
  const dexRootPath = path.resolve(agentRoot);
  mkdirSync(dexRootPath, { recursive: true, mode: 0o2770 });
  if (lstatSync(dexRootPath).isSymbolicLink()) throw new Error('The Dex root cannot be a symbolic link.');
  chownSync(dexRootPath, runtimeUid, runtimeGid);
  chmodSync(dexRootPath, 0o2710);
  const dexRoot = realpathSync(dexRootPath);
  const agentsRoot = path.join(dexRoot, 'agents');
  mkdirSync(agentsRoot, { recursive: true, mode: 0o2770 });
  if (lstatSync(agentsRoot).isSymbolicLink()) throw new Error('The private agents directory cannot be a symbolic link.');
  chownSync(agentsRoot, runtimeUid, runtimeGid);
  chmodSync(agentsRoot, 0o2710);
  const agentsReal = realpathSync(agentsRoot);
  if (!agentsReal.startsWith(dexRoot + path.sep)) throw new Error('The private agents directory must remain inside the Dex root.');

  const file = path.join(dataRoot, 'agents.json');
  let agents = [];

  if (existsSync(file)) {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed?.schemaVersion !== 1 || !Array.isArray(parsed.agents)) {
      throw new Error('The agent registry has an unsupported format. Preserve the file and inspect it before continuing.');
    }
    if (parsed.agents.some(a => !a || !ID_PATTERN.test(a.id) || !Object.hasOwn(AGENT_ROLES, a.role))) {
      throw new Error('The agent registry contains an invalid identity or role. Preserve the file and inspect it before continuing.');
    }
    agents = parsed.agents.map(a => ({
      id: a.id,
      name: cleanName(a.name),
      role: a.role,
      status: STATUS_SET.has(a.status) ? a.status : 'interrupted',
      threadId: typeof a.threadId === 'string' ? a.threadId : null,
      backgroundConsent: a.backgroundConsent === true,
      consentedAt: typeof a.consentedAt === 'string' ? a.consentedAt : null,
      lastTask: typeof a.lastTask === 'string' ? a.lastTask.slice(0, 12000) : '',
      lastEvent: typeof a.lastEvent === 'string' ? a.lastEvent.slice(0, 120) : 'restored',
      activeTurnId: typeof a.activeTurnId === 'string' ? a.activeTurnId : null,
      createdAt: typeof a.createdAt === 'string' ? a.createdAt : new Date().toISOString(),
      updatedAt: typeof a.updatedAt === 'string' ? a.updatedAt : new Date().toISOString()
    }));
    const ids = new Set();
    const names = new Set();
    for (const agent of agents) {
      if (ids.has(agent.id) || names.has(agent.name.toLowerCase())) throw new Error('The agent registry contains duplicate identities.');
      ids.add(agent.id);
      names.add(agent.name.toLowerCase());
    }
  }

  function persist() {
    const temp = `${file}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    writeFileSync(temp, `${JSON.stringify({ schemaVersion: 1, agents }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    chmodSync(temp, 0o600);
    renameSync(temp, file);
    chmodSync(file, 0o600);
  }

  for (const agent of agents) {
    const directory = path.join(agentsRoot, agent.id);
    if (existsSync(directory)) {
      const stat = lstatSync(directory);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Unsafe workspace entry for agent ${agent.id}.`);
      if (!realpathSync(directory).startsWith(agentsReal + path.sep)) throw new Error(`Agent workspace escaped the private root: ${agent.id}.`);
      chownSync(directory, runtimeUid, runtimeGid);
      chmodSync(directory, 0o2770);
    } else {
      throw new Error(`Private workspace for worker ${agent.id} is missing. Check or restore the dex-workspaces volume before starting DeltaCodex.`);
    }
    if (agent.status === 'running' || agent.status === 'starting') {
      agent.status = 'interrupted';
      agent.activeTurnId = null;
      agent.lastEvent = 'server-restarted';
      agent.updatedAt = new Date().toISOString();
    }
  }
  persist();

  function find(id) {
    return agents.find(agent => agent.id === String(id)) || null;
  }

  return Object.freeze({
    list() {
      return agents.map(agent => copyAgent(agent, agentsRoot)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },
    get(id) {
      const agent = find(id);
      return agent ? copyAgent(agent, agentsRoot) : null;
    },
    workspacePath(id) {
      if (!ID_PATTERN.test(String(id))) throw new Error('Invalid agent ID.');
      const agent = find(id);
      if (!agent) throw new Error('Agent not found.');
      const directory = path.join(agentsRoot, agent.id);
      const stat = lstatSync(directory);
      if (stat.isSymbolicLink() || !stat.isDirectory() || !realpathSync(directory).startsWith(agentsReal + path.sep)) {
        throw new Error('The agent workspace failed its private-path check.');
      }
      return directory;
    },
    create({ name, role, backgroundConsent }) {
      if (backgroundConsent !== true) throw new Error('Explicit background-work consent is required before creating an agent.');
      if (!Object.hasOwn(AGENT_ROLES, role)) throw new Error('Choose a valid agent role.');
      const normalizedName = cleanName(name);
      if (agents.some(a => a.name.toLowerCase() === normalizedName.toLowerCase())) {
        throw new Error('An agent with that name already exists.');
      }
      const id = crypto.randomUUID();
      const directory = path.join(agentsRoot, id);
      mkdirSync(directory, { mode: 0o2770 });
      chownSync(directory, runtimeUid, runtimeGid);
      chmodSync(directory, 0o2770);
      const now = new Date().toISOString();
      const agent = {
        id,
        name: normalizedName,
        role,
        status: 'idle',
        threadId: null,
        backgroundConsent: true,
        consentedAt: now,
        lastTask: '',
        lastEvent: 'created',
        activeTurnId: null,
        createdAt: now,
        updatedAt: now
      };
      agents.push(agent);
      persist();
      return copyAgent(agent, agentsRoot);
    },
    findByThread(threadId) {
      if (!threadId) return null;
      const agent = agents.find(a => a.threadId === threadId);
      return agent ? copyAgent(agent, agentsRoot) : null;
    },
    setThread(id, threadId) {
      const agent = find(id);
      if (!agent) throw new Error('Agent not found.');
      if (typeof threadId !== 'string' || !threadId) throw new Error('Codex did not return a valid thread ID.');
      if (agents.some(candidate => candidate.id !== id && candidate.threadId === threadId)) throw new Error('That Codex thread is already assigned to another worker.');
      agent.threadId = threadId;
      agent.status = 'idle';
      agent.updatedAt = new Date().toISOString();
      persist();
      return copyAgent(agent, agentsRoot);
    },
    setTask(id, message, activeTurnId, status = 'running') {
      const agent = find(id);
      if (!agent) throw new Error('Agent not found.');
      if (!STATUS_SET.has(status)) throw new Error('Invalid agent status.');
      agent.lastTask = String(message ?? '').slice(0, 12000);
      agent.activeTurnId = typeof activeTurnId === 'string' ? activeTurnId : null;
      agent.status = status;
      agent.lastEvent = status;
      agent.updatedAt = new Date().toISOString();
      persist();
      return copyAgent(agent, agentsRoot);
    },
    setStatus(id, status, activeTurnId = null, event = status) {
      const agent = find(id);
      if (!agent || !STATUS_SET.has(status)) return null;
      agent.status = status;
      agent.activeTurnId = typeof activeTurnId === 'string' ? activeTurnId : null;
      agent.lastEvent = String(event || status).slice(0, 120);
      agent.updatedAt = new Date().toISOString();
      persist();
      return copyAgent(agent, agentsRoot);
    },
    touch(id, event) {
      const agent = find(id);
      if (!agent) return null;
      agent.lastEvent = String(event || 'activity').slice(0, 120);
      agent.updatedAt = new Date().toISOString();
      persist();
      return copyAgent(agent, agentsRoot);
    }
  });
}
