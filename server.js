import express from 'express';
import multer from 'multer';
import { WebSocketServer, WebSocket } from 'ws';
import { spawn } from 'node:child_process';
import { mkdirSync, existsSync, statSync, lstatSync, readdirSync, realpathSync, unlinkSync, readFileSync, writeFileSync, chmodSync, renameSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import readline from 'node:readline';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { createPairingCode, safeEqualString, sha256Hex } from './lib/security.js';
import { resolveWorkspacePath } from './lib/workspace.js';
import { createAgentRegistry, AGENT_ROLES } from './lib/agents.js';

const VERSION = '0.4.0';
// Bounded JWT clock skew tolerance for OpenAI-issued tokens; access-token expiry is checked strictly below.
const JWT_CLOCK_TOLERANCE_SECONDS = 60;
const APP_NAME = 'DeltaCodex';
const PORT = Number(process.env.PORT || 3080);
if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65534) throw new Error('PORT must be an integer from 1024 through 65534 (the Git helper broker uses PORT + 1).');
const HOST = process.env.HOST || '127.0.0.1';
// The owner access key is created once in the private app-data volume.
// It is never exposed in .env, the browser cookie, logs, or Codex worker state.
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
chmodSync(APP_DATA, 0o700);

const APP_ACCESS_KEY_PATH = path.join(APP_DATA, 'owner-access-key');
function loadOrCreateAccessKey() {
  if (existsSync(APP_ACCESS_KEY_PATH)) {
    const stat = lstatSync(APP_ACCESS_KEY_PATH);
    if (stat.isSymbolicLink() || !stat.isFile() || (stat.mode & 0o777) !== 0o600) {
      throw new Error('The saved owner access key must be a regular file with mode 0600 inside protected app-data.');
    }
    const value = readFileSync(APP_ACCESS_KEY_PATH, 'utf8').trim();
    if (!/^[A-Za-z0-9_-]{40,}$/.test(value)) throw new Error('The saved owner access key has an invalid format.');
    return value;
  }
  const value = crypto.randomBytes(32).toString('base64url');
  const temp = `${APP_ACCESS_KEY_PATH}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  writeFileSync(temp, `${value}\n`, { mode: 0o600, flag: 'wx' });
  chmodSync(temp, 0o600);
  renameSync(temp, APP_ACCESS_KEY_PATH);
  chmodSync(APP_ACCESS_KEY_PATH, 0o600);
  return value;
}
let TOKEN = loadOrCreateAccessKey();
function rotateOwnerAccessKey() {
  const nextToken = crypto.randomBytes(32).toString('base64url');
  const temp = `${APP_ACCESS_KEY_PATH}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  writeFileSync(temp, `${nextToken}\n`, { mode: 0o600, flag: 'wx' });
  chmodSync(temp, 0o600);
  renameSync(temp, APP_ACCESS_KEY_PATH);
  chmodSync(APP_ACCESS_KEY_PATH, 0o600);
  TOKEN = nextToken;
  for (const ws of authenticatedClients) ws.close(4401, 'Owner key rotated');
  authenticatedClients.clear();
  return TOKEN;
}

