# DeltaCodex

**A private, self-hosted Codex command deck for server-resident workers.**

DeltaCodex is a phone-first command deck for a Codex runtime that lives on your server. The browser is a remote control, not an execution node. You can create specialist workers, assign work to one or several at once, steer an active turn, inspect progress, and return later. The project is designed for one owner per instance.

> **Status:** 0.4.0 is the Dex command-deck feature branch. Source has been updated, but this branch has not been deployed or live-validated. This development pass does not run GitHub Actions or CI. Codex sandbox behavior, SIWC authorization, multi-thread concurrency, real provider inference, and mobile-browser behavior still require validation on the target host before production tasks are entrusted to it.

## What it does

- Dark-first, cyan-and-purple command deck with a collapsible mobile sidebar, responsive worker cards, live status, and a direct Codex channel.
- Persistent worker identities with Architect, Builder, Researcher, Auditor, and Operator roles.
- Individual dispatch and multi-worker broadcast through independent Codex threads; send follow-up instructions to steer a live turn.
- Per-worker workspaces in a dedicated Docker volume at `/srv/dex/agents/<worker-id>`, outside the direct-chat workspace and public document roots.
- Stop and manually resume controls. Interrupted turns are recorded on restart and are not replayed automatically.
- Explicit per-worker consent before assigned work may continue while the owner is away. No autonomous scheduler or unrequested follow-on work.
- Direct conversation history/resume, streamed responses, model and reasoning-effort selectors, native Codex Goals, attachments, approvals, and clarification prompts.
- Sign in with ChatGPT (SIWC) to use an eligible ChatGPT plan allowance. No API key is required or configured for this provider path.
- Optional separate GitHub Device Flow for HTTPS Git operations. GitHub is not required for the worker fleet.
- Single-owner self-hosting. No shared account, token pool, multi-user hosting, hosted SaaS layer, or general-purpose API access.

### Dex workers and private execution

The supervisor keeps its worker registry in `APP_DATA/agents.json` with mode `0600`. It contains worker metadata and Codex thread IDs, not provider credentials. Worker project files live in the separate `dex-workspaces` Docker volume mounted at `/srv/dex`; the server creates one directory per worker under `/srv/dex/agents/<uuid>`. This volume is not mounted at `/workspace`, is not part of the app's static directory, and is not routed through Caddy.

Each worker gets a distinct Codex thread and a turn sandbox whose readable and writable root is that worker's own directory. The direct chat uses `/workspace`. The per-worker sandbox is the operative execution boundary and must be verified on the deployment host before using untrusted task content. A root administrator on the Docker host remains able to inspect the volume.

The command deck can dispatch the same brief to up to twelve selected workers. A worker with an active turn receives a `turn/steer` instruction instead of a duplicate turn. Stop interrupts its tracked turn. Resume opens the persisted thread and asks the worker to inspect its state before continuing. When the service restarts, active workers are marked `interrupted`; tasks are deliberately not auto-replayed because repeating a side effect without inspection is unsafe. The owner chooses when to resume.

Each worker thread uses Codex's named `dex-worker` permission profile. It denies filesystem access by default, grants Codex's exact installed release directory read-only so Bubblewrap can re-execute the runtime, grants the minimal platform runtime files, and grants write access only to the active thread workspace root. Temporary directories are denied. The release directory is resolved from the live `CODEX_BIN` target at server startup; no versioned path is hard-coded and no parent directory is opened. DeltaCodex checks `permissionProfile/list` during App Server startup and refuses to mark Codex ready if the profile is absent or disallowed. The profile is selected on thread start, resume, and every worker turn. This is Codex's Linux bubblewrap/seccomp sandbox boundary, not a separate VM or OS identity: the container host/root remains trusted, and enforcement depends on the host allowing the required user namespaces and bubblewrap operations. Network access is enabled for worker commands; because the network proxy is not enabled in this configuration, outbound command traffic is not domain-filtered.

