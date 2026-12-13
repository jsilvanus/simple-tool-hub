# MCP Gateway — Tool Hub ecosystem extension plan

## Status and intent

Architectural plan and phase plan, revision 2 (2026-12). Nothing here is implemented yet.

Revision 2 keeps the goals and component model of revision 1 and adds what was missing:
the current MCP protocol revision (2026-07-28, stateless), how AI clients authenticate to the
gateway as an OAuth resource server, how the gateway authenticates to downstream servers that
themselves trust Tunnus, defences against untrusted downstream tool metadata, a smaller MVP,
and phases sized for one pull request each.

The existing toolhub application remains the human-facing, server-rendered portal. The **MCP
Gateway** is a separate service for AI clients. The portal may link to gateway guides and the
gateway's account page, but it does not speak MCP.

The goal: an AI client connects to one MCP endpoint and discovers and uses the capabilities its
user is allowed to use, across a managed set of downstream MCP servers, without configuring
every downstream server separately.

## Goals

- One authenticated MCP endpoint for AI clients.
- Connect to many downstream MCP servers (Streamable HTTP first).
- A small, stable AI-facing tool surface (search / describe / invoke), with an optional direct
  mode for small catalogues.
- Route each invocation to the server or provider that owns the capability.
- Authenticate users with Tunnus (OAuth 2.1 / OIDC). No other identity provider is built in.
- Authenticate to downstream servers per server: none, service credential, or per-user
  connected account.
- Keep downstream tokens and secrets inside the gateway; never return them to the AI client.
- Enforce gateway access rules on discovery **and** invocation; the downstream server still
  makes the final decision.
- Administrators register servers; users never do.

## Non-goals for the first release

- Replacing the Tool Hub portal, or adding an admin web UI.
- Forwarding the caller's gateway access token to downstream servers (token passthrough is
  forbidden by the MCP authorization spec and by this plan).
- Semantic/vector search, Code Mode, MCP Apps, file staging, replicas, workflow orchestration.
- Arbitrary recursive provider federation.
- Built-in presets for any particular external identity provider or SaaS. Downstream OAuth is
  generic OAuth 2.0 / OIDC configured by an administrator.

## System boundary

```
Human ── browser ──> Tool Hub portal            (cards, guides, link to gateway account page)
Human ── browser ──> Gateway account page       (Tunnus OIDC session; connect/disconnect accounts)
AI client ── MCP ──> Gateway  /mcp              (Tunnus bearer token, aud = gateway resource URL)
Gateway   ── MCP ──> downstream MCP servers     (no auth | service credential | user's connected account)
Gateway   ── OIDC ─> Tunnus                     (JWKS, userinfo, browser login, refresh tokens)
```

Two separate auth surfaces exist on the gateway and must not be mixed:

1. **MCP endpoint** — an OAuth protected resource. Stateless bearer-token checks only.
2. **Account pages** — a normal OIDC relying party with a browser session cookie, used for
   connecting downstream accounts and for the OAuth callback hand-off.

## Protocol baseline

- Target MCP revision **2026-07-28** (stateless: no `initialize`, no `Mcp-Session-Id`;
  `server/discover`; results carry `resultType`; multi round-trip requests via
  `InputRequiredResult`; URL elicitation through `inputRequired.elicitUrl`).
- Keep serving **2025-11-25** clients and talking to 2025-era downstream servers. Most
  downstream servers in practice still run SDK v1.
- Use the official TypeScript SDK **v2** split packages (`@modelcontextprotocol/server`,
  `@modelcontextprotocol/client`, `@modelcontextprotocol/node`). `createMcpHandler` serves both
  protocol eras; the client uses `versionNegotiation: 'auto'` (probe `server/discover`, fall
  back to `initialize`) and the gateway persists each server's discover result so it does not
  probe on every call.
- Because the gateway is stateless towards the AI client, any cross-round state (for example
  a pending account connection) travels in `requestState`, HMAC-protected with
  `createRequestStateCodec` and a gateway secret. It is integrity-protected, not encrypted, so
  it must not contain secrets.
- Return lists in deterministic order and set `ttlMs` / `cacheScope: "private"` on list results
  (the catalogue varies per user).

Verify the exact SDK API names against the SDK version pinned in phase 1; the SDK moves quickly.

## Main components