function ownerCookieFromHeader(header = '') {
  for (const part of String(header).split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name !== 'deltacodex_session') continue;
    try { return decodeURIComponent(rest.join('=')); } catch { return ''; }
  }
  return '';
}
function cookieMatches(header) {
  return safeEqualString(ownerCookieFromHeader(header), TOKEN);
}
function ownerCookieHeader(maxAge) {
  const parts = ['deltacodex_session=' + encodeURIComponent(TOKEN), 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAge}`];
  if (PUBLIC_ORIGIN.startsWith('https://')) parts.push('Secure');
  return parts.join('; ');
}
function requireSameOrigin(req, res) {
  if (PUBLIC_ORIGIN && req.headers.origin !== PUBLIC_ORIGIN) {
    res.status(403).json({ error: 'This action must originate from the DeltaCodex origin.' });
    return false;
  }
  return true;
}

const DEX_ROOT = path.resolve(process.env.DEX_ROOT || '/srv/dex');
const agentRegistry = createAgentRegistry({ appData: APP_DATA, agentRoot: DEX_ROOT });

// Codex's own auth store is disabled. DeltaCodex supplies a short-lived SIWC
// access token to the App Server child process via ACCESS_TOKEN.
const legacyAuthPath = path.join(CODEX_HOME, 'auth.json');
if (existsSync(legacyAuthPath)) {
  throw new Error(`Legacy Codex credentials found at ${legacyAuthPath}. Stop the old service and remove this file before starting 0.3.0. DeltaCodex will not import or reuse persistent Codex credentials.`);
}
const codexConfigPath = path.join(CODEX_HOME, 'config.toml');
// Resolve the exact live Codex release directory. Codex launches its own
// executable from inside Bubblewrap; restricted profiles must expose that
// runtime path read-only or bwrap cannot exec it (upstream Codex issue #29049).
function resolveCodexExecutable(command) {
  const candidates = command.includes(path.sep)
    ? [path.resolve(command)]
    : (process.env.PATH || '').split(path.delimiter).filter(Boolean).map(dir => path.join(dir, command));
  for (const candidate of candidates) {
    try {
      const resolved = realpathSync(candidate);
      if (statSync(resolved).isFile()) return resolved;
    } catch {}
  }
  throw new Error(`Cannot resolve CODEX_BIN to an executable: ${command}. Set CODEX_BIN to the installed Codex executable path.`);
}
const CODEX_REAL_BIN = resolveCodexExecutable(CODEX_BIN);
const CODEX_RUNTIME_ROOT = path.dirname(path.dirname(CODEX_REAL_BIN));
const tomlKey = value => JSON.stringify(value);
// Use an app-owned configuration. The only read exception to :root deny is
// the exact installed Codex release directory, required for its sandbox
// re-exec and bundled helpers. It is never writable by workers.
writeFileSync(codexConfigPath, [
  'cli_auth_credentials_store = "ephemeral"',
  'default_permissions = "dex-worker"',
  '',
  '[features]',
  'goals = true',
  '',
  '[permissions.dex-worker]',
  'description = "DeltaCodex worker isolation: active workspace writable; Codex runtime read-only."',
  'extends = ":workspace"',
  '',
  '[permissions.dex-worker.filesystem]',
  '":root" = "deny"',
  '":minimal" = "read"',
  `${tomlKey(CODEX_RUNTIME_ROOT)} = "read"`,
  '":tmpdir" = "deny"',
  '":slash_tmp" = "deny"',
  '',
  '[permissions.dex-worker.filesystem.":workspace_roots"]',
  '"." = "write"',
  '',
  '[permissions.dex-worker.network]',
  'enabled = true',
  ''
].join("\n"), { mode: 0o640 });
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
    const command = request.slice(0, newline).trim();
    if (command === 'rotate-access-key') rotateOwnerAccessKey();
    else if (command !== 'show-access-key') { socket.end('ERR unknown command\n'); return; }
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
const SIWC_STORE_PATH = path.join(APP_DATA, 'siwc-credentials.json');
let siwcSession = null;
let refreshTimer = null;
let refreshDue = false;
let refreshPromise = null;
let refreshPromiseSession = null;
let codexBusy = false;
const activeCodexTurns = new Set();
const completedCodexTurns = new Set();
const GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_ID || '';
let oidcPromise = null;
let jwks = null;

function persistSiwcSession(session) {
  const record = {
    schemaVersion: 1,
    clientId: session.clientId,
    accessToken: session.accessToken,
    refreshToken: session.refreshToken,
    idToken: session.idToken,
    accountId: session.accountId,
    email: session.email || null,
    expiresAt: session.expiresAt,
    scope: Array.isArray(session.scope) ? session.scope : [],
    savedAt: new Date().toISOString()
  };
  const temp = `${SIWC_STORE_PATH}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  writeFileSync(temp, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: 'wx' });
  chmodSync(temp, 0o600);
  renameSync(temp, SIWC_STORE_PATH);
  chmodSync(SIWC_STORE_PATH, 0o600);
}

