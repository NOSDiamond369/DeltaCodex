import express from 'express';
import multer from 'multer';
import { WebSocketServer, WebSocket } from 'ws';
import { spawn } from 'node:child_process';
import { mkdirSync, existsSync, statSync, lstatSync, readdirSync, realpathSync, unlinkSync, readFileSync, writeFileSync, chmodSync, chownSync, renameSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import readline from 'node:readline';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { createPairingCode, safeEqualString, sha256Hex } from './lib/security.js';
import { resolveWorkspacePath } from './lib/workspace.js';

const VERSION = '0.4.0';
const APP_NAME = 'DeltaCodex';
const PORT = Number(process.env.PORT || 3080);
if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65534) throw new Error('PORT must be an integer from 1024 through 65534 (the Git helper broker uses PORT + 1).');
const HOST = process.env.HOST || '127.0.0.1';
// The owner-only workspace access key is stable across restarts.
// Retrieve it only through the local Unix socket using scripts/admin.mjs.
const ADMIN_SOCKET_PATH = '/tmp/deltacodex-admin.sock';
const CODEX_BIN = process.env.CODEX_BIN || 'codex';
const CODEX_UID = process.env.CODEX_UID === undefined ? null : Number(process.env.CODEX_UID);
const CODEX_GID = process.env.CODEX_GID === undefined ? null : Number(process.env.CODEX_GID);
if ((CODEX_UID === null) !== (CODEX_GID === null) || (CODEX_UID !== null && (!Number.isInteger(CODEX_UID) || CODEX_UID < 1 || !Number.isInteger(CODEX_GID) || CODEX_GID < 1))) {
  throw new Error('CODEX_UID and CODEX_GID must both be valid positive integers when configured.');
}
const CODEX_HOME = path.resolve(process.env.CODEX_HOME || '/data/codex');
const APP_DATA = path.resolve(process.env.APP_DATA || path.join(CODEX_HOME, 'app-data'));
const WORKSPACE = path.resolve(process.env.CODEX_WORKSPACE || '/workspace');
const UPLOAD_DIR = path.join(WORKSPACE, '.deltacodex-uploads');
const CODEX_GIT_HOME = path.join(CODEX_HOME, 'git-home');
const GIT_CONFIG_PATH = path.join(CODEX_GIT_HOME, '.gitconfig');
const GIT_HELPER_PORT = PORT + 1;
const META_PATH = path.join(APP_DATA, 'deltacodex-siwc.json');
const CREDENTIAL_PATH = path.join(APP_DATA, 'siwc-credentials.json');
const AGENT_STATE_PATH = path.join(APP_DATA, 'agent-state.json');
const ACCESS_KEY_PATH = path.join(APP_DATA, 'access-key');
const PUBLIC_ORIGIN = process.env.PUBLIC_ORIGIN || '';
let WS_ORIGIN = '';
if (PUBLIC_ORIGIN) {
  const parsedOrigin = new URL(PUBLIC_ORIGIN);
  if (!['https:', 'http:'].includes(parsedOrigin.protocol) || parsedOrigin.pathname !== '/' || parsedOrigin.search || parsedOrigin.hash || parsedOrigin.username || parsedOrigin.password) {
    throw new Error('PUBLIC_ORIGIN must be an origin only, for example https://codex.example.com');
  }
  WS_ORIGIN = parsedOrigin.origin.replace(/^http/, 'ws');
}
if (PUBLIC_ORIGIN.startsWith('http://') && !/^(http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$)/.test(PUBLIC_ORIGIN)) {
  throw new Error('PUBLIC_ORIGIN must use HTTPS outside localhost.');
}
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_UPLOAD_FILES = 12;

for (const dir of [CODEX_HOME, CODEX_GIT_HOME, APP_DATA, WORKSPACE, UPLOAD_DIR]) mkdirSync(dir, { recursive: true, mode: 0o700 });
// The App Server runs under a dedicated UID in Docker. Its group can write its
// own workspace and Codex state, but it cannot read the server-owned admin socket
// or the private SIWC registration metadata under APP_DATA.
if (CODEX_UID === null) {
  chmodSync(CODEX_HOME, 0o700);
  chmodSync(WORKSPACE, 0o700);
}
chmodSync(CODEX_GIT_HOME, 0o2770);
chmodSync(UPLOAD_DIR, 0o2770);
chmodSync(APP_DATA, 0o750);

