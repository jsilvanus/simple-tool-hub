# toolhub-gateway

An MCP gateway for the Tool Hub: one MCP endpoint for AI clients in front of many managed MCP servers. This package is built in phases of the plan in [docs/mcp-gateway-plan.md](../docs/mcp-gateway-plan.md). Phase 2 adds gateway authentication (`AUTH_MODE=oauth`), phase 3 the downstream client manager, and phase 4 the capability catalogue with pinning, search and describe.

**Status:** `/mcp` serves two discovery tools, `search_capabilities` and `describe_capability`, over the capabilities of the configured downstream servers. Nothing can be invoked yet (phase 5). `AUTH_MODE=none` (default) needs no login; `AUTH_MODE=oauth` requires a Tunnus access token.

## Run

```bash
npm ci
GATEWAY_CONFIG=./gateway.config.js npm start     # http://localhost:3000
npm test && npm run lint && npm run typecheck
```

Copy [gateway.config.example.js](gateway.config.example.js) to `gateway.config.js` to start. The Docker image (`Dockerfile`) runs the same entry point, `node src/server.js`, as user `node`.

## Environment

| Variable | Meaning |
|---|---|
| `GATEWAY_CONFIG` | Path to the server registry file (required). |
| `PORT` | Listen port, default `3000`. |
| `BASE_PATH` | URL prefix, e.g. `/gateway`. Empty for the host root. |
| `AUTH_MODE` | `none` (default, no authentication) or `oauth` (Tunnus bearer tokens). Any other value fails at startup. |
| `OIDC_ISSUER` | Tunnus issuer URL, e.g. `https://tunnus.example`. Required when `AUTH_MODE=oauth`. Compared exactly with the token's `iss`. |
| `GATEWAY_RESOURCE_URL` | Public URL of the `/mcp` endpoint, e.g. `https://tools.example/gateway/mcp`. Required when `AUTH_MODE=oauth`. Its path must be `BASE_PATH` + `/mcp`, and it is the `aud` that tokens must carry. |
| `GATEWAY_GROUPS` | Comma-separated groups; a user must be in at least one. Empty or unset allows any authenticated user. Only used with `AUTH_MODE=oauth`. |
| `METRICS_TOKEN` | Bearer token for `GET /metrics`. Unset means `/metrics` returns 404. |
| `LOG_LEVEL` | Pino level, default `info`. Request bodies and auth headers are never logged. |
| `GATEWAY_ALLOW_INSECURE_DOWNSTREAM` | Set to `true` to allow `http://` downstream URLs, and an `http://` `OIDC_ISSUER` or `GATEWAY_RESOURCE_URL`, only for loopback and private hosts. |
| `GATEWAY_ADMIN_TOKEN` | Bearer token for the admin API used by `gateway-admin` (see [Admin CLI](#admin-cli)). Unset means the admin routes do not exist and answer 404. |
| `GATEWAY_REFRESH_INTERVAL_MS` | Downstream discovery interval in milliseconds, default `600000`, minimum `1000`. |

Routes: `GET /health` returns `{"status":"ok"}`. `GET /metrics` is bearer-gated. `/mcp` is the MCP Streamable HTTP endpoint. `<BASE_PATH>/admin/...` is the admin API (see [Admin CLI](#admin-cli)). With `AUTH_MODE=oauth`, `GET <BASE_PATH>/.well-known/oauth-protected-resource/mcp` serves the RFC 9728 metadata document.

## Authentication (`AUTH_MODE=oauth`)

The gateway is an OAuth protected resource and Tunnus is its authorization server. Every `/mcp` request needs `Authorization: Bearer <access token>`.

- Tokens must be RS256 JWTs signed with a key from the issuer's JWKS (found through `/.well-known/openid-configuration`). An unknown `kid` makes the gateway refetch the JWKS, at most once every 30 seconds. `alg` values other than RS256 are rejected.
- `iss` must equal `OIDC_ISSUER`, `aud` must contain `GATEWAY_RESOURCE_URL`, and `exp`/`nbf` are checked with 60 seconds of clock skew.
- Groups come from the token's `groups` claim. If the token has none, they come from the issuer's userinfo endpoint, cached per token for 60 seconds.
- Failures: a missing or rejected token gets `401` with `WWW-Authenticate: Bearer resource_metadata="..."` (plus `error="invalid_token"` when a token was rejected). A user outside `GATEWAY_GROUPS` gets `403`. An unreachable issuer gets `503`, so an outage is not reported as a rejected token.
- Tool callbacks get the user with `getUser(ctx)` (`gateway/src/auth/index.js`), which returns `{ sub, email, groups }` or `null` when unauthenticated. The MCP SDK forwards `req.auth` to the tool context as `ctx.http.authInfo`.

**Proxy requirement:** the reverse proxy must route `<BASE_PATH>/.well-known/oauth-protected-resource/mcp` to the gateway, alongside `<BASE_PATH>/mcp`. The metadata is served under `BASE_PATH` rather than at the host root, because the gateway cannot serve the host root behind a prefix.

## Configuration reference

`GATEWAY_CONFIG` names an ESM file whose default export is `{ servers: [...] }`. Validation fails fast on unknown keys, duplicate or malformed ids, non-https URLs, and environment variables that are referenced but not set. Secrets are never written in the file; they are referenced by env var name.

Each entry in `servers`:

| Key | Default | Meaning |
|---|---|---|
| `id` | required | Stable id, `^[a-z0-9-]+$`. Used in capability ids later. |
| `title` | required | Display name. |
| `description` | `""` | Short description. |
| `enabled` | `true` | Disabled servers are validated but not contacted. |
| `transport` | required | `{ type: "http", url }`. `stdio` is not supported yet. |
| `groups` | `[]` | Groups allowed to use the server. Empty means every user. |
| `auth` | `{ mode: "none" }` | `none`; `{ mode: "header", name, valueEnv }`; or `{ mode: "client_credentials", tokenUrl \| issuer, clientId, clientSecretEnv, resource?, scope? }`. `user` is not supported yet. |
| `tools` | `{}` | `allow` and `deny` (glob lists on tool names; `*` and `?` only) and `groups` (map of exact tool name to the groups that may use it). |
| `policy` | `{ readOnly: false, allowDestructive: false }` | Hides tools by annotation. |
| `limits` | `{ timeoutMs: 30000, maxResultBytes: 262144 }` | Positive integers. |
| `capabilityProvider` | `false` | Server implements the capability-provider contract (later phase). |
| `trustUpdates` | `false` | Accept changed downstream tool metadata without approval (re-pins it). |
| `requireApproval` | `true` | Tools that appear after the server's first discovery wait for administrator approval. |

## Downstream servers

`src/downstream/` holds the client side of the gateway. `createDownstreamManager({ config, env, logger, fetch, onToolsChanged })` keeps one shared MCP client per enabled server and speaks Streamable HTTP with `versionNegotiation: 'auto'`. It probes with `server/discover` and falls back to `initialize` for 2025-era servers. The negotiated version, and the discover result for 2026-era servers, are kept in memory and reused on reconnect.

- **Discovery** lists tools across every `tools/list` page. Each request is bounded by `limits.timeoutMs`. Tools are sorted by name, and `onToolsChanged(serverId, tools)` fires only when the list actually changes.
- **Refresh** runs every `GATEWAY_REFRESH_INTERVAL_MS` (default 600000, minimum 1000). Failures back off exponentially from 30 s, capped at 10 min.
- **Health** is `ok`, then `degraded` after one failure, then `down` after three consecutive failures. A `down` server keeps its last known tools, but `available` is false and `callTool` refuses it with `DownstreamUnavailableError`. Failures never throw out of the refresh loop.
- **Auth** (`src/downstream/auth.js`): `none`; `header` (the value is read from `valueEnv` at request time); `client_credentials` (token from `tokenUrl`, or OIDC discovery of `issuer`, sent with `client_secret_basic` plus `resource` and `scope`). Tokens are cached until 60 s before expiry, concurrent callers share one fetch, and a 401 drops the cached token. Secrets and tokens are never logged.
- **Logging** records serverId, health and error names only. Tool arguments and results are never logged.

Methods: `start()` (resolves after the first attempt for each enabled server), `stop()`, `discover(id)`, `getStatus(id)`, `listStatus()`, `getTools(id)` (null for an unknown id), `callTool(id, name, args, { signal })`.

## Capability catalogue

`src/catalogue/` turns each downstream tool into a capability record. `server.js` wires `onToolsChanged` into `catalogue.ingest(serverId, tools)`.

- **Id:** `<serverId>.<toolName>`, which must match `[a-z0-9_.-]{1,128}`. Other tools are dropped with a warning.
- **Sanitising:** control, format (bidi overrides, zero-width) and private-use characters are removed from text. The description is capped at 1000 characters, the title at 200. A tool whose input or output schema is over 32 KiB, or that uses the `x-mcp-header` extension, is dropped.
- **Pins (in memory):** `schemaHash` is a SHA-256 over the canonical JSON (sorted keys) of name, title, description, input schema, output schema and annotations. The first sighting pins the hash. A later hash change makes the tool `changed`, and it stays hidden until approved. With `trustUpdates: true` it is re-pinned instead. A tool that appears after the first discovery is `pending` when `requireApproval` is on, and is hidden until approved. Pins are lost on restart until the database arrives in phase 7.
- **Visibility** for a user: the server must be `enabled` and in its `groups` (empty means every user). The tool must pass `tools.deny`, then `tools.allow` if that list is not empty, then its own `tools.groups` entry. With `policy.readOnly`, the tool needs `annotations.readOnlyHint: true`. With `policy.allowDestructive: false`, a tool with `destructiveHint: true` is hidden unless its exact name is in `tools.allow`. Deny always wins. Unauthenticated requests (`AUTH_MODE=none`) count as a user with no groups.
- **Readiness:** `ready`, or `unavailable` while the downstream server is down. Its capabilities stay visible with that readiness.

**Tools on `/mcp`:**

- `search_capabilities({ query, server?, limit? })` returns `{ items: [{ id, title, summary, server, readiness }] }`. Scoring is keyword matching: an id match scores 3, a title match 2 and a description match 1 for each term. Results are ordered by score, then id. `limit` defaults to 20 and is capped at 50.
- `describe_capability({ id })` returns the full record. A hidden tool and an unknown id get the same "Capability not found." error.

## Admin CLI

`gateway-admin` (`src/cli.js`, installed as the `bin` of this package) talks to a running gateway over `<BASE_PATH>/admin`. It reads two environment variables:

- `GATEWAY_URL`: the gateway base URL including `BASE_PATH`, for example `https://tools.example/gateway`.
- `GATEWAY_ADMIN_TOKEN`: the gateway's `GATEWAY_ADMIN_TOKEN`. The gateway compares it in constant time.

| Command | Meaning |
|---|---|
| `gateway-admin servers` | Each server's id, health, tool count and pending approvals. |
| `gateway-admin refresh <server-id>` | Discover that server's tools now, ignoring back-off. |
| `gateway-admin pending-approvals` | Capabilities that are `pending` or `changed`, with their status. |
| `gateway-admin approve <capability-id>` | Re-pin a capability to its current hash, which makes it visible. |

Exit codes: 0 success, 1 gateway or request failure (including a 401 or an unknown id), 2 usage or missing configuration.

The admin API is `GET <BASE_PATH>/admin/servers`, `POST <BASE_PATH>/admin/servers/:id/refresh`, `GET <BASE_PATH>/admin/pending-approvals` and `POST <BASE_PATH>/admin/capabilities/:id/approve`. Each needs `Authorization: Bearer <GATEWAY_ADMIN_TOKEN>`. Without a token the gateway answers 404, and a wrong token gets 401. Put the admin routes behind network access control, because this token can approve tools.

Test fixtures live in `test/fixtures/`. `legacy-server.js` is a hand-written 2025-era server (`initialize`, sessions, cursors, optional bearer check). `stateless-server.js` is a 2026-era server built on `@modelcontextprotocol/server`. Both can be stopped and restarted on the same port.
