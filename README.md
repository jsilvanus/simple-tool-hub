# toolhub

A small Node.js (ESM) tool hub and companion MCP gateway:

- **ToolHub portal** (root): a landing page of tool cards grouped into **sections** (apps and MCP servers), **guide** pages that can embed videos stored locally or in S3-compatible storage, Tunnus service discovery, and an admin console backed by a JSON state file (no SQL database required). See [docs/plan.md](docs/plan.md).
- **MCP Gateway** (`gateway/`): a separate Node.js service (`toolhub-gateway`) exposing a single MCP Streamable HTTP endpoint (`{BASE_PATH}/mcp`) in front of static and Tunnus-discovered downstream MCP servers, with optional Tunnus OAuth 2.1, capability pinning, connected accounts, and PostgreSQL persistence. See [gateway/README.md](gateway/README.md) and [docs/mcp-gateway-plan.md](docs/mcp-gateway-plan.md).

## Quick start (ToolHub portal)

```bash
npm install
cp toolhub.config.example.js toolhub.config.js   # optional; falls back to empty config
npm start                                        # http://localhost:3000
npm test && npm run lint && npm run typecheck
```

Requires Node.js `>=22` (Docker images and CI run Node 24). For the MCP Gateway, see [gateway/README.md](gateway/README.md).

## Configuration

`toolhub.config.js` (path via `TOOLHUB_CONFIG`; optional when `TOOLHUB_CONFIG` is unset and the default file is absent) default-exports:

| Key | Meaning |
|---|---|
| `name`, `logo?`, `lang?` | Title, logo URL, `<html lang>` |
| `labels?` | Override UI strings (`signIn`, `signOut`, `admin`, `guide`, `guides`, `noTools`, `signedInAs`, `signedOut`, `back`, `forbidden`, `notFound`) |
| `basePath?` | URL prefix, e.g. `/hub` (the `BASE_PATH` env wins) |
| `adminGroups?` | Groups allowed to access `/admin` and `/api/admin/*` when `AUTH_MODE=oidc`/`tunnus` (default `['admins']`; `ADMIN_GROUPS` env wins) |
| `stateFile?` | Path to JSON state file for discovery sources and manual apps (default `<configDir>/data/toolhub-state.json`; `TOOLHUB_STATE_FILE` env wins) |
| `discoveries?` | Initial Tunnus discovery sources `[{ id?, name?, url, enabled?, section?, mcpSection?, groups? }]` (merged with `TUNNUS_DISCOVERY_URLS`) |
| `sections[]` | `{ id, title, description?, order? }`; shown in `order`, empty sections hidden (the `mcps` section always shows the MCP Gateway card) |
| `tools[]` | `{ slug, title, description?, icon?, url, section, groups?, groupSets?, newTab?, guide?, manifestUrl?, module?, kind? }` |
| `guidesDir?` | Directory of Markdown guides (relative to the config file) |

`url` may be relative (resolved against the base path) or absolute (an externally deployed app), and defaults to `/<slug>/` when `module` is set. `kind` is `'app'` (default) or `'mcp'`. `groups` restricts a tool to users with at least one of them; omitted means any signed-in user. With `manifestUrl`, the hub fetches `{ title, description }` JSON at start and every 10 minutes and overlays it; configured values stay if the fetch fails.

## Environment

See [.env.example](.env.example). Variables read by the portal:

- **Server**: `PORT` (default `3000`), `BASE_PATH`, `TOOLHUB_CONFIG`, `LOG_LEVEL` (default `info`), `METRICS_BEARER_TOKEN` (`/metrics` returns `404` when unset)
- **Auth**: `AUTH_MODE=none|oidc|tunnus` (`tunnus` is an alias for `oidc`), `SESSION_SECRET` (`>= 32` chars, required for `oidc`/`tunnus`), `COOKIE_SECURE` (`true`/`false`, defaults to `OIDC_REDIRECT_URI` starting with `https://`), `OIDC_ISSUER_URL`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_CLIENT_AUTH` (`post` default | `basic`), `OIDC_REDIRECT_URI`, `OIDC_POST_LOGOUT_REDIRECT_URI`, `OIDC_GROUPS_CLAIM` (default `groups`)
- **Admin & Discovery**: `ADMIN_GROUPS` (comma-separated, default `admins`), `TOOLHUB_STATE_FILE` (default `<configDir>/data/toolhub-state.json`), `TUNNUS_DISCOVERY_URLS` (comma-separated), `DISCOVERY_REFRESH_MS` (default `300000`, minimum `10000`)
- **Storage**: `STORAGE_DRIVER=local|s3`, `STORAGE_LOCAL_DIR` (default `./media`), `S3_ENDPOINT`, `S3_REGION` (default `us-east-1`), `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_FORCE_PATH_STYLE`, `S3_URL_TTL_SECONDS` (default `3600`)

## Auth

`AUTH_MODE=oidc` (or `AUTH_MODE=tunnus`) makes the hub an OIDC client (code flow + PKCE) of any standard provider. Register redirect URI `OIDC_REDIRECT_URI` (`{origin}{BASE_PATH}/auth/callback`) and make the ID token carry a `groups` claim (name configurable with `OIDC_GROUPS_CLAIM`). The session is a stateless signed cookie (HttpOnly, SameSite=Lax, `Path={BASE_PATH}`, Secure when `OIDC_REDIRECT_URI` is https or `COOKIE_SECURE=true`), valid 8 hours.

Set `OIDC_POST_LOGOUT_REDIRECT_URI` to `{origin}{BASE_PATH}/auth/signed-out` (a public page with a sign-in link) and register it with the provider. `OIDC_CLIENT_AUTH` is `post` (default) or `basic`. For a working setup against the Tunnus provider see [docs/tunnus.md](docs/tunnus.md).

`GET {BASE_PATH}/auth/check` is a forward-auth endpoint: `200` with `X-Toolhub-User-Email` and `X-Toolhub-User-Groups`, or `401`. See [docker-compose.example.yml](docker-compose.example.yml).

## Discovery, catalog & admin console

- **Tunnus discovery**: polls configured discovery URLs (`/api/v1/discovery` with `/discovery` fallback and `ETag`/`If-None-Match` support), filters by environment, and maps apps and MCP servers (including `ui_url`/`mcp_url` and `metadata.mcp`) into `apps` (`Applications`) and `mcps` (`MCP Servers`) sections.
- **Admin console**: `GET {BASE_PATH}/admin` (HTML UI) and `{BASE_PATH}/api/admin/*` (JSON API: `/api/admin/state`, `/api/admin/discoveries`, `/api/admin/discoveries/:id/sync`, `PATCH`/`DELETE /api/admin/discoveries/:id`, `POST /api/admin/apps`, `PATCH`/`DELETE /api/admin/apps/:id`) manage Tunnus discovery sources, environment filters, and manual app/MCP entries persisted in `TOOLHUB_STATE_FILE`. Access requires a user in `ADMIN_GROUPS` when auth is enabled (open when `AUTH_MODE=none`).
- **Catalog & UI**: `GET {BASE_PATH}/api/catalog` returns `{ apps, mcps, discoveries }` filtered for the current user (`401` when unauthenticated under `oidc`/`tunnus`). The landing page includes a card/compact/list view switcher and a `Tool Hub MCP Gateway` card in the `mcps` section pointing to `{BASE_PATH}/mcp` with copy-to-clipboard buttons.

## Guides and video

Put `name.md` files in `guidesDir`; they appear at `{BASE_PATH}/guides/name`. Front matter:

```yaml
---
title: Getting started
description: Shown on the card
section: help          # section id; lists the guide on the landing page
groups: [staff]        # optional
video: videos/intro.mp4
poster: videos/intro.jpg
captions:
  - en=videos/intro.en.vtt
---
```

Use `::video[key]` on its own line to place a video inline. Raw HTML in Markdown is escaped. Only media keys named by the guide can be served.

Storage: `STORAGE_DRIVER=local` streams from `STORAGE_LOCAL_DIR` with HTTP Range support (development). `STORAGE_DRIVER=s3` redirects to a short-lived presigned URL on S3/MinIO (`S3_ENDPOINT`, `S3_BUCKET`, credentials; path-style addressing is on by default when an endpoint is set). Upload with e.g. `mc cp intro.mp4 myminio/toolhub-media/videos/`.

## Adding a tool

- **Link / Admin**: add an entry to `tools` in config, register a manual app/MCP in `{BASE_PATH}/admin`, or publish the service in Tunnus discovery.
- **Module**: set `module` to a package or a file relative to the config. It exports `manifest` and `createRouter(ctx)`; the hub mounts it at `{BASE_PATH}/<slug>/` behind the tool's group check. See [examples/hello-module.js](examples/hello-module.js).

## Ops, containers & CI

- **Portal endpoints**: `GET {BASE_PATH}/health`; `GET {BASE_PATH}/metrics` (Prometheus, needs `Authorization: Bearer $METRICS_BEARER_TOKEN`, `404` when unset); Pino JSON logs.
- **Containers**: `Dockerfile` builds the ToolHub portal (`node:24-alpine`, port `3000`, `/app/data` state directory) and `gateway/Dockerfile` builds the MCP Gateway (`node:24-alpine`, port `3000`).
- **GitHub Actions workflows**:
  - `.github/workflows/ci.yml`: runs `lint`, `typecheck`, and `test` for both the portal and `gateway/` (with PostgreSQL 16 `TEST_DATABASE_URL`) on Node 24.
  - `.github/workflows/image.yml`: builds `Dockerfile` on `main` (ignoring `gateway/**`, `docs/**`, `*.md`) and pushes `ghcr.io/<owner>/simple-tool-hub` (`latest`, `main`, `<sha>`).
  - `.github/workflows/gateway-image.yml`: builds `gateway/Dockerfile` on `main` when `gateway/**` changes and pushes `ghcr.io/<owner>/simple-tool-hub-gateway` (`latest`, `main`, `<sha>`).
  - `.github/workflows/tunnus-e2e.yml` & `.github/workflows/gateway-e2e.yml`: run live OIDC/OAuth integration tests against a `tunnus` container and PostgreSQL 16.
