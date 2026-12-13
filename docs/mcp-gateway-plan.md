# MCP Gateway — Tool Hub ecosystem extension plan

## Status and intent

This document proposes the next major extension to the Tool Hub ecosystem. It is an architectural plan, not an implementation specification or a claim that the gateway already exists.

The existing toolhub application remains the human-facing, server-rendered portal: it presents tools, guides and links, with visibility controlled by Tunnus groups. The proposed **MCP Gateway** is a separate backend service for AI clients. The portal may later provide the human-facing entry point for gateway information and account-management links, but it should not become the MCP protocol server itself.

The goal is to let an AI client connect to one MCP endpoint and discover and use a user's permitted capabilities across a managed collection of MCP servers. Users should not need to configure every downstream MCP server separately.

## Goals

- Provide one authenticated MCP endpoint for AI clients.
- Connect to multiple downstream MCP servers using their supported transports.
- Keep the AI-facing tool surface small and stable, rather than forwarding every downstream tool as a separate top-level tool.
- Support discovery of capabilities exposed by ordinary MCP servers and by higher-level capability providers.
- Route an invocation to the provider that owns the capability.
- Authenticate users to the gateway with Tunnus OIDC.
- Manage downstream provider OAuth connections separately, per gateway user and provider.
- Keep provider tokens and secrets inside the gateway; never return them to the AI client.
- Apply gateway access rules and re-check provider authorization at execution time.
- Make server registration and configuration an administrator responsibility.
- Keep the design compatible with a future hierarchy of capability providers without requiring deep recursive discovery in the first release.

## Non-goals for the first release

- Replacing the existing Tool Hub portal.
- Making Tunnus the OAuth identity provider for every downstream service.
- Forwarding a user's Tunnus identity or access token to downstream providers by default.
- Exposing every downstream MCP tool directly to the AI client.
- Semantic/vector search, embeddings or pgvector.
- Code Mode, MCP Apps, file staging, replicas or complex workflow orchestration.
- A general-purpose end-user server-registration interface.

## System boundary

Human user → existing Tool Hub portal (tool cards, guides, Tunnus group-based visibility, future gateway/account links).

AI client → MCP Gateway (single Streamable HTTP endpoint).

MCP Gateway → downstream MCP servers (ordinary MCP tools and capability-provider MCP servers).

The gateway and portal may share deployment conventions, Tunnus integration patterns and visual language, but should have separate runtime responsibilities and independently deployable services.

## Main components

### 1. Server Registry

Administrator-managed configuration of downstream MCP servers.

A registration should describe at least:

- Stable server identifier and display name.
- Transport type and connection configuration.
- Enabled/disabled state and operational metadata.
- Whether the server is an ordinary MCP tool server, a capability provider, or both.
- Gateway-side access policy, such as allowed Tunnus groups.
- Secret references, never plaintext credentials in ordinary configuration or logs.

The initial implementation should support local STDIO and remote Streamable HTTP connections. Legacy SSE can be considered only where an actual server requires it.

### 2. Downstream MCP Client Manager

Owns connections and protocol lifecycle for registered servers:

- Establish and close downstream MCP sessions.
- Discover ordinary MCP tools and their input schemas.
- Handle connection failures, timeouts and reconnection.
- Cache metadata with an explicit refresh/invalidation strategy.
- Keep provider-specific transport details out of the gateway's public MCP interface.

### 3. Capability Registry

Stores the gateway's catalogue of known capabilities and their source routes.

A capability record should identify:

- Stable capability identifier.
- Human-readable title, description and category/tags.
- Input schema and version where applicable.
- Owning server/provider and the route needed to invoke it.
- Discovery provenance and last refresh time.
- Any declared access requirements.

A capability is not necessarily a direct MCP tool. For a nested provider, the registry records a reference to the provider's capability and routes execution back to that provider.

### 4. Capability Discovery

The gateway should offer a small, predictable discovery interface to AI clients. The initial public surface should be based on three generic operations:

- search_capabilities: find capabilities using a query and optional context/filter.
- describe_capability: retrieve the full description and input schema for one capability.
- invoke_capability: invoke a selected capability with validated arguments.

Names may be adjusted to match MCP conventions during implementation, but the separation between search, description and invocation should remain.

The gateway should not initially expose hundreds of downstream tools as top-level tools. Generic discovery allows the AI client to inspect only the capabilities relevant to the current task.

An optional later feature is to expose dedicated MCP endpoints or tool sets for selected server groups. The generic gateway interface remains the default and compatibility surface.

### 5. Capability-provider contract and nested discovery

Some MCP servers are more than collections of fixed tools. They may expose a catalogue of higher-level actions that they discover and execute internally.

