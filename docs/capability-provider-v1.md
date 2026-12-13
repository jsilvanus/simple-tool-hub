# Capability-provider contract, version 1

Status: specification for phase 11 of [mcp-gateway-plan.md](mcp-gateway-plan.md). Normative
words (MUST, SHOULD, MAY) are used as in RFC 2119.

A **capability provider** is an ordinary MCP server that offers higher-level capabilities
through three reserved tools instead of (or next to) its own plain tools. The gateway lists the
provider's capabilities in its catalogue as if they were tools, and routes calls to them through
the provider. One level of nesting only: a provider's capabilities are never providers
themselves.

The contract uses only plain MCP tools, so any server built with any SDK or protocol revision
can implement it.

## 1. Enabling a provider

The administrator enables the contract per server with `capabilityProvider: true` in the gateway
config. The config flag is the only switch: the gateway never treats a server as a provider
because the server says so.

A provider SHOULD also declare the contract, so that a misconfiguration is visible:

```json
{ "capabilities": { "extensions": { "io.github.jsilvanus/capability-provider": { "version": 1 } } } }
```

in its `server/discover` result (2026-07-28) or `initialize` result (2025-11-25). Servers whose
SDK cannot declare extensions MAY omit it.

On each discovery of a server with `capabilityProvider: true` the gateway checks:

- the server's tool list contains `cp_list`, `cp_describe` and `cp_invoke`; otherwise the server's
  health becomes `degraded` with reason `provider_contract_missing` and no provider capabilities
  are listed (its plain tools still are);
- if the extension is declared with a `version` other than `1`, the same `degraded` state with
  reason `provider_version_unsupported`.

If the extension is declared but the config flag is off, the gateway logs one warning per
discovery and treats the server as an ordinary server.

## 2. Reserved tools

The three reserved tools are never catalogued as capabilities themselves and are never callable
by AI clients through the gateway. A server that is not a provider may have tools with these
names; they are then ordinary tools.

All three return their payload in `structuredContent`. A text `content` block MAY be added for
humans; the gateway ignores it for `cp_list` and `cp_describe`.

### 2.1 `cp_list`

Input: `{ "cursor"?: string }`.

Output (`structuredContent`):

```json
{
  "version": 1,
  "items": [
    {
      "id": "loans.renew",
      "title": "Renew loans",
      "description": "Renews all loans that can be renewed.",
      "inputSchema": { "type": "object", "properties": {} },
      "outputSchema": { "type": "object" },
      "annotations": { "readOnlyHint": false, "destructiveHint": false },
      "requiresAccount": "library"
    }
  ],
  "nextCursor": "opaque"
}
```

- `version` MUST be `1`.
- `id` MUST match `^[a-z0-9_.-]{1,64}$` and be unique within the provider.
- `title` (string, ≤ 200 chars) and `description` (string) are required; `inputSchema` is
  required and MUST be a JSON Schema object with `"type": "object"`.
- `outputSchema`, `annotations` (same fields as MCP tool annotations) and `requiresAccount` are
  optional.
- `requiresAccount` names a connected-account provider id in the gateway config (component 7 of
  the plan). It says the capability works only when the user has an account there.
- Items MUST be returned in a stable order. `nextCursor` is absent on the last page.

The gateway follows `nextCursor` up to 50 pages or 1 000 items in total; beyond that it stops,
logs a warning, and keeps what it has.

An invalid item (bad id, missing field, wrong type) is dropped with a warning; the rest of the
page is kept. A malformed page (no `items` array, wrong `version`) fails the whole listing and
counts as a failed discovery for health purposes.

### 2.2 `cp_describe`

Input: `{ "id": string }`. Output: one item in the `cp_list` item shape (without paging fields),
or a tool error (§2.4). The gateway uses it only to re-check a single capability on demand; the
catalogue is built from `cp_list`.

### 2.3 `cp_invoke`

Input: `{ "id": string, "arguments": object }`. Output: an ordinary `CallToolResult`
(`content`, optional `structuredContent`, optional `isError`), passed through to the AI client
under the same rules and size limit as a plain tool result.

The provider MUST re-check, on every call, that the caller may use the capability and that its
prerequisites hold. The gateway's own checks do not replace the provider's.

### 2.4 Errors

Provider-level failures are tool results with `isError: true` and
`structuredContent: { "error": <code>, "message"?: string }`. Codes:

| Code | Meaning |
|---|---|
| `unknown_capability` | No capability with that id (or not visible to this caller). |
| `invalid_arguments` | Arguments rejected by the provider. |
| `account_required` | The capability needs a connected account the caller does not have. |
| `forbidden` | The caller may not use this capability. |
| `unavailable` | Temporarily unavailable; the client may retry later. |

Unknown codes are treated as `unavailable`. JSON-RPC errors from the reserved tools are handled
like any downstream protocol error (translated to a tool error, plan component 4).

## 3. Gateway behaviour

- **Ids.** A provider capability's gateway id is `<serverId>.<itemId>`. If it collides with a
  plain tool id of the same server, the plain tool wins and the provider item is dropped with a
  warning.
- **Catalogue.** Provider items become capability records with `source: "provider"`. They go
  through the same sanitising, size caps, pinning, change detection, approval and per-user
  filtering as plain tools. `tools.allow`, `tools.deny` and per-tool `groups` match on the item
  id (the part after `<serverId>.`).
- **Refresh.** `cp_list` is called after `tools/list` on every discovery of the server.
  A `notifications/tools/list_changed` from the provider triggers a refresh of both.
- **Describe.** `describe_capability` answers from the catalogue, like for plain tools.
- **Invoke.** `invoke_capability` re-checks gateway permissions, validates `arguments` against
  the pinned `inputSchema`, and then calls `cp_invoke` with `{ id: <itemId>, arguments }`, using
  the server's configured downstream auth. Timeouts, size cap, rate limits and audit apply as
  for plain tools; the audit record carries the gateway capability id.
- **Readiness.** An item with `requiresAccount` is `ready` only once connected accounts exist
  (phase 9) and the user has a usable account for that provider; then the readiness and hand-off
  rules of plan component 8 apply. Until phase 9 is built, such items are listed with readiness
  `unavailable` and invoking them returns a tool error with `status: "unavailable"`.
- **Identity.** The gateway does not add the user's identity to `cp_*` arguments or `_meta`.
  A provider learns who the user is only through the downstream credential (for example a
  per-user token in `auth: { mode: 'user' }`).

## 4. Conformance tests (phase 11)

A fixture provider in `gateway/test/fixtures/` with: two pages of items, one plain tool, one item
colliding with that tool, one invalid item, one item with `requiresAccount`, one destructive
item. Tests cover detection (flag on/off, tools missing, wrong version), paging and caps,
pinning and change approval for provider items, filtering by item id, invoke routing, error
code mapping, and an end-to-end nested discovery through `/mcp`.