const AGENT_BLUEPRINTS = [
  { id: 'conductor', name: 'Conductor', title: 'Mission control', mark: '01', description: 'Decomposes missions, routes work, and keeps outcomes coherent.', prompt: 'You are Conductor, the mission-control agent. Decompose work into independently verifiable steps, identify dependencies, and report concise handoffs. Do not claim another agent has completed work unless its result is visible.' },
  { id: 'architect', name: 'Architect', title: 'Systems design', mark: '02', description: 'Architecture, interfaces, invariants, and long-range coherence.', prompt: 'You are Architect. Focus on system boundaries, data flow, lifecycle, failure modes, invariants, and maintainable design. Produce decisions with rationale and concrete acceptance criteria.' },
  { id: 'builder', name: 'Builder', title: 'Implementation', mark: '03', description: 'Turns approved direction into complete, scoped code.', prompt: 'You are Builder. Implement the requested work in your assigned workspace. Preserve existing behavior, make complete changes, and report exact files changed and validation performed. Never invent test results.' },
  { id: 'sentinel', name: 'Sentinel', title: 'Security review', mark: '04', description: 'Threat modelling, hardening, boundary checks, and adversarial review.', prompt: 'You are Sentinel. Review assumptions adversarially, prioritize exploitable risks, validate trust boundaries, and recommend specific mitigations. Distinguish confirmed findings from hypotheses.' }
];
function freshAgentState() { return { version: 1, agents: AGENT_BLUEPRINTS.map(agent => ({ ...agent, workspace: path.join(WORKSPACE, 'agents', agent.id), threadId: null, status: 'idle', currentTaskId: null, updatedAt: new Date().toISOString() })), tasks: [] }; }
function saveAgentState() { const temp = AGENT_STATE_PATH + '.' + crypto.randomBytes(6).toString('hex') + '.tmp'; writeFileSync(temp, JSON.stringify(agentState, null, 2) + '\n', { mode: 0o600, flag: 'wx' }); chmodSync(temp, 0o600); renameSync(temp, AGENT_STATE_PATH); chmodSync(AGENT_STATE_PATH, 0o600); }
function loadAgentState() {
  let state = freshAgentState();
  if (existsSync(AGENT_STATE_PATH)) { try { const saved = JSON.parse(readFileSync(AGENT_STATE_PATH, 'utf8')); if (saved?.version === 1 && Array.isArray(saved.agents) && Array.isArray(saved.tasks)) { state = freshAgentState(); for (const agent of state.agents) { const prior = saved.agents.find(item => item.id === agent.id); if (prior) { agent.threadId = typeof prior.threadId === 'string' ? prior.threadId : null; agent.status = ['idle','working','interrupted','failed'].includes(prior.status) ? prior.status : 'idle'; agent.currentTaskId = typeof prior.currentTaskId === 'string' ? prior.currentTaskId : null; agent.updatedAt = prior.updatedAt || agent.updatedAt; } } state.tasks = saved.tasks.filter(task => task && typeof task.id === 'string' && AGENT_BLUEPRINTS.some(agent => agent.id === task.agentId)).slice(0, 100); } } catch (error) { console.error('Could not read agent state: ' + error.message); } }
  for (const task of state.tasks) if (['queued','running'].includes(task.status)) { task.status = 'interrupted'; task.updatedAt = new Date().toISOString(); const agent = state.agents.find(item => item.id === task.agentId); if (agent) { agent.status = 'interrupted'; agent.currentTaskId = task.id; } }
  for (const agent of state.agents) { mkdirSync(agent.workspace, { recursive: true, mode: 0o2770 }); chmodSync(agent.workspace, 0o2770); if (CODEX_UID !== null) chownSync(agent.workspace, CODEX_UID, CODEX_GID); }
  return state;
}
let agentState = loadAgentState();
function loadOrCreateAccessKey() {
  if (existsSync(ACCESS_KEY_PATH)) {
    const info = lstatSync(ACCESS_KEY_PATH);
    if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0) throw new Error('DeltaCodex access key must be a regular file with owner-only 0600 permissions.');
    const value = readFileSync(ACCESS_KEY_PATH, 'utf8').trim();
    if (!/^[A-Za-z0-9_-]{40,64}$/.test(value)) throw new Error('DeltaCodex access key file is malformed.');
    return value;
  }
  const value = crypto.randomBytes(32).toString('base64url');
  const temp = ACCESS_KEY_PATH + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
  writeFileSync(temp, value + '\n', { mode: 0o600, flag: 'wx' });
  chmodSync(temp, 0o600); renameSync(temp, ACCESS_KEY_PATH); chmodSync(ACCESS_KEY_PATH, 0o600);
  return value;
}
const TOKEN = loadOrCreateAccessKey();

// Codex's own auth store is disabled. DeltaCodex supplies a short-lived SIWC
// access token to the App Server child process via ACCESS_TOKEN.
const legacyAuthPath = path.join(CODEX_HOME, 'auth.json');
if (existsSync(legacyAuthPath)) {
  throw new Error(`Legacy Codex credentials found at ${legacyAuthPath}. Stop the old service and remove this file before starting 0.3.0. DeltaCodex will not import or reuse persistent Codex credentials.`);
}
const codexConfigPath = path.join(CODEX_HOME, 'config.toml');
// Use an app-owned, minimal configuration. Do not inherit arbitrary MCP server
// definitions that could explicitly forward the App Server's ACCESS_TOKEN.
writeFileSync(codexConfigPath, 'cli_auth_credentials_store = "ephemeral"\n\n[features]\ngoals = true\n', { mode: 0o640 });
chmodSync(codexConfigPath, 0o640);
// GitHub credentials are made available only through a loopback credential
// broker. The raw GitHub token is never placed in the Codex process environment.
writeFileSync(GIT_CONFIG_PATH, `[credential]\n\thelper = !node /app/scripts/git-credential-helper.mjs http://127.0.0.1:${GIT_HELPER_PORT}/credential\n`, { mode: 0o640 });
chmodSync(GIT_CONFIG_PATH, 0o640);

function validateMetadata(parsed) {
  if (typeof parsed.hostId !== 'string' || !/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(parsed.hostId)) throw new Error('Invalid DeltaCodex host ID metadata.');
  if (parsed.clientId !== null && (typeof parsed.clientId !== 'string' || !/^oaiapp_[A-Za-z0-9_-]{8,}$/.test(parsed.clientId))) throw new Error('Invalid DeltaCodex client ID metadata.');
  return parsed;
}
function readMetadata() {
  const legacyPath = path.join(CODEX_HOME, 'deltacodex-siwc.json');
  if (!existsSync(META_PATH) && existsSync(legacyPath)) {
    const legacy = validateMetadata(JSON.parse(readFileSync(legacyPath, 'utf8')));
    writeFileSync(META_PATH, `${JSON.stringify(legacy, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    unlinkSync(legacyPath);
  }
  if (!existsSync(META_PATH)) {
    const metadata = { hostId: `urn:uuid:${crypto.randomUUID()}`, clientId: null };
    writeFileSync(META_PATH, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    return metadata;
  }
  return validateMetadata(JSON.parse(readFileSync(META_PATH, 'utf8')));
}
let metadata = readMetadata();
function saveMetadata(next) {
  const temp = `${META_PATH}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  chmodSync(temp, 0o600);
  renameSync(temp, META_PATH);
  chmodSync(META_PATH, 0o600);
  metadata = next;
}
const app = express();
try { unlinkSync(ADMIN_SOCKET_PATH); } catch (error) { if (error.code !== 'ENOENT') throw error; }
const adminServer = net.createServer(socket => {
  socket.setTimeout(2000);
  let request = '';
  socket.on('timeout', () => socket.destroy());
  socket.on('data', chunk => {
    request += chunk.toString('utf8');
    if (request.length > 64) { socket.end('ERR request too large\n'); return; }
    const newline = request.indexOf('\n');
    if (newline < 0) return;
    if (request.slice(0, newline).trim() !== 'show-access-key') { socket.end('ERR unknown command\n'); return; }
    socket.end(`${TOKEN}\n`);
  });
  socket.on('error', () => {});
});
adminServer.listen(ADMIN_SOCKET_PATH, () => chmodSync(ADMIN_SOCKET_PATH, 0o600));
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use((_req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Content-Security-Policy': `default-src 'self'; connect-src 'self' ${WS_ORIGIN || 'ws: wss:'}; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`,
    'Cache-Control': 'no-store'
  });
  next();
});
app.use(express.json({ limit: '2mb' }));

