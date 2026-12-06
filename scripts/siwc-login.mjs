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
// Allow bounded issuer/verifier clock skew; server-side access-token expiry remains strict.
const JWT_CLOCK_TOLERANCE_SECONDS = 60;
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
  else if (process.platform === 'win32') { command = 'rundll32.exe'; commandArgs = ['url.dll,FileProtocolHandler', url]; }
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
  console.log('The callback listener is bound to 127.0.0.1 only.');
  console.log('Opening the official OpenAI authorization page…\n');
  console.log(authUrl.toString());
  openBrowser(authUrl.toString());

  const callback = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Sign-in timed out after 10 minutes.')), 10 * 60_000);
    server.on('request', (req, res) => {
      const url = new URL(req.url, redirectUri);
      if (req.method !== 'GET' || url.pathname !== '/auth/callback') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      clearTimeout(timeout);
      const returnedState = url.searchParams.get('state');
      const oauthError = url.searchParams.get('error');
      if (!returnedState || returnedState !== state) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('DeltaCodex sign-in failed: state validation failed. You may close this tab.');
        reject(new Error('OAuth state validation failed.'));
        return;
      }
      if (oauthError) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('DeltaCodex sign-in was not completed. You may close this tab.');
        reject(new Error(oauthError === 'access_denied' ? 'ChatGPT plan usage permission was not granted.' : `OpenAI sign-in returned ${oauthError}.`));
        return;
      }
      const code = url.searchParams.get('code');
      const callbackClientId = url.searchParams.get('client_id');
      const clientId = firstRegistration ? callbackClientId : pairing.clientId;
      if (!code || !clientId || (pairing.clientId && callbackClientId && callbackClientId !== pairing.clientId)) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('DeltaCodex sign-in could not validate the registered application. You may close this tab.');
        reject(new Error('OAuth callback is missing its code or has a mismatched client ID.'));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
      res.end('<!doctype html><meta charset="utf-8"><title>DeltaCodex connected</title><p>ChatGPT authorization received. Return to your terminal while DeltaCodex validates and transfers the session.</p>');
      resolve({ code, clientId });
    });
  });

  const tokenResponse = await jsonFetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: callback.clientId, code: callback.code, code_verifier: pkce.verifier, redirect_uri: redirectUri, resource: RESOURCE })
  }, 'OpenAI token exchange');
  if (!tokenResponse.access_token || !tokenResponse.refresh_token || !tokenResponse.id_token) throw new Error('OpenAI did not return the required token set.');

  const oidc = await jsonFetch(`${ISSUER}/.well-known/openid-configuration`, { headers: { Accept: 'application/json' } }, 'OpenID discovery');
  if (oidc.issuer !== ISSUER || !oidc.jwks_uri || new URL(oidc.jwks_uri).origin !== ISSUER) throw new Error('OpenAI returned unexpected identity metadata.');
  const jwks = createRemoteJWKSet(new URL(oidc.jwks_uri));
  const id = await jwtVerify(tokenResponse.id_token, jwks, { issuer: ISSUER, audience: callback.clientId, nonce, clockTolerance: JWT_CLOCK_TOLERANCE_SECONDS });
  const access = await jwtVerify(tokenResponse.access_token, jwks, { issuer: ISSUER, audience: RESOURCE, clockTolerance: JWT_CLOCK_TOLERANCE_SECONDS });
  if (!id.payload.sub || id.payload.sub !== access.payload.sub || access.payload.client_id !== callback.clientId) throw new Error('OpenAI token identity or client binding did not match.');
  const scopes = new Set(String(tokenResponse.scope || access.payload.scope || '').split(/\s+/).filter(Boolean));
  for (const required of REQUIRED_SCOPES) if (!scopes.has(required)) throw new Error(`Required permission was not granted: ${required}`);

  await jsonFetch(`${options.server}/api/siwc/pair/import`, {
    method: 'POST',
    headers: { ...pairHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clientId: callback.clientId,
      accessToken: tokenResponse.access_token,
      refreshToken: tokenResponse.refresh_token,
      idToken: tokenResponse.id_token,
      nonce,
      scope: [...scopes].join(' ')
    })
  }, 'Secure session transfer');

  console.log('\n✓ ChatGPT account connected to DeltaCodex.');
  console.log('The server stored the rotating credentials in its protected app-data volume.');
  console.log('This computer did not save the OAuth credentials. The server will refresh its own session.');
  console.log('You may close this terminal.');
}

main().catch(error => {
  console.error(`\nDeltaCodex sign-in failed: ${error.message}`);
  process.exitCode = 1;
}).finally(() => {
  if (callbackServer?.listening) callbackServer.close();
  callbackServer = null;
});
