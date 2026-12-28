# Using the MCP gateway with Tunnus

The MCP gateway (`gateway/`) is an OAuth 2.1 protected resource whose authorization server is
[Tunnus](https://github.com/jsilvanus/tunnus). AI clients sign in to Tunnus and call the gateway's
`/mcp` endpoint with the resulting access token. This page lists what to configure at Tunnus. It
describes the Tunnus code as it is in the repository it was checked against (oidc-provider 9.13.x).
Anything Tunnus does not support yet is marked **Gap**.

Placeholders below: `id.example.org` is the Tunnus host, `gateway.example.org` the gateway host, and
`/gateway` the gateway's `BASE_PATH`.

## 1. What the gateway checks

The gateway accepts an access token only when all of these hold (`gateway/src/auth/jwt.js`):

- it is a JWT signed with RS256 by a key from the issuer's JWKS;
- `iss` equals the gateway's `OIDC_ISSUER` exactly, so Tunnus's `ISSUER` with no trailing slash;
- `aud` contains the gateway's `GATEWAY_RESOURCE_URL`, the public URL of `/mcp`;
- `exp` and `nbf` hold, with 60 seconds of clock skew;
- `sub` is present.

The gateway does not check the `scope` claim. Groups come from the token's `groups` claim or, if
the token has none, from the userinfo endpoint (section 5).

## 2. Resource indicator for the gateway (RFC 8707)

A client asks for a token for the gateway with the `resource` parameter set to the gateway's
`/mcp` URL. Tunnus issues the token with that value as `aud`, but only if it allows that resource
for the client. Tunnus allows a resource in two ways (`createResourceServerInfoResolver` in `src/oidc/provider.js`):

**a. `allowed_resources` on the client.** Add the gateway URL to the client's list. This works for
seeded clients (`CLIENTS_FILE` or the admin API):

```json
{
  "client_id": "example-assistant",
  "redirect_uris": ["https://assistant.example.org/callback"],
  "token_endpoint_auth_method": "none",
  "grant_types": ["authorization_code", "refresh_token"],
  "allowed_resources": ["https://gateway.example.org/gateway/mcp"]
}
```

Tunnus accepts an `allowed_resources` entry only as an https URL, or as `http://localhost` /
`http://127.0.0.1` for local tests (`src/clients/validate.js`).

**b. `MCP_RESOURCE_URL` on Tunnus.** Set it to the gateway URL:

```
MCP_RESOURCE_URL=https://gateway.example.org/gateway/mcp
```

Every client may then request this resource, including clients registered by metadata document
(section 3), which have no `allowed_resources` entry. It is a single value. When it is unset, Tunnus
uses `<ISSUER>/mcp`. Setting it makes the gateway a resource that any client which can sign in to
Tunnus may request a token for, so treat it as a trust decision.

A request for a resource the client may not use is refused by Tunnus with `invalid_target`.

## 3. How AI clients register

The MCP authorization specification prefers Client ID Metadata Documents (CIMD) over dynamic client
registration. Tunnus has both paths in different states:

**CIMD: supported, with conditions.** Tunnus enables oidc-provider's OAuth Client ID Metadata
Document feature (draft-02) only when `MCP_OAUTH_ENABLED=true` or `MCP_ENABLED=true`. The discovery
document then advertises `client_id_metadata_document_supported`. The code imposes these rules
(`oidc-provider/lib/helpers/client_id_metadata_document.js`):

- the `client_id` must be an `https://` URL with a path;
- the document served at that URL must contain a `client_id` equal to the URL;
- `token_endpoint_auth_method` must not be `client_secret_basic`, `client_secret_post` or
  `client_secret_jwt`; a public client uses `none` with PKCE;
- the document must not contain `client_secret`;
- redirect URIs and other web URIs in the document must be `https://` URLs;
- Tunnus fetches the document from the server itself, with a 2.5 second timeout. The fetch is
  refused when the host resolves to a special-use address (loopback, RFC 1918, link-local, and similar).
  The client's metadata must therefore be served from a public address;
- the cache follows `Cache-Control: max-age`, clamped to 30 seconds through 24 hours.

Tunnus does not restrict which hosts may serve metadata documents: `allowFetch` and `allowClient`
both return `true` by default, and Tunnus does not override them.

A CIMD client has no entry in `CLIENTS_FILE`, so the seeding options that apply to seeded clients do
not apply to it: `allowed_resources`, `first_party` (no consent screen) and `always_include_groups`
(section 5). Use `MCP_RESOURCE_URL` for the gateway resource, and expect a consent screen the first
time a user grants a CIMD client.

**Seeded clients: supported.** Register the AI client in `CLIENTS_FILE` or the admin API as in
section 2. Use this path for clients you run yourself and for tests.

**Dynamic client registration:** not checked for this page, so it is not described here.

**Gap: CIMD cannot be exercised on a loopback test instance.** The https requirement and the
special-use address guard make it impossible for a Tunnus on `127.0.0.1` to fetch a metadata document
served from `127.0.0.1`. The gateway's live test (`gateway/test/e2e`, workflow `gateway-e2e`) therefore
uses a seeded client. A CIMD test needs a public https host for the metadata document.

## 4. Scopes and refresh tokens

Request `openid groups` for a plain sign-in. Add `offline_access` only with a refresh token: Tunnus
issues one when the client's `grant_types` include `refresh_token` and the request has
`offline_access` together with `prompt=consent` (see `docs/deployment.md`, "Clients"). The gateway
does not need refresh tokens; a client that keeps its access token past one hour asks again.

The `mcp` scope exists only when `MCP_OAUTH_ENABLED` or `MCP_ENABLED` is `true`. The gateway does
not require it.

The gateway advertises `openid groups mcp` in the `WWW-Authenticate` challenge (`scope`) and in
`scopes_supported` of the protected resource metadata. Clients should request all three. Without
`groups`, a token has no groups claim and no userinfo groups, so with `GATEWAY_GROUPS` set every
user gets `403`.

## 5. The groups claim and the userinfo fallback

Tunnus puts a `groups` claim in the access token when either:

- the request's scope includes `groups`, or
- the client is seeded with `always_include_groups: true` (`src/oidc/provider.js`, the access-token
  customizer).

The claim lists the user's groups in Tunnus, so `GATEWAY_GROUPS` should name Tunnus group names.

When the access token has no `groups` claim, the gateway calls the userinfo endpoint with the
access token and reads `groups` from the response. The userinfo response includes `groups` only when
the token was granted the `groups` scope (the claim mapping in `src/oidc/provider.js`). The gateway
caches the answer for 60 seconds per token and rejects a userinfo `sub` that differs from the token's.

**Consequence for CIMD clients:** `always_include_groups` is not available to them, so the AI client
must request `groups` explicitly. Otherwise the token has no groups, and the userinfo fallback has no
groups to return. With `GATEWAY_GROUPS` set, such a user gets `403`.

**Gap:** Tunnus has no way to make a CIMD client's groups claim unconditional.

## 6. Checklist

1. `ISSUER` on Tunnus equals `OIDC_ISSUER` on the gateway, with no trailing slash.
2. The gateway URL is allowed as a resource: `allowed_resources` on each seeded client, or
   `MCP_RESOURCE_URL` for every client.
3. For CIMD clients, `MCP_OAUTH_ENABLED=true` on Tunnus, the metadata document is served over https
   from a public address, and the AI client requests `openid groups`.
4. `GATEWAY_RESOURCE_URL` on the gateway is `https://<host>` + `BASE_PATH` + `/mcp`, and the same string
   is the resource the client requests.
5. A test login yields a token whose `aud` is the gateway URL and whose `groups` claim is present.
   `gateway/test/e2e/run.js` performs that check against a real Tunnus.

## 7. Subject identifiers (`sub`)

Tunnus does not pseudonymise `sub` per client. It has no `subjectTypes` setting and no pairwise mapping:
`findAccount` in `src/oidc/provider.js` returns the account's internal user id as `sub`, and the same id
goes into every ID token, access token and logout token. The gateway's MCP access tokens and its browser
login therefore carry the same `sub` for the same person. The gateway relies on that: sessions, audit rows and
the group cache are keyed by `sub`.

Consequence: if Tunnus ever starts pairwise subjects, the browser client and the MCP resource will see different
`sub` values, and the gateway must then map them through a stable claim, not through email.

## 8. The browser client and back-channel logout (gateway account pages)

The gateway's account pages are a second, confidential client, separate from the AI clients in section 3.
It signs users in with the authorization code flow and PKCE (S256). The gateway verifies the ID token with
`openid-client`. It does not use the access token, so it needs no `resource`.

### 8.1 Client settings

Register it as a seeded client (`CLIENTS_FILE` or the admin API). The values follow from the gateway's
behaviour (`gateway/src/account/index.js`, `gateway/src/auth/browser-oidc.js`):

```json
{
  "client_id": "gateway-browser",
  "client_secret": "${GATEWAY_BROWSER_CLIENT_SECRET}",
  "token_endpoint_auth_method": "client_secret_post",
  "grant_types": ["authorization_code"],
  "response_types": ["code"],
  "redirect_uris": ["https://gateway.example.org/gateway/auth/callback"],
  "backchannel_logout_uri": "https://gateway.example.org/gateway/auth/backchannel-logout",
  "first_party": true
}
```

- `token_endpoint_auth_method`: the gateway sends the secret in the form body (`client_secret_post`).
- `grant_types`: only `authorization_code`. The gateway does not use refresh tokens.
- `redirect_uris`: the gateway's `OIDC_REDIRECT_URI`, exactly. With `GATEWAY_ACCOUNT_PATH` set, its path is `<BASE_PATH><GATEWAY_ACCOUNT_PATH>/auth/callback`.
- `backchannel_logout_uri`: `https` is required (Tunnus accepts `http` only for `localhost` or `127.0.0.1`).
  Tunnus posts to it with a 5-second timeout and treats any non-2xx answer as a failure.
- `first_party: true`: no consent screen for the gateway's own sign-in (as for other first-party clients).
- `allowed_resources`: not needed. The browser client does not request a resource.
- `backchannel_logout_session_required`: leave unset. Tunnus stores this flag but does not read it when it
  sends logout tokens, and its logout tokens never carry `sid`.
- `always_include_groups`: not needed. The browser login reads only `sub` and `email`.

The gateway requests the scope `openid email`. Tunnus returns `email` for that scope (`src/oidc/provider.js`).

### 8.2 Logout token

Tunnus signs a logout token with its active key (RS256, `kid` in the header). Its payload (`src/oidc/backchannel.js`):

- `iss` (the issuer, no trailing slash), `aud` (the client id), `sub` (the account id), `iat`, `jti`;
- `events`, with `http://schemas.openid.net/event/backchannel-logout` set to `{}`. For a revoked app, Tunnus also
  sets `https://tunnus.fi/event/mcp-revoke`, which the gateway ignores;
- no `exp`, no `sid`, no `nonce`.

The gateway accepts such a token when its `iat` is at most 5 minutes old, and keeps the `jti` for 6 minutes
(`LOGOUT_TOKEN_MAX_AGE_SECONDS`, `CLOCK_SKEW_SECONDS` in `gateway/src/auth/backchannel.js`). The
form field is `logout_token`, posted as `application/x-www-form-urlencoded`.

### 8.3 When Tunnus sends it

Tunnus dispatches back-channel logout in three places, and only these:

1. A user revokes the gateway in their Tunnus account page. Tunnus sends one logout token for that client.
2. An administrator disables the user. Tunnus revokes the user's sessions and sends a logout token to every client
   with a grant for them (`dispatchAllBackchannelLogouts`, reason `admin_disabled`).
3. The automatic disable job, which does the same as 2.

Tunnus does not send it on sign-out from Tunnus, or on an RP-initiated logout. A gateway browser session that
the user ends in Tunnus alone therefore stays valid until it expires (8 hours) or the user signs out at the gateway.

### 8.4 What the gateway does with it

`POST <BASE_PATH>/auth/backchannel-logout` answers `200` when the token is applied, `400` when it is invalid or
replayed, and `503` when the issuer's keys cannot be fetched. On success it deletes that `sub`'s browser sessions and
drops its cached group lookups. Access tokens already issued remain valid until their own expiry. See
`gateway/README.md`, "Account pages and browser login".

## 9. Gaps

- CIMD metadata hosts cannot be on loopback or a private network, and Tunnus has no allow-list of
  metadata hosts.
- `MCP_RESOURCE_URL` is one value. Other gateway deployments need `allowed_resources` on seeded clients.
- CIMD clients cannot be given `allowed_resources`, `first_party` or `always_include_groups` by
  metadata alone.
- The gateway's `/.well-known/oauth-protected-resource/mcp` document is served under `BASE_PATH`.
  AI clients find it through the `resource_metadata` parameter of the `WWW-Authenticate` challenge,
  which the gateway sends on every `401`. See the proxy note in `gateway/README.md`.
- Tunnus sends back-channel logout to the gateway only in the three cases in section 8.3. It does not
  send it when a user signs out of Tunnus or when a relying party logs out through Tunnus's end-session endpoint.
- Tunnus's connected-services API for showing a user's gateway grants is planned in the Tunnus
  repository and is not available yet.
- Tunnus does not send back-channel logout on sign-out or RP-initiated logout (section 8.3).
- `backchannel_logout_session_required` is stored but not used by Tunnus.
- Tunnus has no pairwise subject identifiers (section 7). A change there would need a mapping in the gateway.

## 10. Connected-account providers (phase 8)

A connected account is a gateway user's account at a provider that the gateway calls on the user's behalf.
Tunnus can be one of them only after the phase 10 spike (refresh tokens for a `resource`); the settings
below apply to any OAuth 2.0 or OIDC provider. The gateway's setup is in `gateway/README.md`,
"Connected accounts".

### 10.1 Client settings at the provider

Register the gateway as a confidential client with the provider. Use one client for all connected-account
providers of one provider, and one redirect URI per provider:

- Redirect URI: `https://<gateway host><BASE_PATH><GATEWAY_ACCOUNT_PATH>/account/callback/<provider id>`, exactly (the
  account path is empty unless `GATEWAY_ACCOUNT_PATH` is set). The gateway
  sends this value at the authorization and the token request, so it must match character for character.
- Grant types: `authorization_code`, plus `refresh_token` when the provider issues refresh tokens (use
  `offline_access` or the provider's equivalent in `scopes`).
- Client authentication: `client_secret_post` or `client_secret_basic`. The secret is named by
  `clientSecretEnv` in the config and read from the environment.
- PKCE: S256 is sent by default. A provider that rejects PKCE needs `usePkce: false`; a provider that
  requires it needs nothing.
- Resource indicators (RFC 8707): if the provider supports them, the downstream server's URL goes in
  the config's `resource`. The provider then issues tokens for that resource.

### 10.2 Checks the gateway makes

- Discovery providers (`issuer`): the metadata must name the issuer that is configured, exactly.
  If it advertises `authorization_response_iss_parameter_supported`, the callback must carry `iss`
  (RFC 9207), and the gateway checks it.
- A callback without a valid state, or for another user or browser session, is refused before any
  request to the provider.
- An ID token, when the provider sends one, is checked for issuer, audience, expiry and nonce. A
  provider without `openid` needs `userinfoEndpoint` (explicit endpoints) or userinfo in its metadata,
  so the gateway can learn the account's subject.

### 10.3 What happens when the provider revokes access

- The provider rejects the refresh token (`invalid_grant`): the account becomes
  `reauthorization_required` and the user is asked to connect it again on the account page.
- The provider is unreachable or answers with a server error: nothing changes and the next call tries
  again.
- The user signs out of the gateway (back-channel logout): the accounts are suspended, not removed, and
  no token is used until the user signs in again.

Revocation at the provider is best effort on disconnect; the gateway deletes its copy first.

### 10.4 Agent accounts

When the user signs in to Tunnus as an agent (an ID token with `account_type` = `agent`), the connected
account is stored with `is_agent` set. Such an account shows the agent's `name` claim as its label when
the agent has no email, instead of its subject id.

While an agent account exists for a provider, in any state, the AI sees only the agent accounts for that
provider: the user's own accounts for it are hidden from tool lists, readiness, the account choice of an
invoke and the direct tools. A suspended or reauthorization_required agent therefore hides them too, and the
service answers as needing a connection (reconnect) rather than using the person's rights. The own accounts
come back only when the user disconnects the agent on the account page. The account page still lists every
account.

For the agent's name to reach the gateway, the Tunnus provider must request the `profile` scope (Tunnus sends
the agent's `name` claim only with it), as well as `openid` and `email`.
