import express from 'express';
import multer from 'multer';
import { WebSocketServer, WebSocket } from 'ws';
import { spawn } from 'node:child_process';
import { mkdirSync, existsSync, statSync, unlinkSync, readFileSync, writeFileSync, chmodSync, renameSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { createPairingCode, safeEqualString, sha256Hex } from './lib/security.js';

const VERSION = '0.3.0';
const APP_NAME = 'DeltaCodex';
const PORT = Number(process.env.PORT || 3080);
if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65534) throw new Error('PORT must be an integer from 1024 through 65534 (the Git helper broker uses PORT + 1).');
const HOST = process.env.HOST || '127.0.0.1';
const TOKEN = process.env.APP_TOKEN || '';
if (TOKEN.length < 32 || TOKEN === 'replace-with-a-long-random-secret') {
  throw new Error('APP_TOKEN must be set to a random secret of at least 32 characters. Generate it with: openssl rand -hex 32');
}
const CODEX_BIN = process.env.CODEX_BIN || 'codex';
const CODEX_HOME = path.resolve(process.env.CODEX_HOME || '/data/codex');
const WORKSPACE = path.resolve(process.env.CODEX_WORKSPACE || '/workspace');
const UPLOAD_DIR = path.join(WORKSPACE, '.deltacodex-uploads');
const CODEX_GIT_HOME = path.join(CODEX_HOME, 'git-home');
const GIT_CONFIG_PATH = path.join(CODEX_GIT_HOME, '.gitconfig');
const GIT_HELPER_PORT = PORT + 1;
const META_PATH = path.join(CODEX_HOME, 'deltacodex-siwc.json');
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

for (const dir of [CODEX_HOME, CODEX_GIT_HOME, WORKSPACE, UPLOAD_DIR]) mkdirSync(dir, { recursive: true, mode: 0o700 });
chmodSync(CODEX_HOME, 0o700);

// Codex's own auth store is disabled. DeltaCodex supplies a short-lived SIWC
// access token to the App Server child process via ACCESS_TOKEN.
const legacyAuthPath = path.join(CODEX_HOME, 'auth.json');
if (existsSync(legacyAuthPath)) {
  throw new Error(`Legacy Codex credentials found at ${legacyAuthPath}. Stop the old service and remove this file before starting 0.3.0. DeltaCodex will not import or reuse persistent Codex credentials.`);
}
const codexConfigPath = path.join(CODEX_HOME, 'config.toml');
// Use an app-owned, minimal configuration. Do not inherit arbitrary MCP server
// definitions that could explicitly forward the App Server's ACCESS_TOKEN.
writeFileSync(codexConfigPath, 'cli_auth_credentials_store = "ephemeral"\n', { mode: 0o600 });
chmodSync(codexConfigPath, 0o600);
// GitHub credentials are made available only through a loopback credential
// broker. The raw GitHub token is never placed in the Codex process environment.
writeFileSync(GIT_CONFIG_PATH, `[credential]\n\thelper = !node /app/scripts/git-credential-helper.mjs http://127.0.0.1:${GIT_HELPER_PORT}/credential\n`, { mode: 0o600 });
chmodSync(GIT_CONFIG_PATH, 0o600);

function readMetadata() {
  if (!existsSync(META_PATH)) {
    const metadata = { hostId: `urn:uuid:${crypto.randomUUID()}`, clientId: null };
    writeFileSync(META_PATH, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    return metadata;
  }
  const parsed = JSON.parse(readFileSync(META_PATH, 'utf8'));
  if (typeof parsed.hostId !== 'string' || !/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(parsed.hostId)) throw new Error('Invalid DeltaCodex host ID metadata.');
  if (parsed.clientId !== null && (typeof parsed.clientId !== 'string' || !/^oaiapp_[A-Za-z0-9_-]{8,}$/.test(parsed.clientId))) throw new Error('Invalid DeltaCodex client ID metadata.');
  return parsed;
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
let siwcSession = null; // Access and refresh tokens are intentionally RAM-only.
let refreshTimer = null;
let refreshDue = false;
let refreshPromise = null;
let refreshPromiseSession = null;
let codexBusy = false;
const GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_ID || '';
let oidcPromise = null;
let jwks = null;
