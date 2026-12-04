# DeltaCodex 0.3.0 — implementation and release audit

Date: 2026-11-29  
Scope: source review, SIWC integration review, credential lifecycle review, static validation, package validation.

## 0.3.0 changes

- Rebranded the project as DeltaCodex and retained the dark-first, cyan/purple, responsive chat UI.
- Replaced Codex App Server's built-in ChatGPT authentication with the documented SIWC external-token Responses provider configuration.
- Added a local loopback OAuth helper with state, nonce, PKCE S256, ID-token validation and a one-time HTTPS transfer to the VM.
- Added server-side validation of the token bundle, one-hour access-token renewal, serialized refresh, process restart with the new `ACCESS_TOKEN`, and thread continuity through App Server storage.
- Kept access, refresh, ID and GitHub tokens plus OAuth device/pairing codes in volatile process memory only. The workspace access key is also generated per process in RAM, retrieved only over a mode-0600 Unix socket, and held by the browser in JavaScript memory only. Persist only non-secret runtime metadata: the stable opaque host ID, issued SIWC client registration ID, and a permissions-initialization marker. None is an authentication token.
- Narrowed the Codex child-process environment to an explicit allowlist so the app access key and unrelated container secrets are not inherited. Codex shell tools are configured for core-only inheritance, with token/key/secret exclusions retained.
- Isolated GitHub credential delivery behind a loopback-only credential broker and a separate helper process; Git credentials are not embedded in Codex environment variables or Git config.
- Removed the one-time SIWC pairing code from the helper command line; the local helper prompts for it interactively so it is not copied into shell history or process arguments. Added diagnostic redaction for known live tokens and bearer authorization values.
- Pinned Codex CLI 0.172.0 as an unverified candidate and fixed direct application dependency versions. Live package availability and provider compatibility remain build/runtime gates.
- Added tests for constant-time comparison behavior, SHA-256 digest generation, one-time pairing code format/entropy and PKCE. Clean SIGTERM performs a bounded best-effort ChatGPT refresh-token revocation; GitHub revocation remains a provider-settings action.
- Added MIT license, security policy, contribution guide, privacy notice and GitHub Actions validation workflow.

## SIWC documentation alignment

The implementation follows the documented Sign in with ChatGPT open-source registration flow, stable `ext_agent_host_id`, dynamic issued `client_id`, loopback callback, state/nonce/PKCE, required `chatgpt.tokens.use.direct` permission, token validation, refresh grant, and Codex App Server `ACCESS_TOKEN` provider pattern.

**Explicit deviation:** OpenAI's self-hosted-VM procedure describes transfer of a protected credential file to the VM. DeltaCodex uses a one-time HTTPS transfer endpoint and volatile memory-only token handling instead. This stricter variant has not been expressly approved or certified by OpenAI. The project documentation identifies this limitation and recommends obtaining clarification where formal approval is needed.

## Source-level checks

- `node --check` across server, browser client, SIWC helper, Git credential helper, security module and tests.
- `npm run check`.
- `npm test`.
- JSON parse of package metadata and lockfile (when available).
- HTML parsing and CSS structural validation.
- YAML parse of Docker Compose and GitHub Actions workflow.
- Secret scan for credentials, auth files, environment files, node_modules and generated build artifacts.
- ZIP integrity and source file inventory.

## Not claimed as completed

- Docker image build or container runtime test.
- Live OpenAI registration, authorization-code exchange, token import, refresh rotation, revocation or actual Codex model turn.
- Real GitHub Device Flow authorization and clone/push with live credentials.
- Mobile browser QA on a physical phone.
- Hetzner deployment, host firewall, swap/crash-dump configuration or bubblewrap preflight.
- Independent security review or formal OpenAI approval of the memory-only transfer variation.

These are required pre-production gates. Passing local tests does not establish live provider compatibility, legal eligibility, or production security.

## Remote Goal Cockpit implementation branch

Branch: `feature/remote-goal-cockpit`  
Base: `hardening/credential-memory`

### Implemented in source

- Restored the missing `public/index.html` and `public/styles.css`; added a compact dark-first, cyan/purple responsive chat interface.
- Kept the interface focused on history, new chat, model, reasoning effort, composer, attachments, native goal controls, and a workspace file view.
- Enabled `[features]\ngoals = true` in the app-owned Codex config and exposed `thread/goal/set`, `thread/goal/get`, and `thread/goal/clear` through the authenticated WebSocket RPC allowlist.
- Added native goal create/edit, pause/resume, clear, and current-turn interruption controls. Goal state remains Codex-owned and thread-scoped.
- Added authenticated workspace file listing, text read/edit, new text file creation, and downloads. Browser file APIs reject traversal, absolute paths, and symlink components; the editor is limited to 1 MiB. Upload attachments remain in the workspace attachment directory.
- Tightened each turn's requested filesystem policy to `/workspace` as its only explicit readable/writable root, `includePlatformDefaults: false`, and excluded slash tmp and the environment temp directory. Network access remains enabled.

### Not verified

- No GitHub Actions, CI, automated tests, or GitHub-hosted testing were run for this branch, in accordance with the project instruction.
- No local Node syntax check, browser run, Docker build, App Server launch, SIWC sign-in, model turn, goal continuation, file operation, or Android/mobile QA has been performed in this turn.
- The strict read boundary is **not certified** until tested against the exact pinned Codex App Server and SIWC runtime. In particular, subscription-authenticated App Server turns have had reported gaps around restricted filesystem reads; see https://github.com/openai/codex/issues/40116. The requested policy fields are configured, but policy intent is not proof of enforcement.
- The file browser's path checks are defense in depth and are not a substitute for the execution sandbox. Concurrent filesystem mutation and host-level sandbox behavior still require adversarial testing.
- Network egress remains enabled for development workflows. This is independent of filesystem policy and can permit exfiltration of workspace content if the agent is manipulated.

### Release gate

Do not deploy against sensitive host data or treat the workspace-only promise as verified until a real App Server turn demonstrates that reads and writes outside `/workspace` fail, including attempts against `/data/codex`, `/data/app`, `/app`, `/tmp`, parent paths, symlinks, and alternate mount paths. Also verify that ordinary workspace commands, package installation, goal continuation, and approvals still work.