function loadSiwcSession() {
  if (!existsSync(SIWC_STORE_PATH)) return null;
  const stat = lstatSync(SIWC_STORE_PATH);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('The saved ChatGPT credential path is not a regular file.');
  if ((stat.mode & 0o777) !== 0o600) throw new Error('Saved ChatGPT credentials must have file permissions 0600. Correct the app-data volume permissions before reconnecting.');
  const record = JSON.parse(readFileSync(SIWC_STORE_PATH, 'utf8'));
  if (
    record?.schemaVersion !== 1 ||
    !/^oaiapp_[A-Za-z0-9_-]{8,}$/.test(String(record.clientId || '')) ||
    typeof record.accessToken !== 'string' || record.accessToken.length < 100 ||
    typeof record.refreshToken !== 'string' || record.refreshToken.length < 20 ||
    typeof record.idToken !== 'string' || record.idToken.length < 100 ||
    typeof record.accountId !== 'string' || !record.accountId ||
    !Number.isFinite(record.expiresAt) ||
    !Array.isArray(record.scope)
  ) throw new Error('The saved ChatGPT credential file is invalid. Preserve it for inspection and reconnect only after checking the file.');
  if (record.clientId !== metadata.clientId) throw new Error('The saved ChatGPT credentials do not match this server registration.');
  return {
    clientId: record.clientId,
    accessToken: record.accessToken,
    refreshToken: record.refreshToken,
    idToken: record.idToken,
    accountId: record.accountId,
    email: typeof record.email === 'string' ? record.email : null,
    expiresAt: record.expiresAt,
    scope: record.scope.filter(value => typeof value === 'string')
  };
}

function clearSiwcCredentials() {
  if (!existsSync(SIWC_STORE_PATH)) return;
  const stat = lstatSync(SIWC_STORE_PATH);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Refusing to remove an unsafe ChatGPT credential path.');
  unlinkSync(SIWC_STORE_PATH);
}

const safeEqual = safeEqualString;
const digest = sha256Hex;
function authenticate(req, res, next) {
  const header = req.headers.authorization || '';
  const supplied = header.startsWith('Bearer ') ? header.slice(7) : req.headers['x-app-token'];
  const bearerValid = safeEqual(supplied, TOKEN);
  const cookieValid = cookieMatches(req.headers.cookie);
  if (!bearerValid && !cookieValid) return res.status(401).json({ error: 'Unauthorized' });
  if (!bearerValid && cookieValid && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !requireSameOrigin(req, res)) return;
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
  const id = await jwtVerify(idToken, jwks, { issuer: config.issuer, audience: clientId, nonce, clockTolerance: JWT_CLOCK_TOLERANCE_SECONDS });
  const access = await jwtVerify(accessToken, jwks, { issuer: config.issuer, audience: 'https://api.openai.com/v1', clockTolerance: JWT_CLOCK_TOLERANCE_SECONDS });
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
    accountId: id.payload.sub,
    email: typeof id.payload.email === 'string' ? id.payload.email : null,
    expiresAt: access.payload.exp * 1000,
    scope: [...granted]
  };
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
  const current = spawn(CODEX_REAL_BIN, providerArgs, spawnOptions);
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
      const params = message.params || {};
      const eventThreadId = params.threadId || params.turn?.threadId;
      const eventTurnId = params.turn?.id || params.turnId;
      const turnKey = eventThreadId && eventTurnId ? `${eventThreadId}:${eventTurnId}` : null;
      if (message.method === 'turn/started' && turnKey && !completedCodexTurns.has(turnKey)) activeCodexTurns.add(turnKey);
      if (['turn/completed', 'turn/failed', 'turn/interrupted'].includes(message.method)) {
        if (turnKey) {
          activeCodexTurns.delete(turnKey);
          completedCodexTurns.add(turnKey);
          if (completedCodexTurns.size > 512) completedCodexTurns.delete(completedCodexTurns.values().next().value);
        } else if (eventThreadId) {
          for (const key of activeCodexTurns) if (key.startsWith(eventThreadId + ':')) activeCodexTurns.delete(key);
        }
      }
      codexBusy = activeCodexTurns.size > 0;
      trackAgentEvent(message.method, params);
      if (refreshDue && !codexBusy && ['turn/completed', 'turn/failed', 'turn/interrupted'].includes(message.method)) refreshCurrentSession();
      emit({ type: 'event', method: message.method, params });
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
    activeCodexTurns.clear();
    interruptRunningAgents('app-server-exit');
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
      const permissionProfiles = await rpc('permissionProfile/list', { cwd: WORKSPACE }, 30000);
      const workerProfile = Array.isArray(permissionProfiles?.data)
        ? permissionProfiles.data.find(profile => profile.id === AGENT_PERMISSION_PROFILE)
        : null;
      if (!workerProfile || workerProfile.allowed !== true) {
        throw new Error('The required dex-worker permission profile is missing or disallowed. Refusing to start workers without verified filesystem restrictions.');
      }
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
function interruptRunningAgents(reason = 'app-server-interrupted') {
  for (const agent of agentRegistry.list()) {
    if (['starting', 'running'].includes(agent.status)) {
      agentRegistry.setStatus(agent.id, 'interrupted', null, reason);
    }
  }
}