Worker creation requires an explicit background-work consent checkbox. The owner's assignment is the scope of that authorization. Workers must not invent new tasks, schedule themselves, or turn the instance into a service for other users.

### Native Codex Goals

DeltaCodex enables the Codex `features.goals` flag and exposes the native App Server `thread/goal/set`, `thread/goal/get`, and `thread/goal/clear` methods. Goal state remains owned by Codex and is scoped to each conversation. The interface can create or edit an objective, pause/resume it, and clear it. A separate **Stop round** action interrupts the current turn without deleting the goal. Codex's own continuation logic decides whether another turn should run after a round completes.

### Workspace files

The file browser lists directories and regular files under `CODEX_WORKSPACE`, opens text files up to 1 MiB for editing, creates new text files in the current directory, and downloads files including binary files. Upload attachments remain in the hidden workspace attachment directory. The browser rejects path traversal and symbolic links. This browser-side path validation is defense in depth, not a replacement for the Codex execution sandbox.

## Authentication architecture

### ChatGPT / Codex plan

DeltaCodex uses the Sign in with ChatGPT (SIWC) open-source flow and the SIWC-specific Codex App Server provider. It does not use an API key or API billing. The owner completes OAuth in a local browser through the one-time helper; the helper validates the result and sends the credential bundle to the paired server over HTTPS. The helper exits after transfer. The laptop or Chromebook is not an execution node and does not need to stay online.

The server stores the rotating SIWC bundle in `APP_DATA/siwc-credentials.json`. The `app-data` directory is restricted to mode `0700`; the credential file is atomically written with mode `0600`. The unprivileged Codex worker UID cannot read this directory. On every service start, DeltaCodex refreshes the saved session before starting Codex App Server. Refreshes are serialized, validated, and atomically persist the newest refresh token. A clean service/container restart therefore preserves the ChatGPT session. **Connections → Disconnect** attempts to revoke the current renewable refresh session and deletes the server-side credential file. OpenAI's self-hosted VM guide currently notes that host-specific usage attribution and revocation of ChatGPT plan access for transferred VM sessions are not yet available; do not interpret a successful OAuth refresh-token revocation response as proof that VM-specific plan access was revoked.

The App Server receives the short-lived access token through its child-process `ACCESS_TOKEN` environment variable. Codex shell tools inherit only core environment variables, and default `*TOKEN*`, `*KEY*`, and `*SECRET*` exclusions remain enabled. The access token is not forwarded to model-requested shell commands. DeltaCodex overwrites the App Server configuration with a minimal app-owned config so inherited MCP definitions cannot silently receive the token. Provider credentials are not exposed to the browser, workspace file API, worker registry, logs, Git configuration, or source control. The optional GitHub token remains in server process memory and is supplied to Git only through a loopback credential broker.

### ChatGPT plan allowance and background use

Choose **Continue with ChatGPT**, not an API key. Each worker uses an independent Codex thread under the one owner's connected ChatGPT session. Requests consume the owner's eligible ChatGPT plan Codex allowance; workers do not receive separate allowances. Running several agents can consume that shared allowance faster than a single conversation. DeltaCodex does not pool accounts or expose a general-purpose API.

Worker creation requires explicit owner consent for assigned work to continue while the owner is away. Each dispatched brief is an owner instruction to the selected worker or workers. Workers are for the instance owner, within this connected application, and may not be used as a shared token pool, third-party service, or general-purpose API. No self-scheduling or unapproved follow-on tasks are implemented. Review current SIWC terms and preview limitations before enabling background runs.

### Host storage and recovery

The persistent credential file is stored on the owner's self-hosted server in the protected `app-data` volume. This is intentionally persistent, user-controlled runtime storage, not browser or third-party hosted storage. Protect the host itself and encrypt backups containing `app-data`. Revoking the connection through the app removes the active file; disk snapshots or external backups may retain prior copies, so manage those under the same security policy.

