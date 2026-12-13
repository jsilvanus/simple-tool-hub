# toolhub-gateway

An MCP gateway for the Tool Hub: one MCP endpoint for AI clients in front of many managed MCP servers. This package is built in phases of the plan in [docs/mcp-gateway-plan.md](../docs/mcp-gateway-plan.md). It has gateway authentication (`AUTH_MODE=oauth`), the downstream client manager, the capability catalogue with pinning, search and describe, and `invoke_capability` with policy, limits and audit.

**Status:** `/mcp` serves `search_capabilities`, `describe_capability` and `invoke_capability` over the downstream servers in the registry. `AUTH_MODE=none` (default) needs no login; `AUTH_MODE=oauth` requires a Tunnus access token. The image is built from `Dockerfile` by the `gateway-image` workflow, and `gateway-e2e` runs the gateway against a real Tunnus. Tunnus setup is in [docs/gateway-tunnus.md](../docs/gateway-tunnus.md), and an example Traefik deployment is in [docker-compose.example.yml](docker-compose.example.yml).

## Run

```bash
npm ci
GATEWAY_CONFIG=./gateway.config.js npm start     # http://localhost:3000
npm test && npm run lint && npm run typecheck
```

Copy [gateway.config.example.js](gateway.config.example.js) to `gateway.config.js` to start. The Docker image (`Dockerfile`) runs the same entry point, `node src/server.js`, as user `node`.