### 1. Server registry (admin configuration)

Config file (ESM default export, path from `GATEWAY_CONFIG`), same style as
`toolhub.config.js`. A database-backed registry with an admin API is a later option, not MVP.

Per server:

- `id` (stable, `[a-z0-9-]+`, used in capability ids), `title`, `description`, `enabled`.
- `transport`: `{ type: 'http', url }` (MVP) or `{ type: 'stdio', command, args, env }` (later).
- `groups`: Tunnus groups allowed to see and use the server (empty = every gateway user).
- `auth`: one of
  - `{ mode: 'none' }`
  - `{ mode: 'header', name, valueEnv }` — static service secret read from an env var.
  - `{ mode: 'client_credentials', tokenUrl | issuer, clientId, clientSecretEnv, resource, scope }`
    — service token, cached until shortly before expiry.
  - `{ mode: 'user', provider }` — the user's connected account for `provider` (phase 9+).
- `tools`: optional `allow` / `deny` lists (glob on tool name) and per-tool `groups`.
- `policy`: `readOnly: true` hides tools without `annotations.readOnlyHint`;
  `allowDestructive: false` (default) hides tools with `annotations.destructiveHint: true`
  unless listed in `tools.allow`.
- `limits`: `timeoutMs` (default 30 000), `maxResultBytes` (default 256 KiB).
- `capabilityProvider`: `true` when the server implements the provider contract (phase 11).

Secrets are only ever referenced by env var name. Config validation fails fast on unknown keys,
duplicate ids, a missing env var, or a non-https URL (http allowed only for private hosts when
`GATEWAY_ALLOW_INSECURE_DOWNSTREAM=true`).

### 2. Downstream client manager

- One shared client per server for `none` / `header` / `client_credentials` modes; a per-call
  client (or a small per-user pool) for `user` mode, because the credential differs per user.
- Discover tools (and later resources/prompts if needed) with timeouts and a refresh interval
  (default 10 min, plus on-demand refresh by the admin CLI and on `toolsListChanged` where the
  server supports `subscriptions/listen`).
- Per-server health state (ok / degraded / down) with exponential back-off; a down server's
  capabilities stay in the catalogue marked unavailable rather than vanishing.
- Never log request arguments or results at info level.

### 3. Capability registry and pinning

In-memory catalogue rebuilt from discovery (persisted from phase 7 so restarts do not lose
pins). A capability record:

- `id` = `<serverId>.<toolName>` (provider capabilities: `<serverId>.<providerCapabilityId>`),
  restricted to `[a-z0-9_.-]`, max 128 chars.
- `title`, `description`, `inputSchema`, `outputSchema?`, `annotations`, `serverId`,
  `source` (`tool` | `provider`), `discoveredAt`, `schemaHash`.

**Untrusted metadata.** Downstream names, descriptions and schemas are attacker-controllable
text that ends up in the model's context (tool poisoning). The gateway therefore:

- strips control characters, caps description length (default 1 000 chars) and schema size;
- records a **pin** (`schemaHash` over name + description + schemas + annotations) the first
  time a capability is seen;
- when a pinned capability changes ("rug pull"), marks it `changed` and hides it until an
  administrator approves it (`gateway-admin approve <id>`), unless the server is configured
  `trustUpdates: true`. Newly appearing tools on an already-approved server follow the same
  rule when `requireApproval: true`.

### 4. AI-facing tools

Default (generic) mode exposes three tools:

- `search_capabilities({ query, server?, limit? })` → id, title, one-line description,
  server, readiness. Plain keyword scoring over id, title and description; no embeddings.
- `describe_capability({ id })` → full description, input schema, annotations, readiness,
  connected accounts that could be used.
- `invoke_capability({ id, arguments, account? })` → the downstream result, passed through
  (content, structuredContent, isError) with the size cap applied.

Optional **direct mode** (`exposeTools: 'direct'`, per gateway or per server): the user's
permitted downstream tools are listed as `<serverId>__<toolName>` with their own schemas.
Better tool-selection accuracy for small catalogues; the generic tools stay available.

Invocation rules:

- Re-check gateway permissions on every invoke (never trust that discovery happened).
- Validate `arguments` against `inputSchema` (JSON Schema 2020-12, Ajv) before calling out.
- Pass through progress notifications and cancellation where the SDK allows.
- Translate downstream protocol errors (for example `-32021` missing client capability) into a
  tool error instead of re-throwing them as the gateway's own protocol error.
