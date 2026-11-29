# Contributing

Thanks for helping improve DeltaCodex.

1. Keep the product a Codex chat interface. Do not turn it into a generic agent orchestration dashboard or an IDE.
2. Preserve mobile-first behavior and accessible touch targets.
3. Never add persistent storage for provider credentials, device codes, pairing secrets, or OAuth state.
4. Never request provider passwords or session cookies.
5. Do not log authorization headers, OAuth callbacks, access tokens, refresh tokens, or request bodies from token-transfer endpoints.
6. Keep Codex App Server on local stdio. Do not expose its listener publicly.
7. Add tests for security-sensitive changes and run `npm run check && npm test`.
8. Document any behavior that depends on preview APIs or provider terms.

Open a focused pull request with a short explanation, tests performed, and any remaining live-integration limitations.