function stopCodex(reason = 'Codex disconnected') {
  clearTimeout(restartTimer);
  restartTimer = null;
  codexReady = false;
  codexBusy = false;
  activeCodexTurns.clear();
  interruptRunningAgents('provider-disconnected');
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
    let config;
    let response;
    try {
      config = await getOidc();
      if (siwcSession !== session) return;
      response = await fetch(config.token_endpoint, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', client_id: session.clientId, refresh_token: session.refreshToken, resource: 'https://api.openai.com/v1' }),
        signal: AbortSignal.timeout(20_000)
      });
    } catch (error) {
      error.retriable = true;
      throw error;
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error_description || data.error || 'OpenAI token refresh failed.');
      error.retriable = response.status === 408 || response.status === 429 || response.status >= 500;
      throw error;
    }
    if (!data.access_token || !data.refresh_token) {
      throw new Error(data.error_description || data.error || 'OpenAI returned an incomplete refresh response. Sign in again.');
    }
    const access = await jwtVerify(data.access_token, jwks, { issuer: config.issuer, audience: 'https://api.openai.com/v1', clockTolerance: JWT_CLOCK_TOLERANCE_SECONDS });
    if (siwcSession !== session) return;
    if (access.payload.client_id !== session.clientId || access.payload.sub !== session.accountId || !access.payload.exp) throw new Error('Refreshed token identity did not match the connected account.');
    const refreshedScopes = new Set(String(data.scope || access.payload.scope || '').split(/\s+/).filter(Boolean));
    for (const required of ['openid', 'offline_access', 'resource.invoke', 'chatgpt.tokens.use.direct']) {
      if (!refreshedScopes.has(required)) throw new Error(`The refreshed token no longer grants the required ${required} permission.`);
    }
    const refreshedSession = {
      ...session,
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      idToken: typeof data.id_token === 'string' ? data.id_token : session.idToken,
      expiresAt: access.payload.exp * 1000,
      scope: [...refreshedScopes]
    };
    persistSiwcSession(refreshedSession);
    Object.assign(session, refreshedSession);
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
function restoreSiwcSession() {
  try {
    const saved = loadSiwcSession();
    if (!saved) return false;
    siwcSession = saved;
    emit({ type: 'provider-status', provider: 'codex', connected: true });
    // Always rotate the saved refresh token before starting a new App Server
    // process. This validates the stored session and avoids booting with a
    // stale access token after a long server shutdown.
    refreshCurrentSession();
    return true;
  } catch (error) {
    codexError = `Could not restore protected ChatGPT credentials: ${error.message}`;
    console.error(codexError);
    return false;
  }
}

function handleRefreshFailure(error, expectedSession = siwcSession) {
  if (!expectedSession || siwcSession !== expectedSession) return;
  codexError = `ChatGPT session refresh failed: ${error.message}`;
  emit({ type: 'error', error: codexError });
  if (error.retriable === true) {
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      refreshCurrentSession();
    }, 30_000);
    refreshTimer.unref();
    return;
  }
  const old = siwcSession;
  siwcSession = null;
  clearTimeout(refreshTimer);
  refreshTimer = null;
  stopCodex('ChatGPT session expired. Sign in again.');
  try { clearSiwcCredentials(); } catch (storeError) {
    codexError = `${codexError} Credential cleanup also failed: ${storeError.message}`;
  }
  if (old) void revokeRefreshToken(old.refreshToken, old.clientId);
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

app.post('/api/auth/session', (req, res) => {
  if (!requireSameOrigin(req, res)) return;
  const supplied = String(req.body?.token || '');
  if (!safeEqual(supplied, TOKEN)) return res.status(401).json({ error: 'Invalid owner access key.' });
  res.setHeader('Set-Cookie', ownerCookieHeader(60 * 60 * 24 * 30));
  res.json({ authenticated: true });
});
app.get('/api/auth/session', (req, res) => {
  if (!cookieMatches(req.headers.cookie)) return res.status(401).json({ authenticated: false });
  res.json({ authenticated: true });
});
app.delete('/api/auth/session', (req, res) => {
  if (!requireSameOrigin(req, res)) return;
  res.setHeader('Set-Cookie', ownerCookieHeader(0));
  res.status(204).end();
});