- Per-user rate limit and concurrency cap (defaults 60 calls/min, 4 concurrent).

### 5. Gateway authentication (AI client → gateway)

The gateway is an OAuth 2.1 protected resource with Tunnus as authorization server:

- Serves RFC 9728 metadata at `/.well-known/oauth-protected-resource<path>` naming the Tunnus
  issuer; unauthenticated `/mcp` requests get `401` with a `WWW-Authenticate` pointing there.
- Verifies RS256 JWT access tokens against Tunnus JWKS: `iss` exact, `aud` equals the
  gateway's resource URL, `exp`/`nbf` with small skew, `alg` RS256 only. The verifier from
  jsilvanus/oidc-tunnel (`src/jwt.js`, `src/issuer.js`) is the reference; copy and adapt,
  no new JWT dependency is needed.
- Reads groups from the token if present, otherwise from Tunnus userinfo, cached per token
  for 60 s (same approach as oidc-tunnel). `GATEWAY_GROUPS` restricts who may use the gateway
  at all.
- AI clients register at Tunnus with Client ID Metadata Documents (the MCP-preferred method;
  DCR is deprecated). Tunnus must allow the gateway's resource URL as a resource indicator
  (`allowed_resources` on the relevant clients, or Tunnus's MCP resource configuration).
  This is deployment configuration, documented in `docs/gateway-tunnus.md` (phase 6).

The identity used everywhere inside the gateway is the Tunnus `sub` (plus `email` for display
only). If Tunnus pseudonymises `sub` per client, the AI-client token and the browser-session
token must resolve to the same gateway user: the gateway's browser client and its resource must
share one pseudonymisation scope. Verify this in phase 7 against Tunnus; if they differ, map
them through a Tunnus-provided stable claim rather than email.

### 6. Account pages and session (browser → gateway)

From phase 7. Separate Tunnus client (confidential, code flow + PKCE), signed session cookie,
pages: "Connected accounts" list, connect, reconnect, disconnect, and the OAuth callback.
Reuse toolhub's `src/auth/` pattern. Back-channel logout endpoint (`backchannel_logout_uri`,
OpenID Connect Back-Channel Logout 1.0): on a valid logout token for a `sub`, drop that
user's browser sessions and cached group lookups. Revoking the gateway grant in Tunnus does
**not** delete connected accounts automatically; it marks them `suspended` until the user
signs in again (deleting would surprise users; never using them while suspended is enough).

### 7. Connected accounts (gateway user → downstream provider)

Unchanged in intent from revision 1, made concrete:

- `providers` config: `id`, `title`, `issuer` (OIDC/RFC 8414 discovery) or explicit
  `authorizationEndpoint` / `tokenEndpoint`, `clientId`, `clientSecretEnv`, `scopes`,
  `resource?` (RFC 8707), `accountLabelClaim?`.
- Authorization code + PKCE; `state` bound to gateway user, browser session and provider;
  validate `iss` in the authorization response when present (RFC 9207).
- Tokens encrypted at rest with AES-256-GCM. Key ring from env
  (`GATEWAY_TOKEN_KEYS=kid1:base64,kid2:base64`, first = active); ciphertext stores `kid`;
  AAD = `userSub|providerId|accountId` so a row cannot be swapped to another user.
  `gateway-admin rekey` re-encrypts under the active key.
- Refresh on demand with a per-account lock; on `invalid_grant` mark
  `reauthorization_required`.
- Multiple accounts per provider; a user may mark one as default. With several accounts and
  no default, invocation needs an explicit `account` argument.
- Disconnect deletes tokens and calls the provider's revocation endpoint when it has one.

### 8. Readiness and the OAuth hand-off

Readiness per capability for the current user: `ready`, `connect_account`, `select_account`,
`unavailable` (not offered, not entitled, or server down). Missing credentials are never
reported as "not authorised".

When an invoke needs a connection that does not exist:

1. The gateway creates a pending-connection record (single use, 10 min TTL) bound to the
   user and provider, and builds a connect URL on the gateway account page.
