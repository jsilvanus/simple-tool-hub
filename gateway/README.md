# toolhub-gateway

An MCP gateway for the Tool Hub: one MCP endpoint for AI clients in front of many managed MCP servers. This package is phase 1 of the plan in [docs/mcp-gateway-plan.md](../docs/mcp-gateway-plan.md).

**Status:** the `/mcp` endpoint is served with `AUTH_MODE=none` and an empty tool list. The downstream client manager (`src/downstream/`) is in place but not yet wired into `/mcp`; authentication and tool routing come in later phases.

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
| `AUTH_MODE` | Only `none` is accepted in this phase. Any other value fails at startup. |
| `METRICS_TOKEN` | Bearer token for `GET /metrics`. Unset means `/metrics` returns 404. |
| `LOG_LEVEL` | Pino level, default `info`. Request bodies and auth headers are never logged. |
| `GATEWAY_ALLOW_INSECURE_DOWNSTREAM` | Set to `true` to allow `http://` downstream URLs, only for loopback and private hosts. |

Routes: `GET /health` returns `{"status":"ok"}`. `GET /metrics` is bearer-gated. `/mcp` is the MCP Streamable HTTP endpoint.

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
| `tools` | `{}` | `allow` and `deny` (glob lists on tool names) and `groups` (map of tool name to groups). |
| `policy` | `{ readOnly: false, allowDestructive: false }` | Hides tools by annotation. |
| `limits` | `{ timeoutMs: 30000, maxResultBytes: 262144 }` | Positive integers. |
| `capabilityProvider` | `false` | Server implements the capability-provider contract (later phase). |
| `trustUpdates` | `false` | Accept changed downstream tool metadata without approval. |
| `requireApproval` | `true` | Newly seen tools need administrator approval (later phase). |

## Downstream servers

`src/downstream/` holds the client side of the gateway. `createDownstreamManager({ config, env, logger, fetch, onToolsChanged })` keeps one shared MCP client per enabled server and speaks Streamable HTTP with `versionNegotiation: 'auto'`. It probes with `server/discover` and falls back to `initialize` for 2025-era servers. The negotiated version, and the discover result for 2026-era servers, are kept in memory and reused on reconnect.

- **Discovery** lists tools across every `tools/list` page. Each request is bounded by `limits.timeoutMs`. Tools are sorted by name, and `onToolsChanged(serverId, tools)` fires only when the list actually changes.
- **Refresh** runs every `GATEWAY_REFRESH_INTERVAL_MS` (default 600000, minimum 1000). Failures back off exponentially from 30 s, capped at 10 min.
- **Health** is `ok`, then `degraded` after one failure, then `down` after three consecutive failures. A `down` server keeps its last known tools, but `available` is false and `callTool` refuses it with `DownstreamUnavailableError`. Failures never throw out of the refresh loop.
- **Auth** (`src/downstream/auth.js`): `none`; `header` (the value is read from `valueEnv` at request time); `client_credentials` (token from `tokenUrl`, or OIDC discovery of `issuer`, sent with `client_secret_basic` plus `resource` and `scope`). Tokens are cached until 60 s before expiry, concurrent callers share one fetch, and a 401 drops the cached token. Secrets and tokens are never logged.
- **Logging** records serverId, health and error names only. Tool arguments and results are never logged.

Methods: `start()` (resolves after the first attempt for each enabled server), `stop()`, `discover(id)`, `getStatus(id)`, `listStatus()`, `getTools(id)` (null for an unknown id), `callTool(id, name, args, { signal })`.

Test fixtures live in `test/fixtures/`. `legacy-server.js` is a hand-written 2025-era server (`initialize`, sessions, cursors, optional bearer check). `stateless-server.js` is a 2026-era server built on `@modelcontextprotocol/server`. Both can be stopped and restarted on the same port.
