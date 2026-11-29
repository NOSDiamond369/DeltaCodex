#!/usr/bin/env node
import http from 'node:http';
import { createInterface } from 'node:readline/promises';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { createPkcePair } from '../lib/security.js';

const APP_NAME = 'DeltaCodex';
const ISSUER = 'https://auth.openai.com';
const RESOURCE = 'https://api.openai.com/v1';
const TOKEN_ENDPOINT = `${ISSUER}/api/accounts/oauth/token`;
const REQUIRED_SCOPES = ['openid', 'offline_access', 'resource.invoke', 'chatgpt.tokens.use.direct'];
let callbackServer = null;

function argsFrom(argv) {
  const result = {};
  for (let i = 2; i < argv.length; i++) {
    const key = argv[i];
    if (key !== '--server' || !argv[i + 1]) throw new Error('Usage: node scripts/siwc-login.mjs --server https://your-host');
    result[key.slice(2)] = argv[++i];
  }
  if (!result.server) throw new Error('Usage: node scripts/siwc-login.mjs --server https://your-host');
  const serverUrl = new URL(result.server);
  if (!['https:', 'http:'].includes(serverUrl.protocol) || (serverUrl.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(serverUrl.hostname)) || serverUrl.pathname !== '/' || serverUrl.search || serverUrl.hash || serverUrl.username || serverUrl.password) {
    throw new Error('--server must be an HTTPS origin (HTTP is allowed only for localhost).');
  }
  result.server = serverUrl.origin;
  return result;
}

async function jsonFetch(url, options, label) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(20_000) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || data.error_description || `${label} failed (${response.status}).`);
  return data;
}

function openBrowser(url) {
  let command;
  let commandArgs;
  if (process.platform === 'darwin') { command = 'open'; commandArgs = [url]; }
  else if (process.platform === 'win32') { command = 'cmd'; commandArgs = ['/c', 'start', '', url]; }
  else { command = 'xdg-open'; commandArgs = [url]; }
  try {
    const child = spawn(command, commandArgs, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch {}
}

async function main() {
  const options = argsFrom(process.argv);
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const pairCode = (await prompt.question('Paste the one-time pairing code from DeltaCodex: ')).trim();
  prompt.close();
  if (!/^[A-Za-z0-9_-]{32,}$/.test(pairCode)) throw new Error('The one-time pairing code format is invalid.');
  const pairHeader = { 'x-deltacodex-pair': pairCode };
  const pairing = await jsonFetch(`${options.server}/api/siwc/pair/info`, { method: 'POST', headers: pairHeader }, 'Pairing handshake');
  if (!pairing.hostId || pairing.appName !== APP_NAME) throw new Error('The remote instance returned invalid pairing metadata.');

  const server = http.createServer();
  callbackServer = server;
  server.maxHeadersCount = 20;
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const redirectUri = `http://127.0.0.1:${address.port}/auth/callback`;
  const state = crypto.randomBytes(32).toString('base64url');
  const nonce = crypto.randomBytes(32).toString('base64url');
  const pkce = createPkcePair();
  const firstRegistration = !pairing.clientId;
  const authUrl = new URL(`${ISSUER}/api/accounts/authorize`);
  authUrl.searchParams.set('client_id', firstRegistration ? 'dynamic_agent_client' : pairing.clientId);
  if (firstRegistration) authUrl.searchParams.set('agent_name_hint', APP_NAME);
  authUrl.searchParams.set('ext_agent_host_id', pairing.hostId);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('scope', 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct');
  authUrl.searchParams.set('resource', RESOURCE);
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('nonce', nonce);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('code_challenge', pkce.challenge);

  console.log('\nDeltaCodex: complete Sign in with ChatGPT in your browser.');
  console.log('The callback listener is bound 