2. **2026-07-28 clients**: return `inputRequired` with a URL elicitation for that link and put
   the pending id in signed `requestState`. When the client retries, the gateway checks the
   record and proceeds or asks again.
   **2025-11-25 clients**: the SDK legacy shim maps the same handler to URL elicitation / the
   `-32042` error where the client declared URL elicitation support.
   **Clients without URL elicitation**: return an ordinary tool result (`isError: false`) with
   `status: "connect_account"` and the link, so the model can show it to the user.
3. The user opens the link, signs in to the gateway with Tunnus if needed (the link alone is
   not authority: the browser session's `sub` must equal the pending record's `sub`), completes
   the provider flow, and the gateway stores the connection.

### 9. Tunnus as a downstream provider (servers that trust Tunnus)

Several downstream MCP servers are themselves Tunnus-protected resources (directly, or behind
oidc-tunnel). They need a Tunnus access token with `aud` = **their** resource URL; the
gateway's own token (`aud` = gateway) must not be forwarded.

Recommended approach, no Tunnus code change: treat Tunnus as a connected-account provider
(`auth: { mode: 'user', provider: 'tunnus' }`). The first time a user needs any such server,
the hand-off above runs a Tunnus authorization with `offline_access` and `resource` set to
each Tunnus-protected downstream URL. The gateway then uses the refresh token with a
`resource` parameter to mint a short-lived token per downstream. Because the user is already
signed in to Tunnus, this is normally a single consent click.

This depends on Tunnus/oidc-provider issuing per-resource access tokens on the refresh grant
for resources granted at authorisation time. Phase 10 starts with a spike that proves it
against a real Tunnus; if it fails, the fallback is RFC 8693 token exchange added to Tunnus
(a separate Tunnus plan), and until then those servers use `client_credentials` where the
downstream accepts a service identity.

### 10. Capability-provider contract (nested discovery)

As revision 1: a provider server advertises higher-level capabilities (for example a
deterministic web-action provider exposing "check loans", "renew loans") through a declared,
versioned contract. One level of nesting only; ids and routes leave room for more.

Proposed shape (to be specified in full before phase 11, as `docs/capability-provider-v1.md`):

- Declaration in `server/discover` / initialize result: `capabilities.extensions`
  entry `"org.example.capability-provider": { "version": 1 }` (final name chosen then).
- Three ordinary MCP tools with reserved names: `cp_list({ cursor? })`,
  `cp_describe({ id })`, `cp_invoke({ id, arguments })`. Using plain tools keeps the contract
  usable by any MCP server built with any SDK.
- `cp_list` returns `{ items: [{ id, title, description, inputSchema, annotations,
  requiresAccount? }], nextCursor? }`; the gateway pins these exactly like tools.
- The provider revalidates access and prerequisites on every `cp_invoke`.

### 11. Audit and privacy

- Audit event per invoke and per account lifecycle change: time, `sub`, capability id,
  server, account id (not label), outcome, duration, error class. **No arguments or results.**
- Stdout JSON in the MVP; a table from phase 7 with retention (default 90 days,
  `AUDIT_RETENTION_DAYS`) and a daily purge.
- Pending connections purged after expiry; disconnected accounts deleted immediately;
  catalogue cache holds no personal data.
- Never log tokens, codes, `requestState`, cookies or provider responses.
- Data held about a user: `sub`, email, provider account labels, audit rows. Document this in
  the README so deployments can write their privacy notice.

### 12. Tunnus account-page integration and portal links

Unchanged from revision 1 and kept last: Tunnus may show "connected services" under the
gateway grant as a metadata-only projection (see the Tunnus proposal
`docs/connected-integrations.md` in jsilvanus/tunnus). It needs a new Tunnus API; that work is
planned in the Tunnus repo, not here. The gateway side only reports metadata, authenticated as
its own client and bound to the user's verified subject. The portal side is a guide page and a
card linking to the gateway account page, which needs no portal code.

## Code layout and stack

- Lives in this repository as `gateway/`, its own npm package (`toolhub-gateway`), own
  `Dockerfile` and image, own CI job. No code shared with the portal at runtime; copying small
  helpers (session cookie, base-path handling) is fine.
- Node 24, ESM, JavaScript with JSDoc types checked by `tsc --noEmit`, `node:test`, ESLint —
  the same toolchain as the portal (revision 1 said TypeScript; JSDoc keeps one toolchain).
