# Security Policy

## Supported release

Security fixes target the latest release on the `main` branch. Older releases may not receive fixes.

## Reporting a vulnerability

Do not open a public issue for an exploitable vulnerability. Use GitHub's private vulnerability reporting feature for this repository. Include affected version, reproduction steps, impact, and any relevant logs with secrets removed.

Never send ChatGPT tokens, GitHub tokens, pairing codes, workspace access keys, private repository contents, or unredacted server environment data in a report.

## Security invariants

- Provider credentials are process-memory-only and are never written by DeltaCodex to files, databases, browser storage, Git config, or backups.
- ChatGPT sign-in uses SIWC authorization and independent ID/access token validation.
- OAuth callback state, nonce, and PKCE are checked by the local helper.
- Remote token import requires a one-time high-entropy pairing secret over HTTPS.
- GitHub OAuth uses Device Flow; passwords and client secrets are never requested. Its OAuth grant must be revoked from GitHub Settings → Applications; this app does not hold a client secret needed for remote revocation.
- The Codex App Server is kept on local stdio, not exposed as a public WebSocket service.
- Shell-tool subprocesses use a core-only environment policy; `*TOKEN*`, `*KEY*`, and `*SECRET*` variables are excluded from their environment.
- GitHub credentials are delivered through a loopback-only broker to Git's HTTPS credential helper, not through the Codex process environment. This is delegated repository authority, not isolation from malicious code already running in the trusted container.

A host administrator can still inspect process memory, access the server, or control the VM. Do not run this project on infrastructure you do not trust.
