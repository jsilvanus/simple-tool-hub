# TODO

## Phase 1: foundation
- [x] Package scaffolding (ESM, scripts, ESLint, `tsc --noEmit`)
- [x] Config loader and validation (`TOOLHUB_CONFIG`, env overrides)
- [x] Registry: sections order, empty sections hidden, link building
- [x] Landing page (server-rendered, accessible cards, small CSS)
- [x] `BASE_PATH` support everywhere
- [x] `/health`
- [x] Tests

## Phase 2: auth
- [x] Signed session cookie
- [x] OIDC login, callback, logout (PKCE)
- [x] Group filtering of tools
- [x] `/auth/check` forward-auth endpoint
- [x] Tests

## Phase 3: guides and video
- [x] Markdown guides with front matter, safe rendering
- [x] Storage drivers: local (Range) and S3 (presigned URL)
- [x] Video route with group check, poster, captions
- [x] Group filtering of guides
- [x] Tests

## Phase 4: ops and packaging
- [x] `/metrics` gated by `METRICS_BEARER_TOKEN`
- [x] Pino logging
- [x] Dockerfile, example `docker-compose.yml` with Traefik labels
- [x] README (config reference, env vars, deploy, adding tools/guides/videos)

## Phase 5: module contract
- [x] JSDoc types for `manifest` / `createRouter(ctx)`
- [x] Module mounting under `{basePath}/<slug>/`
- [x] Example module
- [x] `manifestUrl` periodic overlay (title/description)

## Later
- [ ] Per-group instances inside tools
- [ ] Runtime plugin loading (if ever needed)

## Tunnus relying party
- [x] `OIDC_CLIENT_AUTH` (post | basic)
- [x] Public `/auth/signed-out` page for post-logout redirect
- [x] Real sign-in verified against Tunnus (see docs/tunnus.md)


## Proposed MCP Gateway extension

A separate gateway service in this repository (`gateway/`), not a change to the portal. Architecture, risks and phase scopes: [docs/mcp-gateway-plan.md](mcp-gateway-plan.md). One pull request per phase. Phases 1–6 are the MVP.

- [ ] 1. Scaffold `gateway/` package (config, health, metrics, Dockerfile, CI)
- [ ] 2. Gateway authentication: RFC 9728 metadata, Tunnus JWT verification, groups
- [ ] 3. Downstream Streamable HTTP client manager; none / header / client_credentials auth
- [ ] 4. Capability catalogue, metadata sanitising and pinning, search and describe
- [ ] 5. Invoke: permission re-check, schema validation, limits, audit log
- [ ] 6. Packaging, Tunnus guide, live end-to-end test, image publish
- [ ] 7. PostgreSQL, browser sign-in, back-channel logout, audit table
- [ ] 8. Connected accounts: provider OAuth, encrypted tokens, account page
- [ ] 9. Readiness and OAuth hand-off (URL elicitation, fallbacks, account selection)
- [ ] 10. Tunnus as downstream provider (spike first)
- [ ] 11. Capability-provider contract v1 (spec first)
- [ ] 12. Direct tool mode and list-change subscriptions
- [ ] 13. STDIO downstream transport (only when needed)
- [ ] 14. Tunnus connected-services reporting and portal guide (needs Tunnus API)
