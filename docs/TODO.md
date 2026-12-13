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

This is a plan for a separate gateway service in the Tool Hub ecosystem, not a task to turn the existing portal into an MCP server. See [docs/mcp-gateway-plan.md](mcp-gateway-plan.md) for architecture, rationale, security requirements and stage descriptions.

### Stage 0: protocol and threat model
- [ ] Specify and version the capability-provider discovery/description/execution contract.
- [ ] Define stable capability identifiers and source-provider routing metadata.
- [ ] Specify user-bound OAuth browser hand-off, callback and retry semantics.
- [ ] Define provider-token encryption, key management and rotation.
- [ ] Define gateway group permissions and per-capability authorization checks.
- [ ] Define audit events, retention and sensitive-data exclusions.

### Stage 1: gateway foundation
- [ ] Create a separate MCP Gateway service and deployment.
- [ ] Implement Tunnus OIDC authentication for gateway users.
- [ ] Implement administrator-managed downstream server registry.
- [ ] Implement downstream MCP client manager (STDIO and Streamable HTTP).
- [ ] Discover ordinary downstream MCP tools and input schemas.
- [ ] Add health checks, structured logs and basic metrics.

### Stage 2: generic discovery and routing
- [ ] Implement persistent capability registry.
- [ ] Implement generic capability search.
- [ ] Implement capability description and schema retrieval.
- [ ] Implement schema-validated generic invocation.
- [ ] Route invocations to the owning downstream MCP server.
- [ ] Enforce gateway permissions on both discovery and invocation.
- [ ] Add fixture-server integration tests.

### Stage 3: connected accounts
- [ ] Implement per-gateway-user provider account records.
- [ ] Implement downstream provider OAuth flows and secure callbacks.
- [ ] Encrypt and store provider tokens; implement refresh and expiry handling.
- [ ] Support multiple accounts per provider and explicit account selection.
- [ ] Implement connect, reauthorize and disconnect lifecycle.
- [ ] Implement a human-facing browser account-management / authorization hand-off.

### Stage 4: capability providers
- [ ] Implement the versioned capability-provider contract.
- [ ] Discover and cache provider-owned capabilities.
- [ ] Preserve provider ownership and route descriptions/invocations to the provider.
- [ ] Include connected-account readiness in user-specific discovery.
- [ ] Revalidate authorization and prerequisites at execution time.
- [ ] Add fixture-provider and nested-discovery end-to-end tests.

### Stage 5: Tunnus and portal integration
- [ ] Review the Tunnus connected-integrations proposal and agree the metadata contract.
- [ ] Implement authenticated gateway-to-Tunnus connection-state reporting if required.
- [ ] Ensure Tunnus stores metadata only, never provider OAuth tokens.
- [ ] Add Tool Hub guide/link entries for gateway access and account management.
- [ ] Keep portal deployment and gateway deployment independently configurable.

### Later / explicitly deferred
- [ ] Dedicated group-specific MCP endpoints or curated tool sets.
- [ ] Semantic search / vector retrieval (only if catalogue scale warrants it).
- [ ] Deeper recursive provider nesting.
- [ ] Code Mode, MCP Apps, file staging and advanced workflow orchestration.
- [ ] Replicas / high availability and advanced observability.