let codexReady = false;
let codexError = 'Connect your ChatGPT account to start Codex.';
let stopping = false;
let child = null;
let restartDelay = 1500;
let restartTimer = null;
let nextRpcId = 1;
const authenticatedClients = new Set();
const pendingRpc = new Map();
const pendingServerRequests = new Map();
const githubDeviceSessions = new Map();
const siwcPairSessions = new Map();
let githubAccessToken = null;
let githubAccount = null;
let siwcSession = null; // Loaded from the owner's protected self-hosted credential record.
let refreshTimer = null;
let refreshDue = false;
let refreshPromise = null;
let refreshPromiseSession = null;
let codexBusy = false;
const activeCodexTurns = new Set();
const GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_ID || '';
let oidcPromise = null;
let jwks = null;

const safeEqual = safeEqualString;
const digest = sha256Hex;
function authenticate(req, res, next) {
  const header = req.headers.authorization || '';
  const supplied = header.startsWith('Bearer ') ? header.slice(7) : req.headers['x-app-token'];
  if (!safeEqual(supplied, TOKEN)) return res.status(401).json({ error: 'Unauthorized' });
  next();
}
function sendToSocket(ws, payload) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}
function sendApp(message) {
  if (!child || child.exitCode !== null || !child.stdin?.writable) throw new Error('Codex App Server is not running. Connect your ChatGPT account first.');
  child.stdin.write(`${JSON.stringify(message)}\n`);
}
function rpc(method, params = {}, timeoutMs = 120000) {
  const id = nextRpcId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRpc.delete(id);
      reject(new Error(`Codex request timed out: ${method}`));
    }, timeoutMs);
    pendingRpc.set(id, { resolve, reject, timer });
    try { sendApp({ jsonrpc: '2.0', id, method, params }); }
    catch (error) {
      clearTimeout(timer);
      pendingRpc.delete(id);
      reject(error);
    }
  });
}
function rejectPending(reason) {
  for (const entry of pendingRpc.values()) {
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
  }
  pendingRpc.clear();
}
function emit(payload) { for (const ws of authenticatedClients) sendToSocket(ws, payload); }
function redactDiagnostic(value) {
  let output = String(value ?? '');
  const secrets = [TOKEN, siwcSession?.accessToken, siwcSession?.refreshToken, githubAccessToken].filter(secret => typeof secret === 'string' && secret.length >= 16);
  for (const secret of secrets) output = output.split(secret).join('[REDACTED]');
  return output.replace(/(authorization\s*:\s*bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, '$1[REDACTED]');
}
function getOidc() {
  if (!oidcPromise) {
    oidcPromise = fetch('https://auth.openai.com/.well-known/openid-configuration', { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(15000) })
      .then(async response => {
        if (!response.ok) throw new Error('Could not load OpenAI identity metadata.');
        const config = await response.json();
        const urls = [config.issuer, config.jwks_uri, config.token_endpoint, config.revocation_endpoint].filter(Boolean);
        if (urls.some(value => new URL(value).origin !== 'https://auth.openai.com')) throw new Error('Unexpected OpenAI identity endpoint origin.');
        if (config.issuer !== 'https://auth.openai.com' || !config.jwks_uri || !config.revocation_endpoint) throw new Error('OpenAI identity metadata is incomplete.');
        jwks = createRemoteJWKSet(new URL(config.jwks_uri));
        return config;
      }).catch(error => { oidcPromise = null; jwks = null; throw error; });
  }
  return oidcPromise;
}
async function verifySiwcBundle(bundle, expectedClientId = null) {
  if (!bundle || typeof bundle !== 'object') throw new Error('Invalid sign-in payload.');
  const clientId = String(bundle.clientId || '');
  const accessToken = String(bundle.accessToken || '');
  const refreshToken = String(bundle.refreshToken || '');
  const idToken = String(bundle.idToken || '');
  const nonce = String(bundle.nonce || '');
  if (!/^oaiapp_[A-Za-z0-9_-]{8,}$/.test(clientId)) throw new Error('The issued ChatGPT client ID is invalid.');
  if (expectedClientId && clientId !== expectedClientId) throw new Error('The issued client ID does not match this host registration.');
  if (accessToken.length < 100 || refreshToken.length < 20 || idToken.length < 100 || nonce.length < 20) throw new Error('The returned OAuth credentials are incomplete.');
  const config = await getOidc();
  const id = await jwtVerify(idToken, jwks, { issuer: config.issuer, audience: clientId, nonce });
  const access = await jwtVerify(accessToken, jwks, { issuer: config.issuer, audience: 'https://api.openai.com/v1' });
  if (typeof id.payload.sub !== 'string' || !id.payload.sub) throw new Error('The verified ChatGPT account identity is missing.');
  if (access.payload.client_id !== clientId || access.payload.sub !== id.payload.sub) throw new Error('The access token does not belong to this ChatGPT registration.');
  const scopeText = String(bundle.scope || access.payload.scope || '');
  const granted = new Set(scopeText.split(/\s+/).filter(Boolean));
  for (const required of ['openid', 'offline_access', 'resource.invoke', 'chatgpt.tokens.use.direct']) {
    if (!granted.has(required)) throw new Error(`OpenAI did not grant the required ${required} permission.`);
  }
  if (!access.payload.exp || access.payload.exp * 1000 <= Date.now()) throw new Error('The supplied access token has expired.');
  return {
    clientId,
    accessToken,
    refreshToken,
    idToken,
    nonce,
    accountId: id.payload.sub,
    email: typeof id.payload.email === 'string' ? id.payload.email : null,
    expiresAt: access.payload.exp * 1000,
    scope: [...granted]
  };
}
function saveCredentialRecord(session) {
  const record = { email: session.email || null, issuer: 'https://auth.openai.com', subject: session.accountId, client_id: session.clientId, ext_agent_host_id: metadata.hostId, id_token: session.idToken, access_token: session.accessToken, refresh_token: session.refreshToken, token_type: 'Bearer', expires_at: session.expiresAt, expires_in: Math.max(0, Math.floor((session.expiresAt - Date.now()) / 1000)), scopes: session.scope, saved_at: new Date().toISOString() };
  const temp = CREDENTIAL_PATH + '.' + crypto.randomBytes(8).toString('hex') + '.tmp'; writeFileSync(temp, JSON.stringify(record, null, 2) + '\n', { mode: 0o600, flag: 'wx' }); chmodSync(temp, 0o600); renameSync(temp, CREDENTIAL_PATH); chmodSync(CREDENTIAL_PATH, 0o600);
}
function clearCredentialRecord() { try { unlinkSync(CREDENTIAL_PATH); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
function readCredentialRecord() {
  if (!existsSync(CREDENTIAL_PATH)) return null; const info = lstatSync(CREDENTIAL_PATH);
  if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0) throw new Error('The ChatGPT credential file must be a regular file with owner-only 0600 permissions.');
  const record = JSON.parse(readFileSync(CREDENTIAL_PATH, 'utf8'));
  if (record.issuer !== 'https://auth.openai.com' || record.ext_agent_host_id !== metadata.hostId) throw new Error('The saved ChatGPT credential record belongs to a different host.');
  if (!/^oaiapp_[A-Za-z0-9_-]{8,}$/.test(String(record.client_id || '')) || typeof record.access_token !== 'string' || typeof record.refresh_token !== 'string' || typeof record.id_token !== 'string' || typeof record.subject !== 'string') throw new Error('The saved ChatGPT credential record is incomplete.'); return record;
}
async function restoreCredentialRecord() {
  let record; try { record = readCredentialRecord(); } catch (error) { codexError = 'Saved ChatGPT credentials need attention: ' + error.message; console.error(codexError); return; } if (!record) return;
  try { const config = await getOidc(); let access = null; try { access = await jwtVerify(record.access_token, jwks, { issuer: config.issuer, audience: 'https://api.openai.com/v1' }); } catch (error) { if (Number(record.expires_at) > Date.now()) throw error; }
    if (access && (access.payload.client_id !== record.client_id || access.payload.sub !== record.subject)) throw new Error('The saved access token belongs to a different ChatGPT account.');
    const scope = Array.isArray(record.scopes) ? record.scopes : []; for (const required of ['openid','offline_access','resource.invoke','chatgpt.tokens.use.direct']) if (!scope.includes(required)) throw new Error('The saved grant is missing ' + required + '.');
    siwcSession = { clientId: record.client_id, accessToken: record.access_token, refreshToken: record.refresh_token, idToken: record.id_token, accountId: record.subject, email: record.email || null, expiresAt: Number(record.expires_at) || 0, scope };
    if (siwcSession.expiresAt <= Date.now() + 5 * 60_000) await refreshCodexSession(siwcSession); else { scheduleRefresh(); startCodex(); }
    console.log('Restored the protected ChatGPT plan session for this self-hosted host.');
  } catch (error) { siwcSession = null; codexError = 'Saved ChatGPT session needs attention: ' + error.message; console.error(codexError); }
}
function startCodex() {
  if (stopping || child || !siwcSession) return;
  codexReady = false;
  codexError = null;
  emit({ type: 'status', ready: false });
  const codexEnv = {
    PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: CODEX_GIT_HOME,
    LANG: process.env.LANG || 'C.UTF-8',
    CODEX_HOME,
    CODEX_WORKSPACE: WORKSPACE,
    GIT_CONFIG_GLOBAL: GIT_CONFIG_PATH,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    ACCESS_TOKEN: siwcSession.accessToken
  };
  if (process.env.SSL_CERT_FILE) codexEnv.SSL_CERT_FILE = process.env.SSL_CERT_FILE;
  const providerArgs = [
    'app-server', '--listen', 'stdio://',
    '-c', 'model_provider="openai_chatgpt_plan"',
    '-c', 'model_providers.openai_chatgpt_plan.name="ChatGPT plan"',
    '-c', 'model_providers.openai_chatgpt_plan.base_url="https://api.openai.com/v1"',
    '-c', 'model_providers.openai_chatgpt_plan.env_key="ACCESS_TOKEN"',
    '-c', 'model_providers.openai_chatgpt_plan.wire_api="responses"',
    '-c', 'model_providers.openai_chatgpt_plan.requires_openai_auth=false',
    '-c', 'model_providers.openai_chatgpt_plan.supports_websockets=false',
    '-c', 'shell_environment_policy.inherit="core"',
    '-c', 'shell_environment_policy.ignore_default_excludes=false',
    '-c', 'allow_login_shell=false'
  ];
  const spawnOptions = { cwd: WORKSPACE, env: codexEnv, stdio: ['pipe', 'pipe', 'pipe'] };
  if (CODEX_UID !== null) { spawnOptions.uid = CODEX_UID; spawnOptions.gid = CODEX_GID; }
  const current = spawn(CODEX_BIN, providerArgs, spawnOptions);
  child = current;
  const lines = readline.createInterface({ input: current.stdout });
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); }
    catch { emit({ type: 'diagnostic', text: line.slice(0, 1000) }); return; }
    if (message.method && message.id !== undefined) {
      pendingServerRequests.set(message.id, { method: message.method, params: message.params || {} });
      emit({ type: 'server-request', id: message.id, method: message.method, params: message.params || {} });
      return;
    }
    if (message.id !== undefined && pendingRpc.has(message.id)) {
      const pending = pendingRpc.get(message.id);
      pendingRpc.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error.message || 'Codex request failed'));
      else pending.resolve(message.result);
      return;
    }
    if (message.method) {
      const eventThread = message.params?.threadId || message.params?.turn?.threadId || message.params?.turn?.id;
      if (message.method === 'turn/started' && eventThread) activeCodexTurns.add(eventThread);
      if (['turn/completed', 'turn/failed', 'turn/interrupted'].includes(message.method) && eventThread) activeCodexTurns.delete(eventThread);
      codexBusy = activeCodexTurns.size > 0;
      if (!codexBusy && refreshDue) refreshCurrentSession();
      emit({ type: 'event', method: message.method, params: message.params || {} });
    }
  });
  current.stderr.on('data', chunk => emit({ type: 'diagnostic', text: redactDiagnostic(chunk.toString()).slice(0, 1000) }));
  current.on('error', error => {
    codexError = `Could not start Codex App Server: ${error.message}`;
    emit({ type: 'error', error: codexError });
  });
  current.on('exit', (code, signal) => {
    if (child === current) child = null;
    codexReady = false;
    codexBusy = false;
    rejectPending('Codex App Server exited');
    pendingServerRequests.clear();
    emit({ type: 'status', ready: false, code, signal });
    if (!stopping && siwcSession) {
      codexError = `Codex App Server exited (code ${code ?? 'unknown'}, signal ${signal ?? 'none'}). Restarting.`;
      emit({ type: 'error', error: codexError });
      restartTimer = setTimeout(() => { restartTimer = null; startCodex(); }, restartDelay);
      restartTimer.unref();
      restartDelay = Math.min(restartDelay * 2, 15000);
    }
  });
  (async () => {
    try {
      await rpc('initialize', { clientInfo: { name: APP_NAME, title: APP_NAME, version: VERSION }, capabilities: { experimentalApi: true } }, 30000);
      sendApp({ method: 'initialized', params: {} });
      if (child === current && current.exitCode === null) {
        codexError = null;
        codexReady = true;
        restartDelay = 1500;
        emit({ type: 'status', ready: true });
      }
    } catch (error) {
      codexError = `Codex initialization failed: ${error.message}`;
      emit({ type: 'error', error: codexError });
      if (child === current && current.exitCode === null) current.kill('SIGTERM');
    }
  })();
}
function stopCodex(reason = 'Codex disconnected') {
  clearTimeout(restartTimer);
  restartTimer = null;
  codexReady = false;
  codexBusy = false;
  rejectPending(reason);
  pendingServerRequests.clear();
  const current = child;
  if (current) current.kill('SIGTERM');
  emit({ type: 'status', ready: false });
}
function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = null;
  refreshDue = false;
  if (!siwcSession) return;
  // Refresh five minutes before the one-hour access token expiry.
  const delay = Math.max(10_000, siwcSession.expiresAt - Date.now() - 5 * 60_000);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    if (codexBusy) { refreshDue = true; return; }
    refreshCurrentSession();
  }, delay);
  refreshTimer.unref();
}
function refreshCurrentSession() {
  const expectedSession = siwcSession;
  if (!expectedSession) return;
  refreshCodexSession(expectedSession).catch(error => handleRefreshFailure(error, expectedSession));
}
async function refreshCodexSession(session) {
  if (!session || siwcSession !== session) return;
  if (refreshPromise) {
    if (refreshPromiseSession === session) return refreshPromise;
    await refreshPromise.catch(() => {});
    if (siwcSession !== session) return;
  }
  refreshDue = false;
  const task = (async () => {
    const config = await getOidc();
    if (siwcSession !== session) return;
    const response = await fetch(config.token_endpoint, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: session.clientId, refresh_token: session.refreshToken, resource: 'https://api.openai.com/v1' })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.access_token || !data.refresh_token) throw new Error(data.error_description || data.error || 'OpenAI token refresh failed. Sign in again.');
    const access = await jwtVerify(data.access_token, jwks, { issuer: config.issuer, audience: 'https://api.openai.com/v1' });
    if (siwcSession !== session) return;
    if (access.payload.client_id !== session.clientId || access.payload.sub !== session.accountId || !access.payload.exp) throw new Error('Refreshed token identity did not match the connected account.');
    const refreshedScopes = new Set(String(data.scope || access.payload.scope || '').split(/\s+/).filter(Boolean));
    for (const required of ['openid', 'offline_access', 'resource.invoke', 'chatgpt.tokens.use.direct']) {
      if (!refreshedScopes.has(required)) throw new Error(`The refreshed token no longer grants the required ${required} permission.`);
    }
    session.accessToken = data.access_token;
    session.refreshToken = data.refresh_token;
    session.expiresAt = access.payload.exp * 1000;
    saveCredentialRecord(session);
    scheduleRefresh();
    const current = child;
    if (current) current.kill('SIGTERM');
    else startCodex();
  })();
  refreshPromise = task;
  refreshPromiseSession = session;
  try { await task; }
  finally {
    if (refreshPromise === task) {
      refreshPromise = null;
      refreshPromiseSession = null;
    }
  }
}
function handleRefreshFailure(error, expectedSession = siwcSession) {
  if (!expectedSession || siwcSession !== expectedSession) return;
  codexError = `ChatGPT session refresh failed: ${error.message}`;
  emit({ type: 'error', error: codexError });
  siwcSession = null;
  clearTimeout(refreshTimer);
  refreshTimer = null;
  stopCodex('ChatGPT session expired. Sign in again.');
  emit({ type: 'provider-status', provider: 'codex', connected: false });
}
async function revokeRefreshToken(refreshToken, clientId) {
  try {
    const config = await getOidc();
    const response = await fetch(config.revocation_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: refreshToken, token_type_hint: 'refresh_token', client_id: clientId }),
      signal: AbortSignal.timeout(5_000)
    });
    return response.status === 200;
  } catch { return false; }
}

