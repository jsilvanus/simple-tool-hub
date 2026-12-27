# toolhub-gateway

An MCP gateway for the Tool Hub: one MCP endpoint for AI clients in front of many managed MCP servers. This package is built in phases of the plan in [docs/mcp-gateway-plan.md](../docs/mcp-gateway-plan.md). It has gateway authentication (`AUTH_MODE=oauth`), the downstream client manager, the capability catalogue with pinning, search and describe, and `invoke_capability` with policy, limits and audit.

**Status:** `/mcp` serves `search_capabilities`, `describe_capability` and `invoke_capability` over the downstream servers in the registry. `AUTH_MODE=none` (default) needs no login; `AUTH_MODE=oauth` requires a Tunnus access token. With `DATABASE_URL` set, pins and audit rows are stored in PostgreSQL, and with the browser-login settings there are account pages and back-channel logout (phase 7; see [Database](#database) and [Account pages](#account-pages-and-browser-login)). The image is built from `Dockerfile` by the `gateway-image` workflow, and `gateway-e2e` runs the gateway against a real Tunnus. Tunnus setup is in [docs/gateway-tunnus.md](../docs/gateway-tunnus.md), and an example Traefik deployment is in [docker-compose.example.yml](docker-compose.example.yml).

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
| `DATABASE_URL` | PostgreSQL connection string (`postgres://...`). Optional. Set it and the gateway applies migrations at startup, stores capability pins and audit rows in the database, and enables the browser login when its settings are also present. Unset, pins are in memory and audit goes to stdout only. Never logged. |
| `AUDIT_RETENTION_DAYS` | Days to keep audit rows, default `90`, positive integer. Used by the daily purge and `gateway-admin purge`. Only meaningful with `DATABASE_URL`. |
| `SESSION_SECRET` | Signs the browser session and login cookies. At least 32 characters. Required, with the three `OIDC_CLIENT_*` / `OIDC_REDIRECT_URI` settings, for the browser login. Never logged. |
| `GATEWAY_TOKEN_KEYS` | Key ring that encrypts connected-account tokens: `kid1:base64,kid2:base64`, first entry active, each key 32 random bytes in base64. Required when the config has `providers`. Never logged. See [Connected accounts](#connected-accounts). |
| `GATEWAY_PUBLIC_URL` | Public base URL of the gateway, for example `https://tools.example/gateway`. Its path must be `BASE_PATH`, with no query or fragment. Required when the config has user-mode servers or `providers`: connect links are built from it. |
| `GATEWAY_STATE_SECRET` | Signs the requestState of a hand-off for 2026-07-28 clients. At least 32 characters. Required with user-mode servers or `providers`. Never logged. The state is signed, not encrypted, and holds only the pending connection id and the capability id. |
| `GATEWAY_LEGACY_URL_ELICITATION` | `true` makes 2025-11-25 callers get the `-32042` URL elicitation error instead of the ordinary result with the link. Default off. Every 2025 caller gets the error when on, so enable it only where all such clients handle it. See [Hand-off](#hand-off). |
| `OIDC_CLIENT_ID` | The gateway's browser client at Tunnus (confidential, code flow with PKCE). Also the audience that back-channel logout tokens must carry. |
| `OIDC_CLIENT_SECRET` | The browser client's secret. Never logged. |
| `OIDC_REDIRECT_URI` | Public URL of `/auth/callback`, for example `https://gateway.example.org/gateway/auth/callback`. Its path must be `BASE_PATH` + `/auth/callback`. |
| `GATEWAY_ACCOUNT_PATH` | Optional prefix under `BASE_PATH` for every browser-facing route (`auth/*`, `account`, `account/connect/*`, `account/callback/*`, the connect links, cookie paths and the redirect URI). Default empty. Use it when another web app on the same host and `BASE_PATH` already owns `<BASE_PATH>/auth/callback`, e.g. `/gateway`. Format: a leading `/`, `[a-z0-9-]` segments, no trailing slash. `/mcp`, `/health`, `/metrics`, `/admin` and the protected-resource metadata stay where they are. `GATEWAY_PUBLIC_URL` is unchanged (path = `BASE_PATH`); connect links append the account path. With it set, `OIDC_REDIRECT_URI` must be `BASE_PATH` + `GATEWAY_ACCOUNT_PATH` + `/auth/callback`. |

Two more variables belong to the CLI, not the server: `GATEWAY_URL` and `GATEWAY_ADMIN_TOKEN` (see [Admin CLI](#admin-cli)). `migrate` and `purge` read `DATABASE_URL` and `AUDIT_RETENTION_DAYS` instead.

The browser login needs `DATABASE_URL`, `SESSION_SECRET`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_REDIRECT_URI` and `OIDC_ISSUER` together. With only some of them set it stays off and the startup log names the missing settings (names only, never values). Downstream secrets are never set here. A server's `auth` names the variable that holds its secret (`valueEnv`, `clientSecretEnv`), and the variable must be set or startup fails.

Routes: `GET /health` returns `{"status":"ok"}`. `GET /metrics` is bearer-gated. `/mcp` is the MCP Streamable HTTP endpoint. `<BASE_PATH>/admin/...` is the admin API (see [Admin CLI](#admin-cli)). With `AUTH_MODE=oauth`, `GET <BASE_PATH>/.well-known/oauth-protected-resource/mcp` serves the RFC 9728 metadata document. With the browser login configured, `<BASE_PATH>/account`, `<BASE_PATH>/auth/login`, `<BASE_PATH>/auth/callback`, `<BASE_PATH>/auth/logout` and `<BASE_PATH>/auth/backchannel-logout` are served; otherwise those paths answer 404. With `GATEWAY_ACCOUNT_PATH` set, the same paths are served under `<BASE_PATH><GATEWAY_ACCOUNT_PATH>` instead, and the un-prefixed ones answer 404.

## Database

PostgreSQL is optional. Set `DATABASE_URL` to enable it. The gateway uses the `pg` driver, and the schema is plain SQL in [`migrations/`](migrations/), named `NNN_name.sql`.

- **Migrations** run at startup, before the listener opens, and through `gateway-admin migrate`. Each file runs in its own transaction and is recorded in `schema_migrations`. A session-level advisory lock serialises concurrent runners, so two replicas starting together apply each file once. A failing file rolls back and stops the start.
- **Tables** (`migrations/001_initial.sql`): `capability_pins` (one row per capability: approved hash or pending, first seen), `users` (`sub`, email, created, last seen, state), `browser_sessions` (one row per signed-in browser), `audit_events` (one row per `invoke_capability`), `logout_jti` (back-channel logout token ids, for replay protection), `schema_migrations`.
- **Pins** are loaded at startup, before the first discovery, and written as they change. A restart keeps approvals and holds changed tools; a tool that first appears after a restart is pending, not approved.
- **Migrations for Docker:** the image includes `migrations/`. A deployment that runs `gateway-admin migrate` as a separate job needs the same `DATABASE_URL`.
- **Retention:** a purge job runs at startup and then once a day. It deletes audit rows older than `AUDIT_RETENTION_DAYS`, logout token ids past their expiry, and expired browser sessions. `gateway-admin purge` does the same once.

The gateway's database user needs to create and alter tables in its schema for the migrations, and to read and write the others. No other privileges are needed.

Tests that need PostgreSQL run when `TEST_DATABASE_URL` is set and are reported as skipped otherwise. Each suite creates and drops its own schema. CI runs them against a `postgres:16` service. Locally, for example, `TEST_DATABASE_URL=postgres://user:pass@127.0.0.1:5432/gateway_test npm test`.

## Account pages and browser login

Enabled only when the settings in [Environment](#environment) are all present. The gateway is then a relying party for a second, confidential Tunnus client (the browser client). The MCP endpoint does not use this login, and the browser cookies are not accepted at `/mcp`.

- `GET <BASE_PATH>/auth/login` redirects to Tunnus with the authorization code flow, PKCE (S256), a state and a nonce. The state, nonce and PKCE verifier sit in a signed, HttpOnly cookie that lasts 10 minutes and is cleared at the callback. The scope is `openid email`.
- `GET <BASE_PATH>/auth/callback` checks the state, nonce and PKCE with `openid-client`, upserts the user row and creates a session. The session id is random, and the cookie holds only a signed `sid`. Sessions last 8 hours. Cookies are HttpOnly, `SameSite=Lax`, and `Secure` when `OIDC_REDIRECT_URI` is https.
- `GET <BASE_PATH>/account` shows the signed-in email and the connected accounts (see [Connected accounts](#connected-accounts)). It sends `Cache-Control: no-store`, a CSP that allows no scripts, and `frame-ancestors 'none'`. Every dynamic value is HTML-escaped.
- `POST <BASE_PATH>/auth/logout` signs out. It needs the per-session CSRF token from the account page, and the session cookie is `SameSite=Lax`. It deletes the session row, so a copy of the cookie stops working too. It does not sign the user out of Tunnus.
- `POST <BASE_PATH>/auth/backchannel-logout` takes a form field `logout_token` (OpenID Connect Back-Channel Logout 1.0). The token must have an RS256 signature from the issuer's keys, `iss` equal to `OIDC_ISSUER`, `aud` containing `OIDC_CLIENT_ID`, a numeric `iat` at most 5 minutes old, the `http://schemas.openid.net/event/backchannel-logout` event, a `sub`, and a `jti`. It must not have a `nonce`, and a `jti` is accepted once. An `exp` is honoured when present. A token with only `sid` is refused, because sessions are keyed by `sub` (Tunnus sends `sub`). Answers: `200` when applied (also when the subject had no sessions), `400` for an invalid or replayed token, `503` when the issuer's keys cannot be fetched. Every answer carries `Cache-Control: no-store`.
- A valid logout token deletes all browser sessions of its `sub` and drops the cached group lookups for that `sub`. A bearer token whose groups came from userinfo is then looked up again on its next call, so a revoked session is noticed there; a token that carries its own `groups` claim is not looked up. It does not revoke MCP access tokens, which remain valid until their own `exp`, and it does not delete connected accounts (phase 8 marks them suspended).

Not done yet: RP-initiated logout (Tunnus's end-session endpoint), and rate limits on the back-channel endpoint. The browser client must be registered at Tunnus as described in [docs/gateway-tunnus.md](../docs/gateway-tunnus.md), section 8.


### Proxy note: where the metadata document lives

The gateway serves the protected-resource metadata under `BASE_PATH`, not at the host root. For `BASE_PATH=/gateway` and `GATEWAY_RESOURCE_URL=https://gateway.example.org/gateway/mcp` that is:

```
https://gateway.example.org/gateway/.well-known/oauth-protected-resource/mcp
```

It is not at `https://gateway.example.org/.well-known/oauth-protected-resource/gateway/mcp`, which is where RFC 9728 places it for a prefixed resource. The gateway cannot serve the host root behind a prefix. Every `401` from `/mcp` carries `WWW-Authenticate: Bearer resource_metadata="..."` with the real URL, and MCP clients follow that parameter, so the path above is what they use.

The proxy must therefore route both `<BASE_PATH>/mcp` and `<BASE_PATH>/.well-known/oauth-protected-resource` to the gateway, without stripping the prefix. Serving the metadata at the RFC 9728 host-root path would need a rewrite rule that maps it onto `<BASE_PATH>/.well-known/...`. The gateway does not require it.

## Connected accounts

A gateway user can connect accounts at providers that the administrator configures (top-level `providers` in the config file). A server with `auth: { mode: 'user', provider }`, and a capability provider's item with `requiresAccount`, use the signed-in user's accounts of that provider (see [Hand-off](#hand-off)). Connected accounts need `DATABASE_URL`, the browser login, `GATEWAY_TOKEN_KEYS` and `GATEWAY_PUBLIC_URL`. Startup fails with a message naming the missing setting otherwise.

Each provider is one of two shapes. Discovery: `issuer` alone, and the endpoints come from the issuer's metadata (OIDC or RFC 8414). Explicit: `authorizationEndpoint` and `tokenEndpoint`, with optional `revocationEndpoint`, `userinfoEndpoint` and an `issuer` identifier. The identifier is what an ID token's `iss` and an RFC 9207 `iss` parameter are checked against, so `openid` in `scopes` needs it.

| Field | Meaning |
|---|---|
| `id` | `[a-z0-9-]+`, unique. Appears in URLs (`/account/connect/<id>`). |
| `title` | Shown on the account page. |
| `issuer` / `authorizationEndpoint` / `tokenEndpoint` / `revocationEndpoint` / `userinfoEndpoint` | Endpoints, https only (http only for private hosts with `GATEWAY_ALLOW_INSECURE_DOWNSTREAM=true`). No credentials, query or fragment. |
| `clientId`, `clientSecretEnv` | The gateway's confidential client at the provider. The secret is read from the named variable, which must be set at startup. |
| `scopes` | Array, may be empty. `openid` adds a nonce and validates the ID token. |
| `resource` | RFC 8707 resource indicator, one URL or a non-empty list. Sent on the authorization and on every refresh. |
| `accountLabelClaim` | Claim shown as the account label. Default: `email`, then the subject. |
| `usePkce` | Default `true` (S256). Set `false` only for a provider that rejects PKCE. |

Config example: [gateway.config.example.js](gateway.config.example.js). Provider setup at Tunnus is in [docs/gateway-tunnus.md](../docs/gateway-tunnus.md), section 10.

**Flow.** The account page (`GET <BASE_PATH>/account`) lists each provider's accounts with their state, and offers connect, reconnect, make default and disconnect. Every action is a `POST` with the page's CSRF token, and each one acts only on accounts of the signed-in user.

1. `POST <BASE_PATH>/account/connect/<provider>` stores a pending connection (single use, 10 minutes) bound to the user, the browser session and the provider, and redirects to the provider with PKCE S256, a random state, a nonce when `openid` is requested, and the `resource` parameters.
2. `GET <BASE_PATH>/account/callback/<provider>` completes it. The state must exist, be unused and unexpired, and match the signed-in user and session; otherwise the answer is `400` and nothing changes. The code is exchanged with `openid-client` (state, `iss` and ID token checks as the protocol requires). The subject comes from the ID token, or from userinfo for a provider without one, and the account is created or, for the same provider subject, updated. The first account of a provider becomes its default.
3. `POST <BASE_PATH>/account/accounts/<id>/default` and `POST <BASE_PATH>/account/accounts/<id>/disconnect` manage the accounts. Disconnect deletes the row and its tokens, revokes the refresh token and then the access token at the provider's revocation endpoint when it has one (best effort, 10 s limit), and hands the default to the oldest remaining account of that provider.

**Tokens.** Each access and refresh token is stored as one AES-256-GCM blob in `connected_accounts.token_ciphertext`. The blob names its key (`kid`), holds a random 12-byte IV and a 16-byte tag, and is bound to `user_sub|provider_id|account_id` as additional data, so a copied row does not decrypt for another user or account. A pending connection's PKCE verifier is encrypted the same way. Keys come from `GATEWAY_TOKEN_KEYS`; the first entry encrypts new data and every entry decrypts. The database holds no plaintext token and no client secret.

**Using a token.** `getAccessToken(accountId, userSub)` returns an access token. It refreshes when the token expires within 60 seconds, with one refresh per account at a time (a process lock, and a row lock across processes), so concurrent callers share one refresh. A refresh the provider rejects with `invalid_grant` sets the account to `reauthorization_required`, and the user reconnects from the account page. A transient failure leaves the account as it is. An account that is `suspended` never returns a token.

**States.** `active`; `reauthorization_required` (the provider rejected the refresh token: reconnect); `suspended` (a back-channel logout arrived for the user. Nothing is deleted, and the next browser sign-in makes the account `active` again).

**Key rotation and backup.** Losing `GATEWAY_TOKEN_KEYS` makes every stored token unreadable. Users then reconnect; nothing else breaks. Keep a copy of the key ring in your secret store before the first connection. To rotate, put a new key first and keep the old one in the ring, then run `gateway-admin rekey`. It re-encrypts every stored token and pending verifier under the first key, in batches, each in its own transaction. It is safe to run again, and the old key can be removed once it reports nothing left to do.

Connection events go to the audit log (`audit: 'account'`) and to `audit_events`: `connect`, `refresh_failed` (with its error class), `disconnect`, `suspend` and `reactivate`. They carry the account id and the provider id, never a label, a subject, or a token.

## Hand-off

A call that needs a connected account (a user-mode server, or a provider item with `requiresAccount`) follows the order below. The account is chosen per call, with the signed-in user's own accounts only.

1. An `account` argument of `invoke_capability` (or the direct tool's account choice): it must be one of the caller's accounts of the server's provider. Any other id gives `not_found`, with no hand-off. A suspended or reauthorization-required one leads to a hand-off with `reconnect`.
2. On a retry after a hand-off, the account that the connect produced, if it is still active.
3. The default active account, or the only active account.
4. Several active accounts with no default: the result is `status: "select_account"` with `accounts: [{ id, label }]`. The caller repeats the call with `account`.
5. No active account: a hand-off. A suspended or reauthorization-required account gives `reconnect: true`.

**Readiness** is per user. `search_capabilities` and `describe_capability` show `ready`, `connect_account`, `select_account` or `unavailable`. `unavailable` means the server is down, the provider is not configured, or no user is signed in. A missing account is never reported as "not authorised" or as a missing capability. `describe_capability` also lists the usable accounts (id and label only). Direct-mode descriptions are unchanged.

**The connect link** is `<GATEWAY_PUBLIC_URL>/account/connect/<provider>?pending=<id>`, with `<GATEWAY_ACCOUNT_PATH>` inserted before `/account` when it is set. It opens a confirm page, which needs a browser session of the user who made the call. A signed-out visitor is sent to sign-in and back to the link. Another user's session gets `403` and nothing changes. An expired link (10 minutes) or a used one gets `410`. The confirm POST is single use: it marks the link used, then starts the provider consent as on the account page.

**Per client type.** The gateway tells the client type from the request (see the verification note below).

| Client | Answer |
|---|---|
| 2026-07-28, declared URL elicitation | `InputRequiredResult` with one `elicitUrl` request, `connect`, and a signed `requestState`. The SDK opens the request through the client's elicitation handler and retries the call with `inputResponses`. If the connection is still pending on the retry, the same link is offered again. A decline or cancel ends the call with `account_required`. |
| 2025-11-25, declared URL elicitation, with `GATEWAY_LEGACY_URL_ELICITATION=true` | JSON-RPC error `-32042` with the URL elicitation. The client opens the link, then calls again. |
| Any other client | An ordinary result, `isError: false`, with `structuredContent: { status: "connect_account", provider, url, expiresAt, reconnect }` and the link in the text. The client opens the link, then calls again. |

**Downstream call.** A call with an account runs on a per-call client with `Authorization: Bearer <access token>` on each request. The client is closed after the call. The token comes from `getAccessToken`. A downstream `401` refreshes the token once and retries the call once. A refresh the provider rejects, or a suspended account, becomes a hand-off with `reconnect: true`.

**Audit.** A hand-off writes `handoff_started` (when the link is issued) and `handoff_completed` (when the account is saved). Both carry the account and provider ids and the pending connection id, never a URL. The invoke's own audit row has outcome `handoff` or `select_account`.

**Verification (SDK 2.5.0).** Checked with `@modelcontextprotocol/client` and the server package:
- 2026: `inputRequired.elicitUrl` reaches the client's `elicitation/create` handler in url mode, and the retry arrives with `inputResponses` and the echoed `requestState`. Throwing `UrlElicitationRequiredError` on a 2026 request fails with `-32603`, so the 2026 path never throws.
- 2025: the SDK's `inputRequired` answer on a stateless legacy request fails with "the client ... did not declare the required capability", so it is unusable here. `UrlElicitationRequiredError` reaches a 2025 client as `-32042`, for a client that declared URL elicitation and for one that did not.
- A stateless 2025 request does not reveal the client's declared capabilities to the gateway. That is why the `-32042` answer is behind `GATEWAY_LEGACY_URL_ELICITATION`. With it on, a 2025 client that did not declare URL elicitation also gets `-32042`.

**Open issues.** The gateway cannot tell a 2025 client that declared URL elicitation from one that did not, so the 2025 answer is an operator choice. Discovery of user-mode servers is anonymous: the gateway lists their tools without the caller's token, so a tool that only a connected user can see is not hidden from others. The `requestState` is verified by the SDK on retry; a tampered value is refused (unit-tested), but the wire-level refusal of a tampered retry is not covered by an end-to-end test.

## Authentication (`AUTH_MODE=oauth`)

The gateway is an OAuth protected resource and Tunnus is its authorization server. Every `/mcp` request needs `Authorization: Bearer <access token>`.

- Tokens must be RS256 JWTs signed with a key from the issuer's JWKS (found through `/.well-known/openid-configuration`). An unknown `kid` makes the gateway refetch the JWKS, at most once every 30 seconds. `alg` values other than RS256 are rejected.
- `iss` must equal `OIDC_ISSUER`, `aud` must contain `GATEWAY_RESOURCE_URL`, and `exp`/`nbf` are checked with 60 seconds of clock skew.
- Groups come from the token's `groups` claim. If the token has none, they come from the issuer's userinfo endpoint, cached per token for 60 seconds.
- The protected resource metadata and the `WWW-Authenticate` challenge advertise the scopes `openid groups mcp`. Clients must request `groups` so that group checks can succeed.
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
| `auth` | object | `{ "mode": "none" }` | One of the modes below. |
| `tools` | object | `{}` | `allow`, `deny`: glob lists on tool names (`*` and `?` only). `groups`: map of exact tool name to the groups that may use it. Deny always wins. A non-empty `allow` hides every tool not listed. |
| `policy` | object | `{ "readOnly": false, "allowDestructive": false }` | `readOnly: true` hides tools without `annotations.readOnlyHint: true`. `allowDestructive: false` hides tools with `annotations.destructiveHint: true` unless their exact name is in `tools.allow`. |
| `limits` | object | `{ "timeoutMs": 30000, "maxResultBytes": 262144 }` | Positive integers. `timeoutMs` is the call deadline. `maxResultBytes` caps a result's JSON (see [Invoke](#invoke)). |
| `capabilityProvider` | boolean | `false` | Server implements the capability-provider contract (see below). |
| `trustUpdates` | boolean | `false` | Accept changed downstream tool metadata without approval (the new hash is pinned). |
| `requireApproval` | boolean | `true` | Tools that appear after the server's first discovery wait for administrator approval. |
| `exposeTools` | string | inherits top level | `"generic"` or `"direct"`, overriding the gateway default for this server. |
| `toolList` | string | `"shared"` | `"shared"` reads the server's tool list once, anonymously, for everyone. `"user"` is for a closed list (the service shows tools only to a signed-in user): the list is read with that user's own connected account (`auth.mode` must be `"user"`), cached for five minutes, dropped when the connection changes or goes away, and shown to that user only. A user without a connection sees the server's name and that it needs connecting, but no tool names. The server still decides on every call. |

`auth` modes:

| Mode | Fields | Meaning |
|---|---|---|
| `none` | none | No credentials sent. |
| `header` | `name` (header name), `valueEnv` (env var name) | Sends `<name>: <value of valueEnv>` on every request. The value is read at request time. |
| `client_credentials` | `clientId`, `clientSecretEnv`, exactly one of `tokenUrl` or `issuer`, optional `resource`, optional `scope` | OAuth client credentials. `issuer` is discovered through `/.well-known/openid-configuration`. Tokens are cached until 60 s before expiry. |
| `user` | `provider` (id of a configured provider) | Each call carries the signed-in user's access token for that provider, from their connected account. Needs `AUTH_MODE=oauth`, `DATABASE_URL`, `GATEWAY_PUBLIC_URL`, `GATEWAY_STATE_SECRET` and the provider. Discovery of the server's tools is anonymous. See [Hand-off](#hand-off). |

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
2. Re-checks visibility with `catalogue.canUse(user, id)`, and that the server is up. A capability that needs an account is then resolved as in [Hand-off](#hand-off). `invoke_capability` takes an optional `account` argument for that choice. Hidden, unknown and unavailable ids all get the same `Capability not found.` tool error, with no `structuredContent`.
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
| `not_found` | An `account` argument that is not one of the caller's accounts of the server's provider. No hand-off. | `denied` |
| `account_required` | The client declined or cancelled the connect prompt of a 2026 hand-off. The call ends before the engine, so there is no audit row. | none |

A downstream tool that returns `isError: true` is a normal result with `isError` kept, and is audited as `tool_error`.

**Result size cap:** a result whose JSON is over `limits.maxResultBytes` loses `structuredContent`. Text blocks are cut at whole code points to fit, and each non-text block that does not fit is replaced by a short text note. A final text block says `[result truncated at N bytes]`. The reserved space for these notes is 512 bytes, so a cap below that can be exceeded by the notes alone.

**Cancellation:** the gateway sees a cancel only when the HTTP connection to it closes. In stateless mode the SDK does not route a `notifications/cancelled` POST to a call already in flight on another request, so a client that only aborts its promise leaves the downstream call running until it finishes or times out.

**Per-user limits** (in memory, `src/limits.js`): a sliding one-minute window of `GATEWAY_RATE_LIMIT_PER_MIN` calls and a cap of `GATEWAY_MAX_CONCURRENT` in flight, keyed by `sub`. Keys with no recent calls and nothing in flight are swept about once a minute. Limit state is lost on restart and is not shared between gateway instances.

## Audit

Every `invoke_capability` call writes one line through the gateway logger at `info`:

```json
{"audit":"invoke","sub":"<user sub>","capability":"<serverId>.<toolName>","server":"<serverId>","outcome":"ok","durationMs":12}
```

`outcome` is `ok`, `tool_error`, `denied`, `invalid`, `rate_limited`, `timeout` or `error`. `errorClass` is added when there is a failure: a fixed code such as `invalid_arguments`, `timeout`, `unavailable`, `downstream_error`, `cancelled`, `rate_limited` or `internal`. `server` is `null` for a denied or rate-limited call, where the server is not disclosed. Audit lines never contain arguments, results, tokens, emails or downstream messages. The capability id is the caller's id, at most 128 characters. Lines go to stdout (the JSON logger). With `DATABASE_URL` set, each event is also inserted into `audit_events` with the same fields (`account_id` is null for now), and rows older than `AUDIT_RETENTION_DAYS` (default 90) are purged daily (see [Database](#database)). A failed insert is logged by error class and never fails the call. The gateway's stdout log is still the log collector's job.

## Data held

The data below is what the gateway holds about a user today. Deployments should name it in their privacy notice.

| Data | Source | Where it lives | Kept for |
|---|---|---|---|
| `sub` | Verified access token | Request context; audit lines; per-user limit counters (in memory) | Audit lines stay in the log stream until the log collector deletes them. Limit counters are swept about once a minute once a user is idle, and lost on restart. |
| `email` | Verified access token, when present | Request context only. Not written to the audit log, the limit counters or the group cache. With the browser login: `users.email`, shown on the account page. | The request. With `DATABASE_URL` and the browser login, until the user row is deleted. |
| `groups` | Verified access token, or Tunnus userinfo | Request context; a cache keyed by the SHA-256 of the token, in memory | 60 seconds per token. |
| Audit line | Each `invoke_capability` call | Stdout, through the JSON logger; with `DATABASE_URL`, also `audit_events` | Stdout: until the log collector deletes it. Table: `AUDIT_RETENTION_DAYS`. |

The audit line holds only the fields described in [Audit](#audit); it never holds arguments, results, tokens, email addresses, cookies or downstream messages. The gateway keeps no arguments or results anywhere. Downstream servers keep whatever their own policy says.

Rows the gateway keeps in PostgreSQL, when `DATABASE_URL` is set:

| Table | Personal data | Kept for |
|---|---|---|
| `users` | `sub`, `email` (display only), created time, last sign-in time, state | Until the user row is deleted. No deletion job exists yet. |
| `browser_sessions` | `sid` (random, not personal), `sub` | 8 hours from sign-in, and removed at sign-out or back-channel logout. Expired rows are purged daily. |
| `connected_accounts` | `user_sub`, provider id, provider subject, account label (the provider's email or subject, for display), default flag, state, scopes, encrypted tokens and the key id | Until the user disconnects the account. Suspended accounts are kept until disconnected. Tokens are deleted at disconnect, and the provider is asked to revoke them. |
| `oauth_states` | `user_sub`, browser session id, provider id, nonce, encrypted PKCE verifier, pending connection id | 10 minutes, then purged daily. A used state keeps no verifier. |
| `pending_connections` | `user_sub` (the MCP caller's subject), provider id, the account it produced, creation, expiry and use times. No token and no URL. | 10 minutes after creation, then purged daily. A link is single use. Not a foreign key to `users`: a caller may never have signed in through the browser. |
| `audit_events` | `sub`, capability id, server id, outcome, duration, error class. Never arguments, results or emails. | `AUDIT_RETENTION_DAYS`, default 90. |
| `capability_pins` | None: tool names, server ids and schema hashes | Until the capability is removed by an administrator. |
| `logout_jti` | Token id only | Until the token's expiry, then purged. |

Cookies carry no personal data: the session cookie holds a signed random `sid`, and the login cookie holds a state, a nonce and a PKCE verifier for at most 10 minutes.

Connected accounts hold what a provider told the gateway about the user (a subject identifier and, when the provider gives it, an email address used as the label), plus the provider's access and refresh tokens, encrypted. The gateway never returns a token to an AI client, and never logs one. A deployment that offers connected accounts should name the providers and these data in its privacy notice.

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
| `gateway-admin migrate` | Apply pending database migrations, reading `DATABASE_URL`. |
| `gateway-admin purge` | Delete expired audit rows, logout token ids, browser sessions and pending connections, reading `DATABASE_URL`. |
| `gateway-admin rekey` | Re-encrypt connected-account tokens and pending connections under the first key of `GATEWAY_TOKEN_KEYS`, reading `DATABASE_URL`. See [Connected accounts](#connected-accounts). |

`gateway-admin migrate`, `purge` and `rekey` do not use the admin API. They open `DATABASE_URL` directly (applying pending migrations first), `purge` uses `AUDIT_RETENTION_DAYS`, and `rekey` uses `GATEWAY_TOKEN_KEYS`. Run them where the database is reachable.

Exit codes: 0 success, 1 gateway or request failure (including a 401 or an unknown id), 2 usage or missing configuration.

The admin API is `GET <BASE_PATH>/admin/servers`, `POST <BASE_PATH>/admin/servers/:id/refresh`, `GET <BASE_PATH>/admin/pending-approvals` and `POST <BASE_PATH>/admin/capabilities/:id/approve`. Each needs `Authorization: Bearer <GATEWAY_ADMIN_TOKEN>`. Without a token the gateway answers 404, and a wrong token gets 401. Put the admin routes behind network access control, because this token can approve tools.

Test fixtures live in `test/fixtures/`. `legacy-server.js` is a hand-written 2025-era server (`initialize`, sessions, cursors, optional bearer check). `stateless-server.js` is a 2026-era server built on `@modelcontextprotocol/server`. Both can be stopped and restarted on the same port.

## Capability providers

A downstream server can implement the capability-provider contract (version 1). It offers higher-level capabilities through three reserved tools, `cp_list`, `cp_describe` and `cp_invoke`, and the gateway lists them as `<serverId>.<itemId>` capabilities. Enable it per server with `capabilityProvider: true`. A server that declares the contract but has the flag off is treated as an ordinary server. A provider that is missing the contract tools, or declares an unsupported version, is reported as `degraded` with a reason in `healthReasons`. Its plain tools keep working. The full contract is in [docs/capability-provider-v1.md](../docs/capability-provider-v1.md).