app.get('/health', (_req, res) => res.status(200).json({ ok: true, codexReady, codexConnected: Boolean(siwcSession) }));
app.use(express.static(path.join(process.cwd(), 'public'), { index: 'index.html', etag: true, maxAge: 0 }));

// Pairing routes are public only to a high-entropy, short-lived, one-time secret.
app.post('/api/siwc/pair/info', async (req, res) => {
  const pairCode = String(req.headers['x-deltacodex-pair'] || '');
  const entry = siwcPairSessions.get(digest(pairCode));
  if (!entry || Date.now() > entry.expiresAt) return res.status(401).json({ error: 'Pairing code is invalid or expired.' });
  res.json({ hostId: metadata.hostId, clientId: metadata.clientId, appName: APP_NAME });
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
    persistSiwcSession(verified);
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

function trackAgentEvent(method, params) {
  const threadId = params.threadId || params.turn?.threadId || params.item?.threadId;
  const agent = agentRegistry.findByThread(threadId);
  if (!agent) return;
  const turnId = params.turn?.id || params.turnId || null;
  if (method === 'turn/started') {
    agentRegistry.setStatus(agent.id, 'running', turnId, 'running');
  } else if (method === 'turn/completed') {
    const status = params.turn?.status || 'failed';
    agentRegistry.setStatus(agent.id, status === 'completed' ? 'idle' : status === 'interrupted' ? 'paused' : 'error', null, status);
  } else if (method === 'turn/failed') {
    agentRegistry.setStatus(agent.id, 'error', null, 'failed');
  } else if (method === 'turn/interrupted') {
    agentRegistry.setStatus(agent.id, 'paused', null, 'interrupted');
  } else if (method !== 'item/agentMessage/delta' && method !== 'item/reasoning/summaryText/delta') {
    agentRegistry.touch(agent.id, method);
  }
}

const AGENT_PERMISSION_PROFILE = 'dex-worker';

function registerActiveTurn(threadId, turnId) {
  if (!threadId || !turnId) return;
  const key = `${threadId}:${turnId}`;
  if (!completedCodexTurns.has(key)) activeCodexTurns.add(key);
  codexBusy = activeCodexTurns.size > 0;
}

async function sendAgentMessage(agent, message, options = {}) {
  if (!siwcSession || !codexReady) throw new Error('Connect your ChatGPT account before dispatching work.');
  if (agent.backgroundConsent !== true) throw new Error('This worker has no recorded authorization for background work. Recreate it after reviewing the consent notice.');
  const workspace = agentRegistry.workspacePath(agent.id);
  const text = String(message ?? '').trim();
  if (!text || text.length > 12000) throw new Error('A task brief between 1 and 12,000 characters is required.');

  if (agent.status === 'running' && agent.activeTurnId && agent.threadId) {
    const steered = await rpc('turn/steer', {
      threadId: agent.threadId,
      expectedTurnId: agent.activeTurnId,
      input: [{ type: 'text', text: `Operator steering note for ${agent.name}:\n${text}` }]
    }, 60000);
    agentRegistry.setTask(agent.id, `${agent.lastTask}\n\nOperator note: ${text}`.slice(-12000), agent.activeTurnId, 'running');
    return { ok: true, mode: 'steered', threadId: agent.threadId, turn: steered.turn || null };
  }
  if (agent.status === 'starting' || (agent.status === 'running' && !agent.activeTurnId)) {
    throw new Error('This worker is already starting a turn. Wait for its live turn ID before sending another instruction.');
  }

  agentRegistry.setTask(agent.id, text, null, 'starting');
  let threadId = agent.threadId;
  const isNewThread = !threadId;
  try {
    if (isNewThread) {
      const started = await rpc('thread/start', {
        cwd: workspace,
        runtimeWorkspaceRoots: [workspace],
        permissions: AGENT_PERMISSION_PROFILE,
        serviceName: 'deltacodex',
        ...(options.model ? { model: options.model } : {})
      });
      threadId = started.thread?.id;
      if (!threadId) throw new Error('Codex did not return a thread ID.');
      agentRegistry.setThread(agent.id, threadId);
    } else {
      await rpc('thread/resume', { threadId, cwd: workspace, runtimeWorkspaceRoots: [workspace], permissions: AGENT_PERMISSION_PROFILE, excludeTurns: true });
    }

    const role = AGENT_ROLES[agent.role];
    const prompt = isNewThread
      ? `You are ${agent.name}, a dedicated DeltaCodex worker.\nSpecialty: ${role.label}.\n\nRole instructions:\n${role.instruction}\n\nHard operating boundaries:\n- Your only readable and writable project workspace is ${workspace}.\n- Do not access sibling worker directories, the shared direct-chat workspace, or unrelated host locations.\n- Keep work scoped to the assigned brief.\n- Use the normal approval flow for actions that require it.\n- The owner expressly authorized this assigned task to continue in the background while they are away. This authorization applies only to the work described below, for this owner, through this connected DeltaCodex application.\n- Do not schedule new work, expand the task, or delegate outside this application without a new owner instruction.\n\nOWNER TASK:\n${text}`
      : `Continue your previous assignment. Inspect your current workspace and thread state first. Do not repeat completed side effects. Resume from the last verified point, work toward the original completion condition, and report concrete evidence.\n\nOWNER UPDATE:\n${text}`;

    const result = await rpc('turn/start', {
      threadId,
      input: [{ type: 'text', text: prompt }],
      cwd: workspace,
      approvalPolicy: 'on-request',
      permissions: AGENT_PERMISSION_PROFILE,
      ...(options.model ? { model: options.model } : {}),
      ...(options.effort ? { effort: options.effort } : {})
    }, 60000);
    const turnId = result.turn?.id || null;
    registerActiveTurn(threadId, turnId);
    agentRegistry.setTask(agent.id, text, turnId, 'running');
    return { ok: true, mode: isNewThread ? 'started' : 'resumed', threadId, turnId };
  } catch (error) {
    agentRegistry.setStatus(agent.id, 'error', null, 'dispatch-failed');
    throw error;
  }
}

app.get('/api/agents', (_req, res) => {
  const agents = agentRegistry.list();
  res.json({
    agents,
    stats: {
      total: agents.length,
      running: agents.filter(agent => ['starting', 'running'].includes(agent.status)).length,
      paused: agents.filter(agent => ['paused', 'interrupted'].includes(agent.status)).length
    }
  });
});

app.post('/api/agents', (req, res) => {
  try {
    const agent = agentRegistry.create(req.body || {});
    res.status(201).json({ agent });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/agents/broadcast', async (req, res) => {
  const message = String(req.body?.message || '').trim();
  const agentIds = Array.isArray(req.body?.agentIds) ? [...new Set(req.body.agentIds.map(String))] : [];
  if (!message || message.length > 12000) return res.status(400).json({ error: 'A task brief between 1 and 12,000 characters is required.' });
  if (!agentIds.length || agentIds.length > 12) return res.status(400).json({ error: 'Select between 1 and 12 workers.' });
  const model = typeof req.body?.model === 'string' ? req.body.model.slice(0, 80) : '';
  const effort = typeof req.body?.effort === 'string' ? req.body.effort.slice(0, 24) : '';
  const results = await Promise.all(agentIds.map(async id => {
    const agent = agentRegistry.get(id);
    if (!agent) return { agentId: id, ok: false, error: 'Worker not found.' };
    try {
      const result = await sendAgentMessage(agent, message, { model, effort });
      return { agentId: id, name: agent.name, ok: true, ...result };
    } catch (error) {
      return { agentId: id, name: agent.name, ok: false, error: error.message };
    }
  }));
  res.json({ results });
});

app.post('/api/agents/:id/message', async (req, res) => {
  const agent = agentRegistry.get(req.params.id);
  if (!agent) return res.status(404).json({ error: 'Worker not found.' });
  try {
    const result = await sendAgentMessage(agent, req.body?.message, {
      model: typeof req.body?.model === 'string' ? req.body.model.slice(0, 80) : '',
      effort: typeof req.body?.effort === 'string' ? req.body.effort.slice(0, 24) : ''
    });
    res.json({ agent: agentRegistry.get(agent.id), ...result });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/agents/:id/stop', async (req, res) => {
  const agent = agentRegistry.get(req.params.id);
  if (!agent) return res.status(404).json({ error: 'Worker not found.' });
  if (!agent.threadId || !agent.activeTurnId || !['running', 'starting'].includes(agent.status)) {
    return res.status(409).json({ error: 'This worker has no tracked live turn to stop.' });
  }
  try {
    await rpc('turn/interrupt', { threadId: agent.threadId, turnId: agent.activeTurnId });
    agentRegistry.setStatus(agent.id, 'paused', null, 'interrupted');
    res.json({ agent: agentRegistry.get(agent.id), stopped: true });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

app.post('/api/agents/:id/resume', async (req, res) => {
  const agent = agentRegistry.get(req.params.id);
  if (!agent) return res.status(404).json({ error: 'Worker not found.' });
  if (!agent.threadId) return res.status(409).json({ error: 'This worker has no previous thread. Dispatch its first assignment instead.' });
  try {
    const result = await sendAgentMessage(agent, 'Resume the previous assignment from its last verified state. Inspect the workspace first, do not repeat completed side effects, and continue until the original completion condition is met or a real blocker is found.');
    res.json({ agent: agentRegistry.get(agent.id), ...result });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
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
  let credentialsCleared = true;
  try { clearSiwcCredentials(); } catch { credentialsCleared = false; }
  emit({ type: 'provider-status', provider: 'codex', connected: false });
  res.json({ connected: false, revocationConfirmed: revoked, credentialsCleared });
});
function workspacePath(relative = '') {
  const value = String(relative ?? '').replace(/\\/g, '/');
  if (value === 'agents' || value.startsWith('agents/')) throw new Error('Dex worker workspaces are private to their assigned worker threads.');
  return resolveWorkspacePath(WORKSPACE, value);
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
  'thread/start', 'thread/resume', 'thread/goal/set', 'thread/goal/get', 'thread/goal/clear', 'turn/start', 'turn/steer', 'turn/interrupt'
]);
const server = app.listen(PORT, HOST, () => console.log(`${APP_NAME} ${VERSION} listening on http://${HOST}:${PORT}`));
restoreSiwcSession();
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
wss.on('connection', (ws, req) => {
  let authenticated = cookieMatches(req.headers.cookie);
  let authTimer = null;
  const completeAuthentication = () => {
    if (authenticated) return;
    authenticated = true;
    clearTimeout(authTimer);
    authenticatedClients.add(ws);
    sendToSocket(ws, { type: 'authenticated' });
    sendToSocket(ws, { type: 'status', ready: codexReady });
    if (codexError) sendToSocket(ws, { type: 'error', error: codexError });
    for (const [id, request] of pendingServerRequests) sendToSocket(ws, { type: 'server-request', id, method: request.method, params: request.params });
  };
  if (authenticated) {
    authenticatedClients.add(ws);
    sendToSocket(ws, { type: 'authenticated' });
    sendToSocket(ws, { type: 'status', ready: codexReady });
    if (codexError) sendToSocket(ws, { type: 'error', error: codexError });
    for (const [id, request] of pendingServerRequests) sendToSocket(ws, { type: 'server-request', id, method: request.method, params: request.params });
  } else {
    authTimer = setTimeout(() => ws.close(4401, 'Authentication required'), 5000);
  }
  ws.on('message', async raw => {
    let message;
    try { message = JSON.parse(raw.toString()); } catch { ws.close(1003, 'Invalid JSON'); return; }
    if (!authenticated) {
      if (message.type !== 'auth' || !safeEqual(message.token, TOKEN)) { ws.close(4401, 'Unauthorized'); return; }
      completeAuthentication();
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
      const params = message.params || {};
      const result = await rpc(message.method, params, 10 * 60 * 1000);
      if (message.method === 'turn/start') registerActiveTurn(params.threadId, result.turn?.id);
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

function shutdown() {
  if (stopping) return;
  stopping = true;
  clearTimeout(restartTimer);
  clearTimeout(refreshTimer);
  refreshTimer = null;
  codexReady = false;
  siwcSession = null;
  githubAccessToken = null;
  githubAccount = null;
  githubDeviceSessions.clear();
  siwcPairSessions.clear();
  interruptRunningAgents('server-shutdown');
  activeCodexTurns.clear();
  completedCodexTurns.clear();
  codexBusy = false;
  rejectPending('Server shutting down');
  for (const ws of wss.clients) ws.close(1001, 'Server shutting down');
  if (child) child.kill('SIGTERM');
  credentialServer.close();
  adminServer.close(() => { try { unlinkSync(ADMIN_SOCKET_PATH); } catch {} });
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 8000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
