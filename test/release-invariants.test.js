import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const server = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
const browser = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const helper = readFileSync(new URL('../scripts/siwc-login.mjs', import.meta.url), 'utf8');
const admin = readFileSync(new URL('../scripts/admin.mjs', import.meta.url), 'utf8');
const compose = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');
const envExample = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
const entrypoint = readFileSync(new URL('../scripts/entrypoint.sh', import.meta.url), 'utf8');

test('Codex shell subprocesses do not inherit the SIWC bearer token', () => {
  assert.match(server, /shell_environment_policy\.inherit="core"/);
  assert.match(server, /shell_environment_policy\.ignore_default_excludes=false/);
  assert.match(server, /allow_login_shell=false/);
});

test('the persistent SIWC metadata contains only the host ID and issued client ID', () => {
  assert.match(server, /const metadata = \{ hostId: `urn:uuid:\$\{crypto\.randomUUID\(\)\}`, clientId: null \}/);
  assert.match(server, /saveMetadata\(\{ \.\.\.metadata, clientId: verified\.clientId \}\)/);
  assert.doesNotMatch(server, /writeFileSync\([^;]*(?:accessToken|refreshToken|idToken|githubAccessToken)/s);
});

test('the browser keeps all access credentials in memory and persists only the non-secret thread ID', () => {
  assert.match(browser, /key:'',/);
  assert.doesNotMatch(browser, /(?:localStorage|sessionStorage)\.(?:getItem|setItem)\([^)]*(?:token|credential|secret|github|openai)/i);
  assert.match(browser, /localStorage\.setItem\('codexRemoteThread'/);
  assert.match(browser, /This connection requests the repo scope/);
  assert.match(browser, /revoke the OAuth grant in GitHub Settings/);
});

test('SIWC JWT verification tolerates only bounded clock skew', () => {
  assert.match(helper, /const JWT_CLOCK_TOLERANCE_SECONDS = 60/);
  assert.equal((helper.match(/clockTolerance: JWT_CLOCK_TOLERANCE_SECONDS/g) || []).length, 2);
  assert.match(server, /const JWT_CLOCK_TOLERANCE_SECONDS = 60/);
  assert.equal((server.match(/clockTolerance: JWT_CLOCK_TOLERANCE_SECONDS/g) || []).length, 3);
  assert.match(server, /access\.payload\.exp \* 1000 <= Date\.now\(\)/);
});

test('direct Codex sessions use the named restricted permission profile', () => {
  assert.doesNotMatch(browser, /readOnlyAccess|workspaceWrite/);
  assert.match(browser, /runtimeWorkspaceRoots:\['\/workspace'\]/);
  assert.match(browser, /permissions:'dex-worker'/);
});

test('the one-time pairing secret is prompted for, not accepted as a command-line argument', () => {
  assert.match(helper, /prompt\.question\('Paste the one-time pairing code/);
  assert.doesNotMatch(helper, /'--pair'/);
});

test('the workspace access key is generated in memory and retrieved only through a local socket', () => {
  assert.match(server, /crypto\.randomBytes\(32\)\.toString\('base64url'\)/);
  assert.match(server, /adminServer\.listen\(ADMIN_SOCKET_PATH/);
  assert.match(server, /chmodSync\(ADMIN_SOCKET_PATH, 0o600\)/);
  assert.match(server, /spawnOptions\.uid = CODEX_UID/);
  assert.match(server, /META_PATH = path\.join\(APP_DATA/);
  assert.match(dockerfile, /useradd --system --uid 10001/);
  assert.match(dockerfile, /CODEX_UID=10001/);
  assert.match(dockerfile, /USER root:node/);
  assert.match(entrypoint, /chown -R 10001:1000/);
  assert.match(compose, /cap_drop:/);
  assert.match(compose, /SETUID/);
  assert.match(compose, /SETGID/);
  assert.match(admin, /show-access-key/);
  assert.doesNotMatch(compose, /APP_TOKEN/);
  assert.doesNotMatch(envExample, /^APP_TOKEN=/m);
});


test('Docker builds track the latest Codex CLI instead of pinning a release number', () => {
  assert.match(dockerfile, /npm install --global @openai\\/codex@latest/);
  assert.doesNotMatch(dockerfile, /CODEX_VERSION|@openai\\/codex@0\\./);
  assert.doesNotMatch(compose, /CODEX_VERSION/);
});


test('restricted worker profile exposes only the active Codex release read-only', () => {
  assert.match(server, /function resolveCodexExecutable\(command\)/);
  assert.match(server, /const CODEX_RUNTIME_ROOT = path\.dirname\(path\.dirname\(CODEX_REAL_BIN\)\)/);
  assert.match(server, /\$\{tomlKey\(CODEX_RUNTIME_ROOT\)\} = "read"/);
  assert.match(server, /":root" = "deny"/);
  assert.match(server, /":minimal" = "read"/);
  assert.match(server, /"\." = "write"/);
  assert.doesNotMatch(server, /CODEX_RUNTIME_ROOT.*write/);
});

test('native bootstrap installs the complete Codex release without weakening workspace isolation', () => {
  const bootstrap = readFileSync(new URL('../scripts/bootstrap.sh', import.meta.url), 'utf8');
  assert.match(bootstrap, /CODEX_INSTALL_ROOT=.*\/usr\/local\/lib\/deltacodex\/codex/);
  assert.match(bootstrap, /codex-resources\/bwrap/);
  assert.match(bootstrap, /CODEX_INSTALLER_USE_RELEASES_OPENAI_COM=false/);
  assert.match(bootstrap, /CODEX_BIN=\$CODEX_LINK npm start/);
  assert.doesNotMatch(bootstrap, /runtimeWorkspaceRoots|permissions\.filesystem|:root.*allow/);
});