- Express 5 + `@modelcontextprotocol/node` `toNodeHandler`. PostgreSQL (`pg`, plain SQL
  migrations) from phase 7; no database before that. Ajv for schema validation.
  `openid-client` for the browser login and provider OAuth.
- `BASE_PATH` support as in the portal (works behind a proxy that does not strip prefixes).
- CLI `gateway-admin` (same image): `servers`, `refresh <server>`, `pending-approvals`,
  `approve <capability>`, `rekey`, `purge`.
- Container image runs under Docker or Podman without Docker-specific behaviour.

## Risks

| Risk | Mitigation |
|---|---|
| Tool poisoning / rug pulls from downstream metadata | Sanitising, size caps, pins, admin approval on change |
| Confused deputy (token for one server used on another) | No passthrough; per-downstream `aud`; resource indicators |
| User-bound OAuth state hijack via a leaked connect link | Link requires the same `sub` in the browser session; single use; short TTL |
| Destructive tools reachable by a model | `allowDestructive: false` default; admin allow-list |
| Meta-tool indirection lowers model accuracy | Direct mode option; keep descriptions good |
| SDK v2 / 2026 spec churn; 2025-era downstream servers | Pin SDK minor; auto version negotiation; fixture servers for both eras in tests |
| Large results flood the model context | `maxResultBytes` with truncation notice |
| Per-user downstream connections cost | Short-lived per-call clients; stateless 2026 servers make this cheap |
| Refresh-with-resource behaviour of Tunnus unproven | Spike first in phase 10; fallback documented |
| Encryption key loss = all connections lost | Documented key backup; users can reconnect; rekey tool |

## Phases

Each phase is one pull request, sized for one Haiku implementation thread, with its own tests.
Phases 1–6 are the MVP: a working gateway for downstream servers that need no per-user
credentials. A phase may start only when the previous one in its chain has merged.

| # | Phase | Depends on |
|---|---|---|
| 1 | Scaffold `gateway/` package | – |
| 2 | Gateway authentication (resource server) | 1 |
| 3 | Downstream HTTP client manager and service auth | 1 |
| 4 | Capability catalogue, pinning, search and describe | 3 |
| 5 | Invoke, policy, limits, audit log | 2, 4 |
| 6 | Packaging, Tunnus guide and live end-to-end test | 5 |
| 7 | Database, browser sign-in, back-channel logout, audit table | 6 |
| 8 | Connected accounts | 7 |
| 9 | Readiness and OAuth hand-off | 8 |
| 10 | Tunnus as downstream provider (spike first) | 9 |
| 11 | Capability-provider contract v1 | 5 (spec by the planning model first) |
| 12 | Direct tool mode and list-change subscriptions | 5 |
| 13 | STDIO downstream transport | 3 |
| 14 | Tunnus connected-services reporting and portal guide | 9, Tunnus API |

### Phase 1 — Scaffold
`gateway/` package, config loader + validation (component 1 schema, no `user` mode yet),
Express app with `BASE_PATH`, `/health`, bearer-gated `/metrics`, Pino, Dockerfile, CI job for
`gateway/`. An `/mcp` route serving an empty tool list with `AUTH_MODE=none`.
Done when: config validation tests, health/metrics tests, CI green.

### Phase 2 — Gateway authentication
RFC 9728 metadata, 401 challenge, JWT verification (adapted from oidc-tunnel), groups from
token or cached userinfo, `GATEWAY_GROUPS`, `AUTH_MODE=oauth`. Request context `{ sub, email,
groups }` available to MCP handlers.
Done when: tests with a local fake issuer cover wrong `aud`/`iss`, expired, `alg` other than
RS256, unknown `kid` with JWKS refresh, group denial.

### Phase 3 — Downstream client manager
SDK v2 client over Streamable HTTP with `versionNegotiation: 'auto'`, persisted discover
result per server, `none` / `header` / `client_credentials` auth, timeouts, refresh interval,
health and back-off. Two fixture MCP servers in `gateway/test/fixtures/` (one 2025-era via SDK
v1-style `initialize`, one 2026-era).
Done when: discovery from both fixtures, auth header and token caching tests, a down server
reported without crashing.