Official references:

- [Sign in with ChatGPT overview for open-source apps](https://developers.openai.com/siwc/token-sharing-open-source)
- [Registration and sign-in](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)
- [Self-hosted VMs](https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms)
- [Codex App Server SIWC configuration](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server)
- [Accounts, sessions and token refresh](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions)
- [SIWC Terms](https://openai.com/policies/sign-in-with-chatgpt-terms/)

### GitHub

GitHub uses the official OAuth Device Flow. Create a GitHub OAuth App and enable Device Flow. DeltaCodex asks only for the public client ID; it never asks for a GitHub password or client secret. The access token stays in server memory and is made available to Git through a loopback-only credential broker for `https://github.com` hosts. The broker is not exposed through the public reverse proxy.

The initial implementation requests the `repo` scope because Codex may need to read, clone, create branches, push, and open PRs in private repositories. Review the permission screen carefully. The access token remains in the DeltaCodex server process and is served to Git through a loopback-only credential broker; it is not placed in the Codex process or shell-tool environment. This is not a security boundary against code running in the trusted container: a process with access to the workspace can invoke Git and exercise the delegated GitHub permissions. Treat the connected GitHub permission as delegated authority and do not connect GitHub on infrastructure or a workspace you do not trust.

## Requirements

- Linux server with Docker Engine and the Docker Compose plugin.
- A DNS name pointed at the server, TLS, and a reverse proxy such as Caddy.
- Node.js 22+ on the local computer used for the one-time SIWC sign-in helper. GitHub Device Flow is optional and only needed for HTTPS Git operations.
- The image currently pins Codex CLI `0.172.0` as a candidate. Live SIWC compatibility has not yet been verified; validate the pinned version before production use.

## Deploy

```bash
sudo mkdir -p /opt/deltacodex
sudo chown "$USER":"$USER" /opt/deltacodex
cd /opt/deltacodex
# Clone the public repository or copy its release archive here.
git clone https://github.com/NOSDiamond369/DeltaCodex.git .

cp .env.example .env
nano .env
```

Set `PUBLIC_ORIGIN` to your exact HTTPS origin. Leave `GITHUB_CLIENT_ID` blank unless you also want the optional GitHub Device Flow connection. No application access key or provider credential is stored in `.env`. `CODEX_VERSION` is pinned to candidate version `0.172.0`; update it only after validating a new release against the SIWC provider route.

```bash
docker compose up -d --build
docker compose ps
# Retrieve the protected owner access key (prints only on demand):
docker compose exec deltacodex node scripts/admin.mjs show-access-key
```

Paste the returned key into the DeltaCodex login screen once on your phone. The owner key is stored in `app-data/owner-access-key` with mode `0600`, under the mode-`0700` `app-data` directory. It is retrieved only through a mode-`0600` Unix admin socket, and is never placed in `.env`, logs, or Codex worker state. The browser exchanges it for a 30-day `HttpOnly`, `Secure` (on HTTPS), `SameSite=Strict` cookie; the key itself is not stored in browser storage. Page reloads and server restarts preserve the trusted phone session. Lock console to clear the cookie. To rotate a leaked owner key, run `docker compose exec deltacodex node scripts/admin.mjs rotate-access-key` and sign in again with the newly printed key.

The Codex App Server runs under a separate unprivileged UID. Worker command execution is further constrained by the named `dex-worker` permission profile: the active worker workspace is its only writable project root, filesystem reads outside the profile's minimal runtime allowlist are denied, and temporary directories are denied. The App Server process itself still runs under one shared unprivileged UID, so this is sandbox-enforced per-thread isolation rather than separate Unix identities or containers. It cannot access the broker's private workspace-key socket or the server-owned SIWC registration metadata. The web broker runs as root inside the container with only CHOWN, SETUID, and SETGID capabilities; all other Linux capabilities are dropped, and `no-new-privileges` remains enabled. The `app-data` volume stores the stable host ID, issued public client ID, worker registry, protected SIWC credentials, persistent owner access key, and a permissions marker. Keep encrypted backups of this volume under your control. The separate `dex-workspaces` volume is mounted at `/srv/dex` and contains private worker projects. The entrypoint assigns Codex state and workspace files to the dedicated UID once, then records a non-secret permissions marker.

The container binds to `127.0.0.1:3080` on the host. Keep it behind Caddy:

```caddy
codex.example.com {
    reverse_proxy 127.0.0.1:3080
}
```

Open `https://codex.example.com`, enter the owner access key once on your phone, then open **Connections**. The browser receives an HttpOnly session cookie so normal reloads do not require another key entry.

### Connect ChatGPT

1. In DeltaCodex, choose **Connections → OpenAI Codex → Continue with ChatGPT**.
2. On a computer with this repository checked out, install the helper dependency with `npm install`.
3. Copy the helper command and one-time pairing code shown in DeltaCodex. Run the helper from the repository root; it prompts for the pairing code without placing the secret in shell history or process arguments. The helper opens the official OpenAI authorization page in the local browser.
4. Sign in to ChatGPT, review the requested permissions, and approve the DeltaCodex registration.
5. The helper validates the OAuth result and transfers the token bundle to the paired server over HTTPS. The pairing code expires after ten minutes and can be used once.
6. The server stores the protected credential file, refreshes the session, and starts Codex App Server. The helper exits. The local computer can go offline.

For a future service restart, the server refreshes the saved session automatically. Use **Connections → Disconnect** when you want to revoke the session and remove the local credential file. The same stable host ID and issued client ID are reused.

### Connect GitHub

1. Create a GitHub OAuth App under your GitHub account.
2. Enable Device Flow in its settings.
3. Copy its public Client ID into `GITHUB_CLIENT_ID` in `.env`.
4. Rebuild/restart the service, open Connections, and complete the GitHub device authorization flow.

## Credential and host hardening

- Use HTTPS only. The application rejects non-HTTPS public origins except localhost.
- The owner access key is created once in `app-data/owner-access-key` with mode `0600` and retrieved only through a local mode-`0600` Unix socket. It is not stored in `.env` or container environment variables. The browser receives a 30-day `HttpOnly`, `Secure` (HTTPS), `SameSite=Strict` cookie after owner-key verification.
- Bind port 3080 to loopback only and expose it through a TLS reverse proxy.
- Keep the server single-owner. Do not expose an instance to untrusted users or share its access key.
- The protected SIWC credential file is persistent by design. Restrict host access, use encrypted host storage where available, and encrypt backups containing `app-data`. A Docker file permission is not a substitute for physical/host-level protection.
- Set Docker core-dump limits to zero (included in Compose). Consider encrypted swap and protect hypervisor snapshots and host crash dumps because tokens must not escape the protected runtime.
- Protect the server with a firewall and keep the OS, Docker, Node, and Codex CLI updated.
- Do not expose the App Server WebSocket directly. DeltaCodex proxies the App Server over local stdio.
- Treat `/workspace` and each `/srv/dex/agents/<uuid>` directory as executable code. Review changes and keep backups.
- The `codex-data` volume contains conversation state and Codex configuration. The `app-data` volume contains the stable host ID, issued SIWC client ID, worker registry, protected ChatGPT credentials, and a permissions marker. The `workspace-data` volume contains direct-session files and attachments. The separate `dex-workspaces` volume contains private worker projects. Encrypt backups of `app-data`; other project volumes still require normal access controls.

### Migration from 0.2.x

Version 0.3.0 and later refuse to start if a legacy `CODEX_HOME/auth.json` exists. Stop the previous service, make a backup of conversation/session data, remove the legacy auth file, then start the release. Do not copy an old Codex auth cache into this release. If the previous release stored provider tokens in a Docker volume, inspect and clean that legacy volume before reusing it. SSD snapshots and backups may retain previously written data; simple file deletion is not a forensic erasure guarantee.

## Sandbox preflight

Before allowing Codex to modify a real repository, verify the container can create an unprivileged user namespace:

```bash
docker compose exec deltacodex bwrap --unshare-user --ro-bind / / /bin/true
```

A successful run exits 0 and prints nothing. If it fails, do not disable Docker seccomp or grant broad capabilities as a quick fix. Investigate the host kernel and container policy first.

## GitHub usage

Use HTTPS remotes such as `https://github.com/OWNER/REPO.git`. Codex receives a credential-helper command that queries a loopback-only broker. The broker returns the in-memory GitHub token only for HTTPS requests to `github.com`. The Device Flow requests the `repo` scope for private-repository support. Git commands launched by Codex can exercise that grant; the helper does not make the token secret from the agent. Disconnecting GitHub clears the token immediately. Revoke the OAuth grant in GitHub Settings to remove it fully. SSH remotes are not authenticated by this broker.

## Known SIWC preview constraints

OpenAI currently documents limitations for ChatGPT plan usage through SIWC. For this Codex App Server route, local shell tools and child agents are distinct from hosted Responses tools. DeltaCodex 0.4.0 does not expose an MCP configuration UI, and its startup configuration intentionally removes inherited MCP server definitions to avoid forwarding the App Server token to arbitrary MCP processes. Hosted MCP/connectors, native computer use, Code Interpreter, image generation, Files API upload, audio/video input, and several Responses API options are not supported in this preview. Text, images, and files are supported only when accepted by the selected model and through supported App Server RPC inputs. Read the latest [preview limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations) before relying on a capability.

## Operations

```bash
docker compose logs -f deltacodex
docker compose restart deltacodex
docker compose down
```

Back up `codex-data`, `app-data`, `workspace-data`, and `dex-workspaces` for conversation, registry, credential, direct-workspace, and worker-project continuity. Encrypt backups containing `app-data`; that volume includes the protected ChatGPT refresh credentials. A clean service restart preserves the saved session. **Connections → Disconnect** revokes the current refresh token and removes the local credential file. After restart, worker threads and project directories persist, but active turns are marked interrupted and require manual resume. GitHub authorization is not remotely revoked by the in-app disconnect action or shutdown; remove DeltaCodex access in GitHub Settings → Applications when you want to revoke that grant.

## Development

```bash
npm install
npm run check
npm test
npm start
```

`npm start` requires a configured `CODEX_HOME` and a Codex CLI available on `PATH`. The server creates a protected owner access key under `APP_DATA` on first start; retrieve it in another terminal with `npm run admin-key`. Rotate it with `docker compose exec deltacodex node scripts/admin.mjs rotate-access-key`. For local development, leave `CODEX_UID` and `CODEX_GID` unset to run Codex as the current user. The production Docker image sets a dedicated UID. Set `PUBLIC_ORIGIN=http://localhost:3080` and open the UI at that exact origin.

### Dependency reproducibility

This 0.4.0 feature branch pins direct dependencies in `package.json` but does not yet commit `package-lock.json`. The current Docker build resolves the transitive dependency tree with `npm install`. Before a stable 0.3.0 release, generate and commit the lockfile, then switch CI and the Docker build to `npm ci` so transitive versions are reproducible.

## Validation status

The test suite covers constant-time token-safe comparison behavior, pairing-code entropy/format, digest stability, and PKCE generation helpers. The `check` script validates JavaScript syntax. Release validation must also include a Docker image build, a new SIWC registration, a returning SIWC sign-in, token refresh/rotation, session revocation, Codex thread resume after token refresh, GitHub device authorization, real HTTPS Git clone/push tests, mobile browser checks, and the unprivileged sandbox preflight. Those live checks are not claimed as completed by source-level validation.
