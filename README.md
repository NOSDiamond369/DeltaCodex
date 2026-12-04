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

Worker creation requires an explicit background-work consent checkbox. The owner's assignment is the scope of that authorization. Workers must not invent new tasks, schedule themselves, or turn the instance into a service for other users.

### Native Codex Goals

DeltaCodex enables the Codex `features.goals` flag and exposes the native App Server `thread/goal/set`, `thread/goal/get`, and `thread/goal/clear` methods. Goal state remains owned by Codex and is scoped to each conversation. The interface can create or edit an objective, pause/resume it, and clear it. A separate **Stop round** action interrupts the current turn without deleting the goal. Codex's own continuation logic decides whether another turn should run after a round completes.

### Workspace files

The file browser lists directories and regular files under `CODEX_WORKSPACE`, opens text files up to 1 MiB for editing, creates new text files in the current directory, and downloads files including binary files. Upload attachments remain in the hidden workspace attachment directory. The browser rejects path traversal and symbolic links. This browser-side path validation is defense in depth, not a replacement for the Codex execution sandbox.

## Authentication architecture

### ChatGPT / Codex

DeltaCodex uses the SIWC open-source client flow and the SIWC-specific Codex App Server provider configuration. It does **not** invoke Codex App Server's built-in ChatGPT login. A local helper completes the `127.0.0.1` OAuth callback on the computer where the browser runs, verifies the returned tokens, and transfers them to the paired VM over HTTPS. The VM validates the token bundle again before accepting it.

The App Server receives the short-lived access token through its child-process `ACCESS_TOKEN` environment variable, as described in OpenAI's SIWC Codex App Server guide. DeltaCodex refreshes the token itself, serializes refreshes, keeps the rotating refresh token in process memory, restarts App Server with the renewed access token, and resumes persisted threads. Codex shell tools are explicitly configured to inherit only core environment variables, and the default `*TOKEN*`, `*KEY*`, and `*SECRET*` exclusions remain enabled. The App Server token is therefore not forwarded to model-requested shell commands. DeltaCodex overwrites the App Server configuration with a minimal app-owned config so pre-existing user MCP definitions cannot silently receive the token.

**Credential persistence invariant:** access tokens, refresh tokens, ID tokens, GitHub access tokens, OAuth device codes, and pairing secrets are never written to application files, databases, Docker volumes, Git configuration, or browser storage. They exist in process memory only. The issued SIWC `client_id` and opaque `ext_agent_host_id` are persisted because OpenAI requires a stable host ID and reuse of the issued client registration. Neither value is an authentication token.

A server restart clears provider sessions and requires sign-in again. A clean SIGTERM attempts to revoke the ChatGPT refresh session before exit; abrupt termination or power loss cannot run that cleanup. The GitHub OAuth grant is not revoked by this app and must be removed from GitHub Settings → Applications. Thread history and workspace files remain on disk. The local helper also exits after transferring the session and does not save OAuth tokens locally.

**Important standards distinction:** OpenAI's documented self-hosted-VM procedure describes completing OAuth locally and transferring a protected credential file to the VM over a secure channel. OpenAI's account-security guidance also describes protecting credentials in a local or self-hosted runtime. DeltaCodex instead implements an HTTPS, one-time-pairing, memory-only transfer to honor its stricter no-persistent-token requirement. This is a deliberate implementation variant; OpenAI has not certified or expressly confirmed this exact transfer/storage design. Review the current SIWC Terms and documentation before deployment or redistribution. If formal confirmation is required for your deployment, obtain it from OpenAI before enabling ChatGPT plan sign-in.

Official references:

- [Sign in with ChatGPT overview for open-source apps](https://developers.openai.com/siwc/token-sharing-open-source)
- [Registration and sign-in](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)
- [Self-hosted VMs](https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms)
- [Codex App Server SIWC configuration](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server)
- [Accounts, sessions and token refresh](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions)
- [SIWC Terms](https://openai.com/policies/sign-in-with-chatgpt-terms/)

### ChatGPT plan usage

Choose **Continue with ChatGPT**, not an API key. Codex App Server uses the SIWC ChatGPT-plan provider, so eligible requests consume the connected ChatGPT plan's Codex allowance and any plan credits that apply. DeltaCodex does not ask for an API key and does not configure API billing. Each worker runs as a separate thread under the one owner's connected session. Multiple active workers can consume the owner's plan allowance faster than a single chat.

The local helper is a one-time setup action: it completes the browser OAuth callback, securely transfers the validated session to the server, and exits. The laptop/Chromebook does not execute tasks and does not need to remain online. The server stores the rotating SIWC credential bundle in `app-data/siwc-credentials.json`, with the `app-data` directory restricted to mode `0700` and the credential file atomically written with mode `0600`. The Codex worker UID cannot read this volume. On service start, DeltaCodex refreshes the saved session before starting App Server; refresh-token rotation is serialized and the latest token is atomically persisted. A clean service or container restart preserves the session. Use **Connections → Disconnect** to revoke the refresh token and delete the server-side credential file. Protect server backups containing `app-data` with encryption and keep them under your control.

### SIWC and background-work boundary

Worker creation records explicit owner consent for background work. Each dispatch is a task the owner selects for one or more workers. Workers are for the instance owner, within this connected application, and may not be used as a shared token pool, third-party service, or general-purpose API. No account pooling or unapproved task scheduling is implemented. Review the current SIWC terms and preview limitations before enabling background runs on an account.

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
# Retrieve the fresh in-memory workspace access key (prints only on demand):
docker compose exec deltacodex node scripts/admin.mjs show-access-key
```

Paste the returned key into the DeltaCodex login screen. The key is generated in RAM at every process start, exposed only through a mode-0600 Unix socket inside the container, and never written to `.env`, browser storage, logs, or a Docker volume. The browser keeps it in JavaScript memory only. A page reload requires re-entering the key; a server restart rotates it and requires retrieving the new one.

The Codex App Server runs under a separate unprivileged UID. It can read and write the workspace and its own Codex state, but cannot access the broker's private workspace-key socket or the server-owned SIWC registration metadata. The web broker runs as root inside the container with only CHOWN, SETUID, and SETGID capabilities; all other Linux capabilities are dropped, and `no-new-privileges` remains enabled. The `app-data` volume stores the stable host ID, issued public client ID, worker registry, and a non-secret permissions marker. The separate `dex-workspaces` volume is mounted at `/srv/dex` and contains private worker projects. The entrypoint assigns Codex state and workspace files to the dedicated UID once, then records a non-secret permissions marker.

The container binds to `127.0.0.1:3080` on the host. Keep it behind Caddy:

```caddy
codex.example.com {
    reverse_proxy 127.0.0.1:3080
}
```

Open `https://codex.example.com`, enter the workspace access key, then open **Connections**.

### Connect ChatGPT

1. In DeltaCodex, choose **Connections → OpenAI Codex → Connect**.
2. On a computer with this repository checked out, install the helper dependency with `npm install`.
3. Copy the helper command and one-time pairing code shown in the DeltaCodex UI. Run the helper command from the repository root; it prompts for the pairing code without placing that secret in shell history or process arguments. The helper opens the official OpenAI authorization page in the local browser.
4. Sign in to ChatGPT, review the requested permissions, and approve the DeltaCodex registration.
5. The helper validates the OAuth result and transfers the token bundle to the paired server over HTTPS. The pairing code expires after ten minutes and is one-use.
6. The remote server validates the bundle, holds credentials in RAM, and starts Codex App Server.

For future sign-ins, the same server host ID and issued client ID are reused. The account selector may appear because the ID token itself is not persisted.

### Connect GitHub

1. Create a GitHub OAuth App under your GitHub account.
2. Enable Device Flow in its settings.
3. Copy its public Client ID into `GITHUB_CLIENT_ID` in `.env`.
4. Rebuild/restart the service, open Connections, and complete the GitHub device authorization flow.

## Credential and host hardening

- Use HTTPS only. The application rejects non-HTTPS public origins except localhost.
- The workspace access key is generated per process in RAM and retrieved through a local Unix socket. Do not add a static access key to `.env` or container environment variables.
- Bind port 3080 to loopback only and expose it through a TLS reverse proxy.
- Keep the server single-owner. Do not expose an instance to untrusted users or share its access key.
- Set Docker core-dump limits to zero (included in Compose). Disable host swap or use encrypted swap if the requirement is that credentials must never reach unencrypted disk through paging. The application itself never writes provider tokens to persistent files, but memory-only application handling cannot control hypervisor snapshots, host crash dumps, or unencrypted host swap.
- Protect the server with a firewall and keep the OS, Docker, Node, and Codex CLI updated.
- Do not enable shell/terminal panels in the web UI or expose the App Server WebSocket directly. DeltaCodex proxies the App Server over local stdio.
- Treat `/workspace` as executable code. Review changes and keep backups.
- The `codex-data` volume contains conversation state and Codex configuration. The `app-data` volume contains the opaque host ID, non-secret issued SIWC client ID, and non-secret permissions-initialization marker. The `workspace-data` volume contains direct-session files and attachments. The `dex-workspaces` volume contains each worker's private project directory. The `codex-data`, `workspace-data`, and `dex-workspaces` volumes do not contain provider authentication tokens. The protected ChatGPT credential file is stored only in `app-data`; the optional GitHub token remains in process memory.

### Migration from 0.2.x

Version 0.3.0 refuses to start if a legacy `CODEX_HOME/auth.json` exists. Stop the previous service, make a backup of conversation/session data, remove the legacy auth file, then start 0.3.0. Do not copy an old Codex auth cache into the new release. If the previous release stored provider tokens in a Docker volume, inspect and clean that legacy volume before reusing it. SSD snapshots and backups may retain previously written data; simple file deletion is not a forensic erasure guarantee.

## Sandbox preflight

Before allowing Codex to modify a real repository, verify the container can create an unprivileged user namespace:

```bash
docker compose exec deltacodex bwrap --unshare-user --ro-bind / / /bin/true
```

A successful run exits 0 and prints nothing. If it fails, do not disable Docker seccomp or grant broad capabilities as a quick fix. Investigate the host kernel and container policy first.

## GitHub usage

Use HTTPS remotes such as `https://github.com/OWNER/REPO.git`. Codex receives a credential-helper command that queries a loopback-only broker. The broker returns the in-memory GitHub token only for HTTPS requests to `github.com`. The Device Flow requests the `repo` scope for private-repository support. Git commands launched by Codex can exercise that grant; the helper does not make the token secret from the agent. Disconnecting GitHub clears the token immediately. Revoke the OAuth grant in GitHub Settings to remove it fully. SSH remotes are not authenticated by this broker.

## Known SIWC preview constraints

OpenAI currently documents limitations for ChatGPT plan usage through SIWC. For this Codex App Server route, local shell tools and child agents are distinct from hosted Responses tools. DeltaCodex 0.3.0 does not expose an MCP configuration UI, and its startup configuration intentionally removes inherited MCP server definitions to avoid forwarding the App Server token to arbitrary MCP processes. Hosted MCP/connectors, native computer use, Code Interpreter, image generation, Files API upload, audio/video input, and several Responses API options are not supported in this preview. Text, images, and files are supported only when accepted by the selected model and through supported App Server RPC inputs. Read the latest [preview limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations) before relying on a capability.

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

`npm start` requires a configured `CODEX_HOME` and a Codex CLI available on `PATH`. The server generates its workspace access key in memory; retrieve it in another terminal with `npm run admin-key`. For local development, leave `CODEX_UID` and `CODEX_GID` unset to run Codex as the current user. The production Docker image sets a dedicated UID. Set `PUBLIC_ORIGIN=http://localhost:3080` and open the UI at that exact origin.

### Dependency reproducibility

This 0.4.0 feature branch pins direct dependencies in `package.json` but does not yet commit `package-lock.json`. The current Docker build resolves the transitive dependency tree with `npm install`. Before a stable 0.3.0 release, generate and commit the lockfile, then switch CI and the Docker build to `npm ci` so transitive versions are reproducible.

## Validation status

The test suite covers constant-time token-safe comparison behavior, pairing-code entropy/format, digest stability, and PKCE generation helpers. The `check` script validates JavaScript syntax. Release validation must also include a Docker image build, a new SIWC registration, a returning SIWC sign-in, token refresh/rotation, session revocation, Codex thread resume after token refresh, GitHub device authorization, real HTTPS Git clone/push tests, mobile browser checks, and the unprivileged sandbox preflight. Those live checks are not claimed as completed by source-level validation.