### Phase 4 — Catalogue, pinning, search, describe
Capability records, sanitising, pins and change detection (in memory), `search_capabilities`
and `describe_capability` with per-user filtering (server groups, per-tool groups, allow/deny,
annotation policy). `gateway-admin servers | refresh | pending-approvals | approve`.
Done when: tests for filtering, sanitising, changed-tool hiding and approval.

### Phase 5 — Invoke
`invoke_capability` with permission re-check, Ajv validation, routing, timeouts, result size
cap, error translation, progress/cancel passthrough, per-user rate and concurrency limits,
audit events to stdout.
Done when: end-to-end tests through the gateway to both fixtures, including a denied invoke
of a hidden tool by id.

### Phase 6 — Packaging and live test
Example compose with Traefik labels (placeholders), README (config reference, env vars,
data held), `docs/gateway-tunnus.md` (client and resource settings at Tunnus), a CI workflow
that runs the gateway against a real Tunnus container like `tunnus-e2e.yml` does for the
portal: CIMD client → token with `resource` = gateway → `search_capabilities` → invoke.
Image publish workflow.
Done when: e2e workflow green; image published from main.

### Phase 7 — Database and browser session
PostgreSQL, migrations runner, tables for pins, audit, sessions-independent user records.
Browser OIDC login (separate Tunnus client), signed cookie, account page shell, back-channel
logout endpoint, audit table + purge job. Pins move from memory to the database.
Done when: migration tests, login/logout tests with fake issuer, back-channel token
validation tests (signature, `aud`, `events` claim, replay by `jti`).

### Phase 8 — Connected accounts
Provider config, authorization code + PKCE, callback, encrypted token storage with key ring and
AAD, refresh with lock, multiple accounts and default, disconnect with revocation,
`gateway-admin rekey`. Account page lists and manages connections.
Done when: tests for state binding (wrong user / wrong session rejected), encryption
round-trip and AAD mismatch, refresh failure → `reauthorization_required`, rekey.

### Phase 9 — Readiness and hand-off
Readiness in search/describe, `auth: { mode: 'user' }` wired into invoke, pending-connection
records, `inputRequired` URL elicitation with signed `requestState`, legacy-client fallback,
plain-result fallback, `account` argument and `select_account`.
Done when: tests for all three client types and for a connect link opened by another user.

### Phase 10 — Tunnus as downstream provider
First a spike (script + short report in `docs/`) proving refresh-token-with-`resource` against
a real Tunnus; then the `tunnus` provider preset-free configuration (it is just a provider
with `issuer` and multiple `resource` values) and e2e coverage with a fixture server protected
by oidc-tunnel. If the spike fails, stop and report; the fallback is a Tunnus plan.

### Phase 11 — Capability-provider contract v1
Planning model writes `docs/capability-provider-v1.md` first. Then: detection, `cp_list`
paging and pinning, describe/invoke routing, readiness via `requiresAccount`, a fixture
provider and a nested-discovery e2e test.

### Phase 12 — Direct mode and subscriptions
`exposeTools: 'direct'` per gateway or server, namespaced tools, `toolsListChanged` towards the
AI client when the user's visible set changes, downstream `subscriptions/listen` to trigger
refresh.

### Phase 13 — STDIO transport
Admin-configured commands only (from config, never from users), no shell, explicit env
allow-list, process supervision and restart back-off. Optional; build only when a real stdio
server is needed.

### Phase 14 — Connected-services reporting and portal guide
After the Tunnus connected-integrations API exists: authenticated metadata reports on
connect/disconnect/reauth, reconciliation on login. Portal: guide page "Connecting an AI
client" and a card linking to the gateway account page (config only).

## Open decisions

1. Capability-provider extension name and final wire schema (before phase 11).
2. Whether direct mode becomes the default once real catalogue sizes are known.
3. Whether a database-backed registry with an admin API is wanted after phase 7.
4. Token-exchange (RFC 8693) in Tunnus, only if the phase 10 spike fails.
5. Audit retention default (90 days proposed).

## Architectural principles

- One gateway endpoint for the AI client; many managed servers behind it.
- Small, stable AI-facing interface; direct mode only as an option.
- Downstream metadata is untrusted input.
- Discovery is catalogue information, never authorisation.
- Tunnus authenticates the user; downstream credentials are separate and stay in the gateway.
- No token passthrough. Every downstream token has that downstream as its audience.
- Keep the Tool Hub portal lightweight and human-facing.