For example, a Semantic Web Action MCP could manage deterministic login and usage flows for a web application such as a library service. It might expose actions such as checking loans, renewing loans and paying fines. Those actions are capabilities owned by that provider, not independent servers.

The gateway must therefore discover both:

1. Ordinary tools advertised through the standard MCP tool list.
2. Capabilities advertised through an explicitly declared capability-provider contract.

A first version of the provider contract could declare a versioned protocol such as mcp-capabilities/v1 and identify the provider's discovery, description and execution operations. The exact wire schema is to be designed before implementation; this name is a proposal, not an existing standard.

Expected behaviour:

- During server registration or refresh, the gateway detects whether the server supports the capability-provider contract.
- The gateway retrieves the provider's capability catalogue and records its entries with source-provider routing information.
- When a user searches, the gateway combines the relevant catalogue with that user's current account readiness and access context.
- When a capability is invoked, the gateway routes the request to its owning provider.
- The provider remains responsible for its own internal workflow, including deterministic browser actions where applicable.
- The provider must revalidate access and prerequisites at execution time; a discovery result is not an authorization grant.

Start with one level of provider nesting. Keep identifiers and routing metadata extensible enough to permit deeper nesting later, but do not build arbitrary recursive federation into the MVP.

### 6. User identity and gateway authorization

The user authenticates to the gateway through Tunnus OIDC. The gateway uses the resulting subject and group claims to establish the gateway session and apply its own access rules.

Tunnus identity is not automatically forwarded to downstream MCP servers. The gateway is the boundary between the user's Tunnus identity and any separate provider account.

Gateway authorization should distinguish:

- Whether the user may access the gateway.
- Whether the user may discover a particular server or capability.
- Whether the user has connected a suitable downstream account.
- Whether the provider will authorize the requested operation at execution time.

Group restrictions should be enforced by the gateway and should not rely solely on hiding entries from discovery.

### 7. Connected Accounts and downstream OAuth

Downstream OAuth is a separate relationship from the user's Tunnus login.

Example flow for a library provider:

1. The user signs in to the MCP Gateway with Tunnus.
2. The user asks to use a library capability.
3. The gateway determines that no suitable library account is connected for this gateway user.
4. The gateway initiates the library provider's own OAuth authorization flow.
5. The user completes that flow and chooses the library identity/account to connect.
6. The gateway stores the provider's access and refresh tokens securely, associated with the authenticated gateway user and provider account.
7. Subsequent capability calls use those credentials; the provider sees the identity selected in its OAuth flow, not the user's Tunnus identity.

The model should permit multiple accounts for the same provider, such as a personal and an organisational account. Account selection must be explicit or governed by a clear user preference; it must not silently choose an unintended identity.

Security requirements:

- Encrypt provider tokens at rest using managed keys or an equivalent secret-management design.
- Keep tokens out of MCP tool results, prompts, logs, metrics and ordinary admin views.
- Bind OAuth state, callback and pending authorization to the correct gateway user, browser session and provider.
- Validate redirect URIs, state, issuer and token audience as appropriate to the provider.
- Handle refresh, expiry, revocation and reauthorization.
- Support disconnecting an account and deleting its stored credentials.
- Avoid logging authorization codes, access tokens, refresh tokens or sensitive provider responses.

### 8. Authorization and readiness in discovery

Discovery should distinguish capability availability from connected-account readiness. Suggested states include:

- **Ready**: a suitable connected account exists and the capability can be attempted.
- **Connect account**: the capability is offered and the user may use it, but no suitable provider account is connected.
- **Select account**: more than one connected account could be used.
- **Unavailable**: the capability is not offered or the user is not entitled to use it.

Do not describe missing credentials as a lack of authorization. Conversely, a connected account does not guarantee that every operation is permitted. The provider must make the final authorization decision when the operation is executed.

### 9. Tunnus account-page integration

The Tunnus account page may show the MCP Gateway as an authorized application, with a nested view of external services connected through it.

These are two different relationships:

- **User → MCP Gateway**: a Tunnus OIDC client/grant relationship, owned by Tunnus.
- **Gateway user → external provider account**: a provider OAuth connection, owned by the gateway.

The gateway remains the source of truth for external tokens, account selection and connection lifecycle. Tunnus should store only a limited metadata projection for display, such as provider name, safe/masked account label, status, last-updated time and a link to manage the connection in the gateway.

If the gateway reports connection-state changes to Tunnus, reports must be authenticated as the owning client and bound to the authenticated Tunnus subject and client. Tunnus must not trust an arbitrary subject supplied in a request body.

This account-page integration is metadata and account-management UX. It is not the capability catalogue and must not expose external credentials. See the separate Tunnus proposal: https://github.com/jsilvanus/tunnus/blob/main/docs/connected-integrations.md.

### 10. OAuth hand-off to the user