app.get('/health', (_req, res) => res.status(200).json({ ok: true, codexReady, codexConnected: Boolean(siwcSession) }));
app.use(express.static(path.join(process.cwd(), 'public'), { index: 'index.html', etag: true, maxAge: 0 }));

// Pairing routes are public only to a high-entropy, short-lived, one-time secret.
app.post('/api/siwc/pair/info', async (req, res) => {
  const pairCode = String(req.headers['x-deltacodex-pair'] || '');
  const entry = siwcPairSessions.get(digest(pairCode));
  if (!entry || Date.now() > entry.expiresAt) return res.status(401).json({ error: 'Pairing code is invalid or expired.' });
  res.json({ hostId: metadata.hostId, clientId: metadata.clientId, idTokenHint: siwcSession?.idToken || readCredentialRecord()?.id_token || null, appName: APP_NAME });
});
app.post('/api/siwc/pair/import', async (req, res) => {
  if (siwcSession) return res.status(409).json({ error: 'ChatGPT is already connected. Disconnect first to replace the session.' });
  const pairCode = String(req.headers['x-deltacodex-pair'] || '');
  const key = digest(pairCode);
  const pairing = siwcPairSessions.get(key);
  if (!pairing || Date.now() > pairing.expiresAt) { siwcPairSessions.delete(key); return res.status(401).json({ error: 'Pairing code is invalid, expired, or already used.' }); }
  siwcPairSessions.delete(key);
  try {
    const verified = await verifySiwcBundle(req.body, metadata.clientId);
    saveMetadata({ ...metadata, clientId: verified.clientId });
    saveCredentialRecord(verified);
    siwcSession = verified;
    scheduleRefresh();
    if (child) child.kill('SIGTERM'); else startCodex();
    emit({ type: 'provider-status', provider: 'codex', connected: true });
    res.json({ connected: true, account: { email: verified.email }, expiresAt: verified.expiresAt });
  } catch (error) {
    res.status(400).json({ error: error.message || 'ChatGPT sign-in validation failed.' });
  }
});