`npm test` runs the unit and integration tests in `test/*.test.js`. The live test in `test/e2e/` is not part of `npm test`: it needs a running Tunnus (see [Live test](#live-test)).

```bash
docker build -t toolhub-gateway .                      # from gateway/
docker run --rm -p 3000:3000 -v "$PWD/gateway.config.js:/config/gateway.config.js:ro" \
  -e GATEWAY_CONFIG=/config/gateway.config.js toolhub-gateway
```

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
| `GATEWAY_RATE_LIMIT_PER_MIN` | Calls to `invoke_capability` per user in any sliding minute, default `60`, positive integer. Counted per `sub` (`anonymous` when `AUTH_MODE=none`). |
| `GATEWAY_MAX_CONCURRENT` | `invoke_capability` calls one user may have in flight at once, default `4`, positive integer. |

Two more variables belong to the CLI, not the server: `GATEWAY_URL` and `GATEWAY_ADMIN_TOKEN` (see [Admin CLI](#admin-cli)). Downstream secrets are never set here. A server's `auth` names the variable that holds its secret (`valueEnv`, `clientSecretEnv`), and the variable must be set or startup fails.

Routes: `GET /health` returns `{"status":"ok"}`. `GET /metrics` is bearer-gated. `/mcp` is the MCP Streamable HTTP endpoint. `<BASE_PATH>/admin/...` is the admin API (see [Admin CLI](#admin-cli)). With `AUTH_MODE=oauth`, `GET <BASE_PATH>/.well-known/oauth-protected-resource/mcp` serves the RFC 9728 metadata document.

### Proxy note: where the metadata document lives

The gateway serves the protected-resource metadata under `BASE_PATH`, not at the host root. For `BASE_PATH=/gateway` and `GATEWAY_RESOURCE_URL=https://gateway.example.org/gateway/mcp` that is:

```
https://gateway.example.org/gateway/.well-known/oauth-protected-resource/mcp
```

It is not at `https://gateway.example.org/.well-known/oauth-protected-resource/gateway/mcp`, which is where RFC 9728 places it for a prefixed resource. The gateway cannot serve the host root behind a prefix. Every `401` from `/mcp` carries `WWW-Authenticate: Bearer resource_metadata="..."` with the real URL, and MCP clients follow that parameter, so the path above is what they use.

The proxy must therefore route both `<BASE_PATH>/mcp` and `<BASE_PATH>/.well-known/oauth-protected-resource` to the gateway, without stripping the prefix. Serving the metadata at the RFC 9728 host-root path would need a rewrite rule that maps it onto `<BASE_PATH>/.well-known/...`. The gateway does not require it.

## Authentication (`AUTH_MODE=oauth`)

The gateway is an OAuth protected resource and Tunnus is its authorization server. Every `/mcp` request needs `Authorization: Bearer <access token>`.

- Tokens must be RS256 JWTs signed with a key from the issuer's JWKS (found through `/.well-known/openid-configuration`). An unknown `kid` makes the gateway refetch the JWKS, at most once every 30 seconds. `alg` values other than RS256 are rejected.
- `iss` must equal `OIDC_ISSUER`, `aud` must contain `GATEWAY_RESOURCE_URL`, and `exp`/`nbf` are checked with 60 seconds of clock skew.
- Groups come from the token's `groups` claim. If the token has none, they come from the issuer's userinfo endpoint, cached per token for 60 seconds.
- Failures: a missing or rejected token gets `401` with `WWW-Authenticate: Bearer resource_metadata="..."` (plus `error="invalid_token"` when a token was rejected). A user outside `GATEWAY_GROUPS` gets `403`. An unreachable issuer gets `503`, so an outage is not reported as a rejected token.
- Tool callbacks get the user with `getUser(ctx)` (`gateway/src/auth/index.js`), which returns `{ sub, email, groups }` or `null` when unauthenticated. The MCP SDK forwards `req.auth` to the tool context as `ctx.http.authInfo`.

**Proxy requirement:** the reverse proxy must route `<BASE_PATH>/.well-known/oauth-protected-resource/mcp` to the gateway, alongside `<BASE_PATH>/mcp`. The metadata is served under `BASE_PATH` rather than at the host root, because the gateway cannot serve the host root behind a prefix.

## Configuration reference

`GATEWAY_CONFIG` names an ESM file whose default export is `{ servers: [...], exposeTools? }`. Unknown keys at any level are an error. Validation fails at startup on duplicate or malformed ids, non-https URLs (except the insecure case below), credentials in URLs, unsupported transports and modes, and environment variables that are referenced but not set. Secrets are never written in the file; they are referenced by env var name.

Top level: `servers`, and `exposeTools` (`"generic"` default or `"direct"`; see [Direct mode](#direct-mode)).

Each entry in `servers`:

| Key | Type | Default | Meaning |
|---|---|---|---|
| `id` | string | required | Stable id, `^[a-z0-9-]+$`. Starts every capability id on this server (`<id>.<tool>`). Must be unique. |
| `title` | string | required | Display name. |
| `description` | string | `""` | Short description. |
| `enabled` | boolean | `true` | A disabled server is validated but not contacted. |
| `transport` | object | required | `{ "type": "http", "url": "<url>" }`. `stdio` is not supported yet. The URL is https, or `http` for loopback and private hosts when `GATEWAY_ALLOW_INSECURE_DOWNSTREAM=true`. No credentials in the URL. |
| `groups` | string[] | `[]` | Tunnus groups allowed to see and use the server. Empty means every user. |
| `auth` | object | `{ "mode": "none" }` | One of the modes below. `user` is not supported yet. |
| `tools` | object | `{}` | `allow`, `deny`: glob lists on tool names (`*` and `?` only). `groups`: map of exact tool name to the groups that may use it. Deny always wins. A non-empty `allow` hides every tool not listed. |
| `policy` | object | `{ "readOnly": false, "allowDestructive": false }` | `readOnly: true` hides tools without `annotations.readOnlyHint: true`. `allowDestructive: false` hides tools with `annotations.destructiveHint: true` unless their exact name is in `tools.allow`. |
| `limits` | object | `{ "timeoutMs": 30000, "maxResultBytes": 262144 }` | Positive integers. `timeoutMs` is the call deadline. `maxResultBytes` caps a result's JSON (see [Invoke](#invoke)). |
| `capabilityProvider` | boolean | `false` | Server implements the capability-provider contract (see below). |
| `trustUpdates` | boolean | `false` | Accept changed downstream tool metadata without approval (the new hash is pinned). |
| `requireApproval` | boolean | `true` | Tools that appear after the server's first discovery wait for administrator approval. |
| `exposeTools` | string | inherits top level | `"generic"` or `"direct"`, overriding the gateway default for this server. |

`auth` modes:

| Mode | Fields | Meaning |
|---|---|---|
| `none` | none | No credentials sent. |
| `header` | `name` (header name), `valueEnv` (env var name) | Sends `<name>: <value of valueEnv>` on every request. The value is read at request time. |
| `client_credentials` | `clientId`, `clientSecretEnv`, exactly one of `tokenUrl` or `issuer`, optional `resource`, optional `scope` | OAuth client credentials. `issuer` is discovered through `/.well-known/openid-configuration`. Tokens are cached until 60 s before expiry. |

Example:

```js
export default {
  servers: [
    {
      id: 'docs',
      title: 'Documentation search',
      enabled: true,
      transport: { type: 'http', url: 'https://mcp.example.org/mcp' },
      groups: ['staff'],
      auth: { mode: 'header', name: 'X-Api-Key', valueEnv: 'DOCS_API_KEY' },
      tools: { allow: ['search_*'], deny: [], groups: { search_private: ['admins'] } },
      policy: { readOnly: true, allowDestructive: false },
      limits: { timeoutMs: 20000, maxResultBytes: 131072 },
      requireApproval: true,
    },
  ],
};
```

A copy of the full shape is in [gateway.config.example.js](gateway.config.example.js).

## Live test

`test/e2e/run.js` runs the gateway (`src/server.js`, `AUTH_MODE=oauth`) against a Tunnus instance on `http://127.0.0.1:4000/id`, with a stateless fixture downstream server. It signs in as the seeded client in `test/e2e/clients.json` and checks that:

- a token whose `resource` is the gateway's `/mcp` URL and whose `aud` matches it reaches `search_capabilities` and `invoke_capability` (the fixture's `fixture.sum` returns `5` for `2` and `3`);
- a token for another resource the same client may use gets `401` with `error="invalid_token"`;
- a request without a token gets `401`;
- the access token never appears in the gateway log.

Run it locally with Docker and Postgres as in `.github/workflows/gateway-e2e.yml`, from `gateway/`:

```bash
TUNNUS_ORIGIN=http://127.0.0.1:4000 TUNNUS_LOGS_CMD="docker logs tunnus 2>&1" node test/e2e/run.js
```

`gateway/test/e2e/gateway.e2e.config.js` is the registry it uses. The Tunnus side is described in [docs/gateway-tunnus.md](../docs/gateway-tunnus.md). The live test uses a seeded client, not a Client ID Metadata Document: Tunnus fetches those over https from a public host, which a loopback test instance cannot provide.

## Downstream servers

`src/downstream/` holds the client side of the gateway. `createDownstreamManager({ config, env, logger, fetch, onToolsChanged })` keeps one shared MCP client per enabled server and speaks Streamable HTTP with `versionNegotiation: 'auto'`. It probes with `server/discover` and falls back to `initialize` for 2025-era servers. The negotiated version, and the discover result for 2026-era servers, are kept in memory and reused on reconnect.

- **Discovery** lists tools across every `tools/list` page. Each request is bounded by `limits.timeoutMs`. Tools are sorted by name, and `onToolsChanged(serverId, tools)` fires only when the list actually changes.
- **Refresh** runs every `GATEWAY_REFRESH_INTERVAL_MS` (default 600000, minimum 1000). Failures back off exponentially from 30 s, capped at 10 min.
- **Change notices:** every server's `tools/list_changed` triggers a re-discovery, debounced by 2 s (`listChangedDebounceMs` in the manager, 2000 by default). The SDK client delivers the notice over `subscriptions/listen` for 2026-era servers and over the standalone stream for 2025-era ones, and only when the server advertises `tools.listChanged`. For a capability provider the re-discovery also refreshes its `cp_list` items.
- **Health** is `ok`, then `degraded` after one failure, then `down` after three consecutive failures. A `down` server keeps its last known tools, but `available` is false and `callTool` refuses it with `DownstreamUnavailableError`. A `degraded` server whose session was dropped gets one lazy reconnect when `callTool` is called, shared with any concurrent caller; if that fails the call is refused the same way. Failures never throw out of the refresh loop.
- **Auth** (`src/downstream/auth.js`): `none`; `header` (the value is read from `valueEnv` at request time); `client_credentials` (token from `tokenUrl`, or OIDC discovery of `issuer`, sent with `client_secret_basic` plus `resource` and `scope`). Tokens are cached until 60 s before expiry, concurrent callers share one fetch, and a 401 drops the cached token. Secrets and tokens are never logged.
- **Logging** records serverId, health and error names only. Tool arguments and results are never logged.

Methods: `start()` (resolves after the first attempt for each enabled server), `stop()`, `discover(id)`, `getStatus(id)`, `listStatus()`, `getTools(id)` (null for an unknown id), `callTool(id, name, args, { signal, onprogress })`. `onprogress` receives the downstream's progress notifications for that call.

## Capability catalogue

`src/catalogue/` turns each downstream tool into a capability record. `server.js` wires `onToolsChanged` into `catalogue.ingest(serverId, tools)`.

- **Id:** `<serverId>.<toolName>`, which must match `[a-z0-9_.-]{1,128}`. Other tools are dropped with a warning.
- **Sanitising:** control, format (bidi overrides, zero-width) and private-use characters are removed from text. The description is capped at 1000 characters, the title at 200. A tool whose input or output schema is over 32 KiB, or that uses the `x-mcp-header` extension, is dropped.
- **Pins (in memory):** `schemaHash` is a SHA-256 over the canonical JSON (sorted keys) of name, title, description, input schema, output schema and annotations. The first sighting pins the hash. A later hash change makes the tool `changed`, and it stays hidden until approved. With `trustUpdates: true` it is re-pinned instead. A tool that appears after the first discovery is `pending` when `requireApproval` is on, and is hidden until approved. Pins are lost on restart until the database arrives in phase 7.
- **Visibility** for a user: the server must be `enabled` and in its `groups` (empty means every user). The tool must pass `tools.deny`, then `tools.allow` if that list is not empty, then its own `tools.groups` entry. With `policy.readOnly`, the tool needs `annotations.readOnlyHint: true`. With `policy.allowDestructive: false`, a tool with `destructiveHint: true` is hidden unless its exact name is in `tools.allow`. Deny always wins. Unauthenticated requests (`AUTH_MODE=none`) count as a user with no groups.
- **Readiness:** `ready`, or `unavailable` while the downstream server is down. Its capabilities stay visible with that readiness.

**Tools on `/mcp`:**

The three generic tools below are always listed. With `exposeTools: "direct"` the caller's direct tools follow them (see [Direct mode](#direct-mode)).

- `search_capabilities({ query, server?, limit? })` returns `{ items: [{ id, title, summary, server, readiness }] }`. Scoring is keyword matching: an id match scores 3, a title match 2 and a description match 1 for each term. Results are ordered by score, then id. `limit` defaults to 20 and is capped at 50.
- `describe_capability({ id })` returns the full record. A hidden tool and an unknown id get the same "Capability not found." error.
- `invoke_capability({ id, arguments? })` calls a capability; see [Invoke](#invoke).

## Direct mode

`exposeTools` controls how a server's capabilities reach the AI client. The gateway-level value (top-level `exposeTools`, default `"generic"`) applies to every server, and a server's own `exposeTools` overrides it.

- **`generic`** (default): only `search_capabilities`, `describe_capability` and `invoke_capability` are listed.
- **`direct`**: each capability visible to the caller of a direct server is also listed as its own MCP tool, with its sanitised description, input schema, output schema and annotations. The three generic tools stay available.

Tool names are `<serverId>__<toolName>`. A provider item is `<serverId>__<itemId>` with each `.` replaced by `_`, so `loans.check` on server `library` is `library__loans_check`. A name that does not match `^[a-zA-Z0-9_-]{1,64}$`, or that collides with another listed tool, is skipped with a warning (once per capability). The first capability by id keeps a contested name. Names are computed from the caller's visible set, so the same name means the same capability for a given caller.

The list is computed per request from the caller's user: the gateway builds a server for each request, so a group change shows up on the next `tools/list`. Lists are sorted with the generic tools first, then the direct tools by name. The list result carries `ttlMs: 30000` and `cacheScope: "private"` (2026-07-28 cache hints), so shared caches must not hold it.

A direct call is an ordinary `invoke_capability` call underneath: the same permission re-check, Ajv validation, limits, audit line and provider routing. A tool hidden from the caller is not registered for them, so calling it gives the same answer as calling a name that does not exist.

**Change notices.** When the catalogue changes (a discovery that moved a tool, an approval), every open `subscriptions/listen` stream (2026-07-28 clients) receives `notifications/tools/list_changed`. The notice has no data, so the client lists again and gets the caller's current set. The gateway holds no session state for this: the notice goes to the streams open on the instance serving the request, so with several gateway instances a client only hears about changes seen by its own instance. Clients on the 2025-11-25 revision get no notice: the stateless legacy path has no standalone stream, so they see changes on their next `tools/list`.

## Invoke

`src/invoke.js` implements `invoke_capability`, and direct tools use the same path. Each call:

1. Takes a slot from the caller's per-user limits (below). A refused call is never sent downstream.
2. Re-checks visibility with `catalogue.canUse(user, id)`, and that the capability is `ready`. Hidden, unknown and unavailable ids all get the same `Capability not found.` tool error, with no `structuredContent`.
3. Validates `arguments` against the pinned `inputSchema` with Ajv (JSON Schema 2020-12, `strict: false`). Compiled validators are cached by `schemaHash`, up to 256 entries. A schema that does not compile gives `invalid_schema`.
4. Calls the downstream tool with `limits.timeoutMs` as its own deadline. The call's abort signal combines the timeout with the client's cancellation (`ctx.mcpReq.signal`). Downstream progress notifications are forwarded to the caller under its progress token.
5. Passes `content`, `structuredContent` and `isError` through unchanged, subject to the result size cap.

**Failures** are tool results with `isError: true` and `structuredContent: { error, message }`. The gateway never throws them as protocol errors.

| `error` | When | Audit `outcome` |
|---|---|---|
| `rate_limited` | Per-user rate or concurrency limit reached. No downstream call. | `rate_limited` |
| `invalid_arguments` | Ajv rejected `arguments`. The message lists at most five issues as a path and rule, never a value. | `invalid` |
| `invalid_schema` | The pinned input schema does not compile. | `error` |
| `timeout` | `limits.timeoutMs` passed, including the SDK's own request timeout. | `timeout` |
| `unavailable` | The downstream server became unavailable before the call. | `error` |
| `downstream_error` | A downstream JSON-RPC or protocol error (for example `-32021`, `-32042`), or any other failed call. The message gives the code, never the downstream text. | `error` |

A downstream tool that returns `isError: true` is a normal result with `isError` kept, and is audited as `tool_error`.

**Result size cap:** a result whose JSON is over `limits.maxResultBytes` loses `structuredContent`. Text blocks are cut at whole code points to fit, and each non-text block that does not fit is replaced by a short text note. A final text block says `[result truncated at N bytes]`. The reserved space for these notes is 512 bytes, so a cap below that can be exceeded by the notes alone.

**Cancellation:** the gateway sees a cancel only when the HTTP connection to it closes. In stateless mode the SDK does not route a `notifications/cancelled` POST to a call already in flight on another request, so a client that only aborts its promise leaves the downstream call running until it finishes or times out.

**Per-user limits** (in memory, `src/limits.js`): a sliding one-minute window of `GATEWAY_RATE_LIMIT_PER_MIN` calls and a cap of `GATEWAY_MAX_CONCURRENT` in flight, keyed by `sub`. Keys with no recent calls and nothing in flight are swept about once a minute. Limit state is lost on restart and is not shared between gateway instances.

## Audit

Every `invoke_capability` call writes one line through the gateway logger at `info`:

```json
{"audit":"invoke","sub":"<user sub>","capability":"<serverId>.<toolName>","server":"<serverId>","outcome":"ok","durationMs":12}
```

`outcome` is `ok`, `tool_error`, `denied`, `invalid`, `rate_limited`, `timeout` or `error`. `errorClass` is added when there is a failure: a fixed code such as `invalid_arguments`, `timeout`, `unavailable`, `downstream_error`, `cancelled`, `rate_limited` or `internal`. `server` is `null` for a denied or rate-limited call, where the server is not disclosed. Audit lines never contain arguments, results, tokens, emails or downstream messages. The capability id is the caller's id, at most 128 characters. Lines go to stdout (the JSON logger); retention is the log collector's job until the database arrives in phase 7 (`AUDIT_RETENTION_DAYS`).

## Data held

The data below is what the gateway holds about a user today. Deployments should name it in their privacy notice.

| Data | Source | Where it lives | Kept for |
|---|---|---|---|
| `sub` | Verified access token | Request context; audit lines; per-user limit counters (in memory) | Audit lines stay in the log stream until the log collector deletes them. Limit counters are swept about once a minute once a user is idle, and lost on restart. |
| `email` | Verified access token, when present | Request context only. Not written to the audit log, the limit counters or the group cache. | The request. The gateway shows it to no one today; the plan's account pages will use it for display. |
| `groups` | Verified access token, or Tunnus userinfo | Request context; a cache keyed by the SHA-256 of the token, in memory | 60 seconds per token. |
| Audit line | Each `invoke_capability` call | Stdout, through the JSON logger | Until the log collector deletes it. The database table and `AUDIT_RETENTION_DAYS` arrive in phase 7. |

The audit line holds only the fields described in [Audit](#audit); it never holds arguments, results, tokens, email addresses, cookies or downstream messages. The gateway keeps no arguments or results anywhere. Downstream servers keep whatever their own policy says.

Connected-account rows and provider tokens arrive with phases 7 to 9 and will be listed here when they do.

## Admin CLI

`gateway-admin` (`src/cli.js`, the `bin` of this package) talks to a running gateway over `<BASE_PATH>/admin`. In the container run it as `node src/cli.js <command>`. It reads two environment variables:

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

## Capability providers

A downstream server can implement the capability-provider contract (version 1). It offers higher-level capabilities through three reserved tools, `cp_list`, `cp_describe` and `cp_invoke`, and the gateway lists them as `<serverId>.<itemId>` capabilities. Enable it per server with `capabilityProvider: true`. A server that declares the contract but has the flag off is treated as an ordinary server. A provider that is missing the contract tools, or declares an unsupported version, is reported as `degraded` with a reason in `healthReasons`. Its plain tools keep working. The full contract is in [docs/capability-provider-v1.md](../docs/capability-provider-v1.md).