An AI client may initiate an action for which a provider account is not yet connected. The gateway needs a safe way to involve the human user.

Initial design direction:

- The gateway creates a short-lived, single-use pending authorization record bound to the gateway user and session.
- The gateway returns a user-facing authorization URL or equivalent hand-off information, not provider tokens.
- The user completes the provider flow in a browser.
- The gateway validates the callback and stores the connection.
- The AI client can retry the original capability request.

Investigate MCP elicitation and other supported client-mediated interaction mechanisms before finalizing the exact hand-off protocol. The design must also work when the AI client cannot open a browser itself; in that case, the Tool Hub or gateway account page can provide the human-facing route.

Do not assume that returning a URL alone completes authorization or that every MCP client supports browser hand-off.

## Persistence and deployment direction

Initial recommendation:

- Node.js with TypeScript.
- Official MCP SDK.
- Streamable HTTP as the gateway's external MCP transport.
- STDIO and Streamable HTTP as initial downstream transports.
- PostgreSQL for server configuration, capability catalogue/cache, user-to-provider account metadata, pending OAuth flows and audit metadata.
- A dedicated encryption/key-management approach for provider tokens.
- No pgvector or semantic-search infrastructure in the first release.
- Container-friendly deployment; support Podman-compatible workflows and avoid requiring Docker-specific runtime behaviour.
- Separate gateway deployment and configuration from the existing portal.

The gateway should define clear retention and deletion behaviour for cached provider metadata, OAuth state, audit records and disconnected accounts.

## Suggested implementation stages

### Stage 0 — Protocol and threat-model decisions

- Specify the capability-provider contract and versioning.
- Decide how capability identifiers and source routes are represented.
- Specify the browser OAuth hand-off and MCP-client interaction.
- Define token encryption, key rotation, state binding and disconnect behaviour.
- Define group and per-capability authorization semantics.
- Document audit events and sensitive-data exclusions.

### Stage 1 — Gateway foundation

- Create the separate gateway service and deployment.
- Implement Tunnus OIDC authentication.
- Implement administrator-managed server registry.
- Implement downstream MCP client manager for STDIO and Streamable HTTP.
- Discover ordinary MCP tools and schemas.
- Add health checks, structured logs and basic operational metrics.

### Stage 2 — Generic discovery and routing

- Implement capability registry.
- Implement search_capabilities, describe_capability and invoke_capability.
- Validate invocation arguments against the selected capability schema.
- Route calls to the correct downstream server.
- Enforce gateway permissions on discovery and invocation.
- Add integration tests with a small fixture MCP server.

### Stage 3 — Connected accounts

- Implement per-user provider account records.
- Implement secure provider OAuth authorization-code flows and callbacks.
- Store and refresh credentials securely.
- Support multiple accounts per provider and explicit account selection.
- Implement connect, reauthorize and disconnect states.
- Add a browser-based account-management page or equivalent human hand-off.

### Stage 4 — Capability providers

- Finalize and implement the versioned capability-provider contract.
- Discover and cache provider capabilities.
- Route descriptions and invocations back to their owning provider.
- Add a fixture provider and an end-to-end nested discovery test.
- Include user-specific readiness and account selection in discovery results.

### Stage 5 — Tunnus and Tool Hub integration

- Implement the metadata-only connected-integration reporting contract with Tunnus, if still needed after the account-page design is reviewed.
- Show the MCP Gateway and its connected-service metadata in the Tunnus account experience.
- Add appropriate Tool Hub links or guide pages for gateway access and account management.
- Keep the portal independent of gateway protocol and token storage.

### Later possibilities

- Dedicated group-specific MCP endpoints or curated tool sets.
- Semantic search and ranking once catalogue size and real usage justify them.
- Deeper provider nesting.
- Code Mode, MCP Apps, file staging and advanced workflow features.
- High availability, replicas and advanced observability.

## Open decisions

Resolve these during Stage 0 rather than silently assuming them:

1. Exact capability-provider protocol and discovery/execution schemas.
2. Whether dedicated group endpoints are needed alongside the generic gateway interface.
3. Which MCP client interaction mechanism is supported for browser OAuth hand-off.
4. Whether Tunnus needs live connection-state metadata or can link to gateway-managed account status.
5. Token encryption/key management and audit retention details.
6. Whether any real downstream server requires legacy SSE support.

## Architectural principles

- One gateway endpoint for the AI client; many managed providers behind it.
- Keep the AI-facing interface small, discoverable and stable.
- Keep provider-specific workflows with the provider that owns them.
- Treat capability discovery as catalogue information, never as final authorization.
- Keep Tunnus authentication distinct from downstream provider OAuth.
- Keep external credentials in the gateway and out of the AI conversation.
- Keep the existing Tool Hub portal lightweight and human-facing.
