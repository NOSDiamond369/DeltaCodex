# DeltaCodex

**A private, self-hosted, mobile-first chat interface for Codex App Server.**

DeltaCodex keeps the interface conversational. Codex runs on your server, works inside a directory you control, and streams its progress back to the browser. The project is open source and designed for one owner per instance.

> **Status:** 0.3.0 is an implementation release candidate. The current review is source-level and manual only. No CI, GitHub Actions, automated tests, dependency audit, Docker build, or live provider checks are being used for this development pass. SIWC authorization, live Codex inference, real GitHub operations, mobile-browser behavior, and Hetzner deployment remain unverified.

## What it does

- Dark-first, cyan-and-purple chat UI with a collapsible, mobile-first conversation sidebar.
- New chats, conversation history/resume, and streamed responses.
- Dynamic model and reasoning-effort selectors.
- Native Codex Goals: create/edit, play/resume, pause, and clear. Goal state is persisted by Codex per conversation; stopping a current turn remains a separate action.
- Workspace file browser for directory navigation, text editing, new files, and downloads, plus file/image attachments.
- Approvals and clarification prompts surfaced in the chat interface.
- Sign in with ChatGPT (SIWC) for eligible ChatGPT plan usage through the documented Codex Responses provider.
- Separate GitHub Device Flow connection for HTTPS Git operations.
- Per-instance self-hosting. No shared account, token pool, multi-user hosting, or hosted SaaS layer.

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

### GitHub

GitHub uses the official OAuth Device Flow. Create a GitHub OAuth App and enable Device Flow. DeltaCodex asks only for the public client ID; it never asks for a GitHub password or client secret. The access token stays in server memory and is made available to Git through a loopback-only credential broker for `https://github.com` hosts. The broker is not exposed through the public reverse proxy.

The initial implementation requests the `repo` scope because Codex may need to read, clone, create branches, push, and open PRs in private repositories. Review the permission screen carefully. The access token remains in the DeltaCodex server process and is served to Git through a loopback-only credential broker; it is not placed in the Codex process or shell-tool environment. This is not a security boundary against code running in the trusted container: a process with access to the workspace can invoke Git and exercise the delegated GitHub permissions. Treat the connected GitHub permission as delegated authority and do not connect GitHub on infrastructure or a workspace you do not trust.

## Requirements

- Linux server with Docker Engine and the Docker Compose plugin.
- A DNS name pointed at the server, TLS, and a reverse proxy such as Caddy.
- A GitHub OAuth App with Device Flow enabled. Configure its public client ID in `.env`.
- Node.js 22+ on the local computer used for the SIWC sign-in helper.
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

Set `PUBLIC_ORIGIN` to your exact HTTPS origin and `GITHUB_CLIENT_ID` to your public GitHub OAuth App client ID. No application access key or provider credential is stored in `.env`. `CODEX_VERSION` is pinned to candidate version `0.172.0`; update it only after validating a new release against the SIWC provider route.

```bash
docker compose up -d --build
docker compose ps
# Retrieve the fresh in-memory workspace access key (prints only on demand):
docker compose exec deltacodex node scripts/admin.mjs show-access-key
```

Paste the returned key into the DeltaCodex login screen. The key is generated in RAM at every process start, exposed only through a mode-0600 Unix socket inside the container, and never written to `.env`, browser storage, logs, or a Docker volume. The browser keeps it in JavaScript memory only. A page reload requires re-entering the key; a server restart rotates it and requires retrieving the new one.

The Codex App Server runs under a separate unprivileged UID. It can read and write the workspace and its own Codex state, but cannot access the broker's private workspace-key socket or the server-owned SIWC registration metadata. The web broker runs as root inside the container with only CHOWN, SETUID, and SETGID capabilities; all other Linux capabilities are dropped, and `no-new-privileges` remains enabled. The `app-data` volume stores the stable host ID, issued public client ID, and a non-secret permissions marker. The entrypoint assigns Codex state and workspace files to the dedicated UID once, then records a non-secret permissions marker.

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
- The `codex-data` volume contains conversation state and Codex configuration. The `app-data` volume contains the opaque host ID, non-secret issued SIWC client ID, and non-secret permissions-initialization marker. The `workspace-data` volume contains repository files and attachments. None of these volumes contains provider authentication tokens.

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

Back up `codex-data`, `app-data`, and `workspace-data` for conversation/session continuity. Never include provider tokens in backups. After every container restart, reconnect ChatGPT and GitHub. The app attempts to revoke the ChatGPT refresh session during a clean shutdown, but cannot do so after a crash or power loss. GitHub authorization is not remotely revoked by the in-app disconnect action or shutdown; remove DeltaCodex access in GitHub Settings → Applications when you want to revoke that grant.

## Development

```bash
npm install
npm run check
npm test
npm start
```

`npm start` requires a configured `CODEX_HOME` and a Codex CLI available on `PATH`. The server generates its workspace access key in memory; retrieve it in another terminal with `npm run admin-key`. For local development, leave `CODEX_UID` and `CODEX_GID` unset to run Codex as the current user. The production Docker image sets a dedicated UID. Set `PUBLIC_ORIGIN=http://localhost:3080` and open the UI at that exact origin.

### Dependency reproducibility

This 0.3.0 release candidate pins direct dependencies in `package.json` but does not yet commit `package-lock.json`. The current Docker build resolves the transitive dependency tree with `npm install`. Before a stable 0.3.0 release, generate and commit the lockfile, then switch CI and the Docker build to `npm ci` so transitive versions are reproducible.

## Validation status

The test suite covers constant-time token-safe comparison behavior, pairing-code entropy/format, digest stability, and PKCE generation helpers. The `check` script validates JavaScript syntax. Release validation must also include a Docker image build, a new SIWC registration, a returning SIWC sign-in, token refresh/rotation, session revocation, Codex thread resume after token refresh, GitHub device authorization, real HTTPS Git clone/push tests, mobile browser checks, and the unprivileged sandbox preflight. Those live checks are not claimed as completed by source-level validation.
