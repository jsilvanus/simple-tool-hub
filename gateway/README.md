# toolhub-gateway

An MCP gateway for the Tool Hub: one MCP endpoint for AI clients in front of many managed MCP servers. This package is built in phases of the plan in [docs/mcp-gateway-plan.md](../docs/mcp-gateway-plan.md). Phase 2 adds gateway authentication (`AUTH_MODE=oauth`).

**Status:** the `/mcp` endpoint serves an empty tool list. `AUTH_MODE=none` (default) needs no login; `AUTH_MODE=oauth` requires a Tunnus access token. Downstream servers and tools come in later phases.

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

Routes: `GET /health` returns `{"status":"ok"}`. `GET /metrics` is bearer-gated. `/mcp` is the MCP Streamable HTTP endpoint. With `AUTH_MODE=oauth`, `GET <BASE_PATH>/.well-known/oauth-protected-resource/mcp` serves the RFC 9728 metadata document.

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
| `tools` | `{}` | `allow` and `deny` (glob lists on tool names) and `groups` (map of tool name to groups). |
| `policy` | `{ readOnly: false, allowDestructive: false }` | Hides tools by annotation. |
| `limits` | `{ timeoutMs: 30000, maxResultBytes: 262144 }` | Positive integers. |
| `capabilityProvider` | `false` | Server implements the capability-provider contract (later phase). |
| `trustUpdates` | `false` | Accept changed downstream tool metadata without approval. |
| `requireApproval` | `true` | Newly seen tools need administrator approval (later phase). |
