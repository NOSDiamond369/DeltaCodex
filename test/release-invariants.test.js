import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const server = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
const browser = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const helper = readFileSync(new URL('../scripts/siwc-login.mjs', import.meta.url), 'utf8');

test('Codex shell subprocesses do not inherit the SIWC bearer token', () => {
  assert.match(server, /shell_environment_policy\.inherit=\\"core\\"/);
  assert.match(server, /shell_environment_policy\.ignore_default_excludes=false/);
  assert.match(server, /allow_login_shell=false/);
});

test('the persistent SIWC metadata contains only the host ID and issued client ID', () => {
  assert.match(server, /const metadata = \{ hostId: `urn:uuid:\$\{crypto\.randomUUID\(\)\}`, clientId: null \}/);
  assert.match(server, /saveMetadata\(\{ \.\.\.metadata, clientId: verified\.clientId \}\)/);
  assert.doesNotMatch(server, /writeFileSync\([^;]*(?:accessToken|refreshToken|idToken|githubAccessToken)/s);
});

test('the browser persists only its workspace key for the tab session and thread ID', () => {
  assert.match(browser, /sessionStorage\.setItem\('codexRemoteToken'/);
  assert.match(browser, /localStorage\.setItem\('codexRemoteThread'/);
  assert.doesNotMatch(browser, /localStorage\.setItem\([^;]*(?:github|openai|accessToken|refreshToken|idToken)/i);
  assert.doesNotMatch(browser, /sessionStorage\.setItem\([^;]*(?:githubAccessToken|openaiAccessToken|refreshToken|idToken)/i);
});

test('the one-time pairing secret is prompted for, not accepted as a command-line argument', () => {
  assert.match(helper, /prompt\.question\('Paste the one-time pairing code/);
  assert.doesNotMatch(helper, /'--pair'/);
});