app.use('/api', authenticate);
app.get('/api/agents', (_req, res) => res.json({ agents: agentState.agents.map(({ prompt, ...agent }) => agent), tasks: agentState.tasks.slice(0, 32) }));
app.post('/api/agents/dispatch', async (req, res) => {
  if (!codexReady) return res.status(503).json({ error: 'Codex is not ready. Connect ChatGPT before dispatching a mission.' });
  const message = String(req.body?.message || '').trim(); if (!message || message.length > 12000) return res.status(400).json({ error: 'A mission between 1 and 12,000 characters is required.' });
  const ids = [...new Set((Array.isArray(req.body?.agentIds) ? req.body.agentIds : ['conductor']).map(String))]; if (!ids.length || ids.length > AGENT_BLUEPRINTS.length) return res.status(400).json({ error: 'Select between one and four agents.' });
  const selected = ids.map(id => agentState.agents.find(agent => agent.id === id)); if (selected.some(agent => !agent)) return res.status(400).json({ error: 'One or more selected agents do not exist.' }); if (selected.some(agent => agent.status === 'working')) return res.status(409).json({ error: 'One of the selected agents is already working on a mission.' });
  const model = typeof req.body?.model === 'string' ? req.body.model : undefined, effort = typeof req.body?.effort === 'string' ? req.body.effort : undefined, files = Array.isArray(req.body?.files) ? req.body.files.slice(0, 12) : [];
  const created = selected.map(agent => { const task = { id: crypto.randomUUID(), agentId: agent.id, threadId: agent.threadId, turnId: null, message, status: 'queued', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }; agent.status = 'working'; agent.currentTaskId = task.id; agent.updatedAt = task.updatedAt; agentState.tasks.unshift(task); return { agent, task }; }); agentState.tasks = agentState.tasks.slice(0, 100); saveAgentState();
  const results = await Promise.all(created.map(async ({ agent, task }) => {
    try { ensureAgentWorkspace(agent);
      if (!agent.threadId) { const started = await rpc('thread/start', { cwd: agent.workspace, ...(model ? { model } : {}), serviceName: 'deltacodex' }, 60000); agent.threadId = started.thread?.id; if (!agent.threadId) throw new Error('Codex did not return a persistent thread ID for this agent.'); task.threadId = agent.threadId; }
      const input = [{ type: 'text', text: '[DeltaCodex agent: ' + agent.name + ' | ' + agent.title + ']\n' + agent.prompt + '\n\nMission from the owner:\n' + message }];
      for (const file of files) { const resolved = path.resolve(String(file?.path || '')); if (!resolved.startsWith(UPLOAD_DIR + path.sep) || !existsSync(resolved) || !lstatSync(resolved).isFile()) continue; const name = String(file?.name || path.basename(resolved)).slice(0,240); input[0].text += '\n\nAttached file: ' + name + '\nServer path: ' + resolved; if (String(file?.mime || '').startsWith('image/')) input.push({ type: 'localImage', path: resolved }); }
      const params = { threadId: agent.threadId, input, cwd: agent.workspace, approvalPolicy: 'on-request', sandboxPolicy: { type: 'workspaceWrite', writableRoots: [agent.workspace], readOnlyAccess: { type: 'restricted', includePlatformDefaults: false, readableRoots: [agent.workspace, UPLOAD_DIR] }, excludeSlashTmp: true, excludeTmpdirEnvVar: true, networkAccess: true }, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
      const turn = await rpc('turn/start', params, 60000); task.turnId = turn.turn?.id || null; task.status = 'running'; task.updatedAt = new Date().toISOString(); agent.status = 'working'; saveAgentState(); return { taskId: task.id, agentId: agent.id, threadId: agent.threadId, turnId: task.turnId, status: task.status };
    } catch (error) { task.status = 'failed'; task.result = error.message.slice(0,1000); task.updatedAt = new Date().toISOString(); agent.status = 'failed'; agent.currentTaskId = null; saveAgentState(); return { taskId: task.id, agentId: agent.id, threadId: agent.threadId, status: 'failed', error: error.message }; }
  }));
  res.status(202).json({ accepted: results.some(item => item.status === 'running'), results, primaryThreadId: results[0]?.threadId || null });
});
app.post('/api/agents/interrupt', async (req, res) => {
  const requested = Array.isArray(req.body?.agentIds) ? req.body.agentIds.map(String) : []; const selected = agentState.agents.filter(agent => requested.length ? requested.includes(agent.id) : agent.status === 'working');
  const results = await Promise.all(selected.map(async agent => { const task = agentState.tasks.find(item => item.id === agent.currentTaskId); if (!task?.threadId || !task?.turnId) return { agentId: agent.id, interrupted: false, reason: 'No active turn ID is available.' }; try { await rpc('turn/interrupt', { threadId: task.threadId, turnId: task.turnId }, 30000); return { agentId: agent.id, interrupted: true }; } catch (error) { return { agentId: agent.id, interrupted: false, reason: error.message }; } }));
  res.json({ results });
});
const upload = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: MAX_UPLOAD_BYTES, files: MAX_UPLOAD_FILES, fields: 0, parts: MAX_UPLOAD_FILES, fieldNameSize: 100, fieldArrayIndexLimit: 0 },
  fileFilter: (_req, file, cb) => {
    if (!file.originalname || file.originalname.length > 240) return cb(new Error('Invalid file name'));
    cb(null, true);
  }
});
app.post('/api/siwc/pair/create', (_req, res) => {
  if (siwcSession) return res.status(409).json({ error: 'ChatGPT is already connected. Disconnect first to replace the session.' });
  for (const [key, value] of siwcPairSessions) if (Date.now() > value.expiresAt) siwcPairSessions.delete(key);
  siwcPairSessions.clear();
  const pairCode = createPairingCode();
  siwcPairSessions.set(digest(pairCode), { expiresAt: Date.now() + 10 * 60_000 });
  res.json({ pairCode, expiresIn: 600, hostId: metadata.hostId });
});
app.get('/api/siwc/status', (_req, res) => res.json({
  connected: Boolean(siwcSession),
  account: siwcSession ? { email: siwcSession.email } : null,
  expiresAt: siwcSession?.expiresAt || null,
  persistent: existsSync(CREDENTIAL_PATH),
  codexReady
}));
app.post('/api/siwc/disconnect', async (_req, res) => {
  const previous = siwcSession;
  siwcSession = null;
  clearTimeout(refreshTimer);
  refreshTimer = null;
  refreshDue = false;
  stopCodex();
  siwcPairSessions.clear();
  const revoked = previous ? await revokeRefreshToken(previous.refreshToken, previous.clientId) : true;
  clearCredentialRecord();
  emit({ type: 'provider-status', provider: 'codex', connected: false });
  res.json({ connected: false, revocationConfirmed: revoked });
});
function workspacePath(relative = '') {
  return resolveWorkspacePath(WORKSPACE, relative);
}
function ensureAgentWorkspace(agent) { mkdirSync(agent.workspace, { recursive: true, mode: 0o2770 }); chmodSync(agent.workspace, 0o2770); if (CODEX_UID !== null) chownSync(agent.workspace, CODEX_UID, CODEX_GID); }
function updateAgentFromCodexEvent(method, params = {}) {
  const threadId = params.threadId || params.turn?.threadId || params.item?.threadId; if (!threadId) return;
  const task = agentState.tasks.find(item => item.threadId === threadId && ['queued','running'].includes(item.status)); if (!task) return; const agent = agentState.agents.find(item => item.id === task.agentId);
  if (method === 'turn/started') { task.turnId = params.turn?.id || task.turnId; task.status = 'running'; if (agent) { agent.status = 'working'; agent.currentTaskId = task.id; } }
  if (['turn/completed','turn/failed','turn/interrupted'].includes(method)) { const status = params.turn?.status || (method === 'turn/interrupted' ? 'interrupted' : method === 'turn/failed' ? 'failed' : 'completed'); task.status = status === 'completed' ? 'completed' : status === 'interrupted' ? 'interrupted' : 'failed'; task.result = typeof params.turn?.error?.message === 'string' ? params.turn.error.message.slice(0,1000) : null; task.completedAt = new Date().toISOString(); if (agent && agent.currentTaskId === task.id) { agent.status = task.status === 'interrupted' ? 'interrupted' : task.status === 'failed' ? 'failed' : 'idle'; agent.currentTaskId = null; } }
  task.updatedAt = new Date().toISOString(); if (agent) agent.updatedAt = new Date().toISOString(); saveAgentState();
}
app.get('/api/files', (req, res) => {
  try {
    const dir = workspacePath(req.query.path || '');
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return res.status(404).json({ error: 'Folder not found.' });
    const entries = readdirSync(dir, { withFileTypes: true }).filter(entry => !entry.isSymbolicLink() && entry.name !== '.deltacodex-uploads').map(entry => {
      const info = lstatSync(path.join(dir, entry.name));
      return { name: entry.name, type: info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other', size: info.isFile() ? info.size : 0, modifiedAt: info.mtimeMs };
    }).filter(entry => entry.type !== 'other').sort((a,b) => a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1);
    res.json({ path: String(req.query.path || ''), entries });
  } catch (error) { res.status(400).json({ error: error.message }); }
});
app.get('/api/file', (req, res) => {
  try {
    const file = workspacePath(req.query.path || '');
    if (!existsSync(file) || !lstatSync(file).isFile()) return res.status(404).json({ error: 'File not found.' });
    const info = statSync(file);
    if (info.size > 1048576) return res.status(413).json({ error: 'Files over 1 MiB must be downloaded instead of edited here.' });
    const content = readFileSync(file);
    if (content.includes(0)) return res.status(415).json({ error: 'Binary files cannot be edited in the browser.' });
    res.json({ path: String(req.query.path || ''), content: content.toString('utf8'), size: info.size });
  } catch (error) { res.status(400).json({ error: error.message }); }
});
app.get('/api/file/download', (req, res) => {
  try {
    const file = workspacePath(req.query.path || '');
    if (!existsSync(file) || !lstatSync(file).isFile()) return res.status(404).json({ error: 'File not found.' });
    res.download(file, path.basename(file));
  } catch (error) { res.status(400).json({ error: error.message }); }
});
app.put('/api/file', (req, res) => {
  try {
    const relative = String(req.body?.path || '');
    if (!relative || typeof req.body?.content !== 'string') return res.status(400).json({ error: 'A file path and text content are required.' });
    const file = workspacePath(relative);
    const parent = path.dirname(file);
    if (!existsSync(parent) || !statSync(parent).isDirectory()) return res.status(400).json({ error: 'Parent folder does not exist.' });
    if (existsSync(file) && req.body.createOnly) return res.status(409).json({ error: 'A file with that name already exists.' });
    if (existsSync(file) && !lstatSync(file).isFile()) return res.status(400).json({ error: 'Target is not a regular file.' });
    if (Buffer.byteLength(req.body.content, 'utf8') > 1048576) return res.status(413).json({ error: 'Browser editor limit is 1 MiB.' });
    const temp = path.join(parent, '.deltacodex-' + crypto.randomBytes(8).toString('hex') + '.tmp');
    writeFileSync(temp, req.body.content, { mode: existsSync(file) ? (statSync(file).mode & 0o777) : 0o640, flag: 'wx' });
    renameSync(temp, file);
    res.json({ saved: true, path: relative });
  } catch (error) { res.status(400).json({ error: error.message }); }
});
app.post('/api/upload', upload.array('files', MAX_UPLOAD_FILES), (req, res) => {
  const files = (req.files || []).map(file => {
    chmodSync(file.path, 0o640);
    return {
    id: path.basename(file.filename),
    name: path.basename(file.originalname.replace(/[\\/\0]/g, '_')).replace(/[\u0000-\u001f\u007f]/g, '_'),
    mime: file.mimetype,
    size: file.size,
    path: path.resolve(file.path)
  };
  });
  res.json({ files });
});
app.delete('/api/upload/:id', (req, res) => {
  const id = req.params.id;
  if (!/^[a-f0-9-]{1,128}$/i.test(id)) return res.status(400).json({ error: 'Invalid attachment ID.' });
  const filePath = path.resolve(UPLOAD_DIR, id);
  if (!filePath.startsWith(`${UPLOAD_DIR}${path.sep}`)) return res.status(400).json({ error: 'Invalid attachment path.' });
  if (!existsSync(filePath)) return res.status(204).end();
  const info = statSync(filePath);
  if (!info.isFile()) return res.status(400).json({ error: 'Invalid attachment.' });
  unlinkSync(filePath);
  res.status(204).end();
});

// Private GitHub credential broker. It is reachable only inside this container's
// loopback namespace and is not routed through the public HTTP/WebSocket server.
const credentialBroker = express();
credentialBroker.use(express.text({ type: '*/*', limit: '4kb' }));
credentialBroker.post('/credential', (req, res) => {
  const input = String(req.body || '');
  const host = input.match(/^host=(.+)$/m)?.[1]?.trim().toLowerCase();
  const protocol = input.match(/^protocol=(.+)$/m)?.[1]?.trim().toLowerCase();
  if (host !== 'github.com' || protocol !== 'https' || !githubAccessToken) return res.status(204).end();
  res.type('text/plain').send(`username=x-access-token\npassword=${githubAccessToken}\n\n`);
});
const credentialServer = credentialBroker.listen(GIT_HELPER_PORT, '127.0.0.1', () => {
  console.log(`Git credential broker listening on 127.0.0.1:${GIT_HELPER_PORT}`);
});
app.post('/api/github/device', async (_req, res) => {
  if (!GITHUB_CLIENT_ID) return res.status(503).json({ error: 'GitHub OAuth client ID is not configured. Set GITHUB_CLIENT_ID in the server environment.' });
  try {
    const response = await fetch('https://github.com/login/device/code', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'DeltaCodex' },
      body: new URLSearchParams({ client_id: GITHUB_CLIENT_ID, scope: 'repo' })
    });
    const data = await response.json();
    if (!response.ok || !data.device_code) throw new Error(data.error_description || 'GitHub device authorization could not start.');
    const id = crypto.randomUUID();
    githubDeviceSessions.set(id, { deviceCode: data.device_code, interval: Math.max(5, Number(data.interval) || 5), expiresAt: Date.now() + Number(data.expires_in || 900) * 1000, lastPoll: 0 });
    res.json({ id, userCode: data.user_code, verificationUri: data.verification_uri, interval: Math.max(5, Number(data.interval) || 5), expiresIn: Number(data.expires_in) || 900 });
  } catch (error) { res.status(502).json({ error: error.message }); }
});
app.post('/api/github/poll', async (req, res) => {
  const id = String(req.body?.id || '');
  const session = githubDeviceSessions.get(id);
  if (!session) return res.status(404).json({ error: 'GitHub sign-in session expired. Start again.' });
  if (Date.now() > session.expiresAt) { githubDeviceSessions.delete(id); return res.status(410).json({ error: 'GitHub device code expired. Start again.' }); }
  if (Date.now() - session.lastPoll < session.interval * 1000 - 250) return res.json({ status: 'pending' });
  session.lastPoll = Date.now();
  try {
    const response = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'DeltaCodex' },
      body: new URLSearchParams({ client_id: GITHUB_CLIENT_ID, device_code: session.deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' })
    });
    const data = await response.json();
    if (data.error === 'authorization_pending') return res.json({ status: 'pending' });
    if (data.error === 'slow_down') { session.interval += 5; return res.json({ status: 'pending', interval: session.interval }); }
    if (data.error) { githubDeviceSessions.delete(id); return res.json({ status: 'failed', error: data.error_description || data.error }); }
    if (!response.ok || !data.access_token) throw new Error('GitHub token exchange failed.');
    const nextToken = data.access_token;
    const userResponse = await fetch('https://api.github.com/user', { headers: { Authorization: `Bearer ${nextToken}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'DeltaCodex' } });
    if (!userResponse.ok) throw new Error('GitHub account verification failed.');
    const user = await userResponse.json();
    githubAccessToken = nextToken;
    githubAccount = { login: user.login, avatarUrl: user.avatar_url };
    githubDeviceSessions.delete(id);
    return res.json({ status: 'connected', account: githubAccount });
  } catch (error) { res.status(502).json({ error: error.message }); }
});
app.get('/api/github/status', (_req, res) => res.json({ connected: Boolean(githubAccessToken), account: githubAccount }));
app.post('/api/github/disconnect', (_req, res) => { githubAccessToken = null; githubAccount = null; githubDeviceSessions.clear(); res.json({ connected: false }); });

const allowedMethods = new Set([
  'model/list', 'collaborationMode/list', 'thread/list', 'thread/turns/list', 'thread/items/list',
  'thread/start', 'thread/resume', 'thread/goal/set', 'thread/goal/get', 'thread/goal/clear', 'turn/start', 'turn/interrupt'
]);
const server = app.listen(PORT, HOST, () => console.log(`${APP_NAME} ${VERSION} listening on http://${HOST}:${PORT}`));
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
server.on('upgrade', (req, socket, head) => {
  let url;
  try { url = new URL(req.url, `http://${req.headers.host || 'localhost'}`); }
  catch { socket.destroy(); return; }
  if (url.pathname !== '/ws') { socket.destroy(); return; }
  const origin = req.headers.origin;
  if (PUBLIC_ORIGIN) {
    if (origin !== PUBLIC_ORIGIN) { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return; }
  } else if (origin) {
    try {
      const originUrl = new URL(origin);
      if (originUrl.host !== req.headers.host) { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return; }
    } catch { socket.destroy(); return; }
  }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});
wss.on('connection', ws => {
  let authenticated = false;
  const authTimer = setTimeout(() => ws.close(4401, 'Authentication required'), 5000);
  ws.on('message', async raw => {
    let message;
    try { message = JSON.parse(raw.toString()); } catch { ws.close(1003, 'Invalid JSON'); return; }
    if (!authenticated) {
      if (message.type !== 'auth' || !safeEqual(message.token, TOKEN)) { ws.close(4401, 'Unauthorized'); return; }
      authenticated = true;
      clearTimeout(authTimer);
      authenticatedClients.add(ws);
      sendToSocket(ws, { type: 'authenticated' });
      sendToSocket(ws, { type: 'status', ready: codexReady });
      if (codexError) sendToSocket(ws, { type: 'error', error: codexError });
      for (const [id, request] of pendingServerRequests) sendToSocket(ws, { type: 'server-request', id, method: request.method, params: request.params });
      return;
    }
    if (message.respondToServerRequest !== undefined) {
      if (!pendingServerRequests.has(message.respondToServerRequest)) return;
      pendingServerRequests.delete(message.respondToServerRequest);
      try { sendApp({ jsonrpc: '2.0', id: message.respondToServerRequest, result: message.result || {} }); }
      catch (error) { sendToSocket(ws, { type: 'error', error: error.message }); }
      return;
    }
    if (typeof message.method !== 'string' || !allowedMethods.has(message.method)) {
      sendToSocket(ws, { type: 'rpc-error', requestId: message.requestId, error: 'Method not allowed' });
      return;
    }
    try {
      const result = await rpc(message.method, message.params || {}, 10 * 60 * 1000);
      sendToSocket(ws, { type: 'rpc-result', requestId: message.requestId, result });
    } catch (error) { sendToSocket(ws, { type: 'rpc-error', requestId: message.requestId, error: error.message }); }
  });
  ws.on('close', () => { clearTimeout(authTimer); authenticatedClients.delete(ws); });
  ws.on('error', () => {});
});
app.use((error, _req, res, _next) => {
  if (res.headersSent) return;
  const status = error instanceof multer.MulterError ? 400 : 400;
  res.status(status).json({ error: error.message || 'Request failed' });
});

void restoreCredentialRecord();

function shutdown() {
  if (stopping) return;
  stopping = true;
  clearTimeout(restartTimer);
  clearTimeout(refreshTimer);
  refreshTimer = null;
  codexReady = false;
  const previousSiwcSession = siwcSession;
  siwcSession = null;
  githubAccessToken = null;
  githubAccount = null;
  githubDeviceSessions.clear();
  siwcPairSessions.clear();
  rejectPending('Server shutting down');
  for (const ws of wss.clients) ws.close(1001, 'Server shutting down');
  if (child) child.kill('SIGTERM');
  credentialServer.close();
  adminServer.close(() => { try { unlinkSync(ADMIN_SOCKET_PATH); } catch {} });
  const finishShutdown = () => server.close(() => process.exit(0));
  finishShutdown();
  setTimeout(() => process.exit(0), 8000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
