# Yurucommu

Yurucommu is a self-hostable, single-owner social network for feeds, stories, profiles, communities, and direct messages, with ActivityPub federation across compatible servers.

Each instance has one human owner. Subaccounts are purpose-specific profiles owned by that person, not co-owners. See [Single-owner model](docs/product/single-owner.md) for authentication and data boundaries.

This repository contains the SolidJS/Vite web client, Worker entrypoint, local mock API, provider-neutral [resource contract](deploy/product-resources.json), deployment adapters, and the `yurucommu.com` static site.

## Features

- Feed posts, replies, reactions, bookmarks, and search
- 24-hour image and video stories
- Configurable-visibility profiles and communities
- Direct messages with individuals and communities
- In-app notifications and built-in Web Push (RFC 8291/8292)
- ActivityPub federation (follows, posts, boosts, replies, DMs, communities)

## Launch Configurations

| Target | Entry Point | Storage & Runtime |
| --- | --- | --- |
| Local development (mock) | `bun run dev:mock` | In-memory (cleared on exit) |
| Local development (real API) | `bun run dev` + `.env.example` | Connects to existing API (`YURUCOMMU_DEV_PROXY_TARGET`) |
| Docker Compose (self-host) | [`deploy/docker/`](deploy/docker/README.md) | Bun server + SQLite WAL + local volume (`/data`) |
| Takoform Edge v2 / Takosumi | [`deploy/takoform-edge-v2/`](deploy/takoform-edge-v2/README.md) | Takoserver or any Takoform v1 Host (`takos-inc/edge` `~> 2.0`) |
| Cloudflare via Takosumi / OpenTofu | [`deploy/cloudflare/`](deploy/cloudflare/README.md) | Your Cloudflare D1, R2, Workers KV, and Queues (auto-migrating Worker) |
| Cloudflare direct self-host | Root [`main.tf`](main.tf) or [`wrangler.jsonc`](wrangler.jsonc) | Your Cloudflare D1, R2, Workers KV, and Queues (operator-managed schema) |

### 1. Local Development

Install [Bun](https://bun.sh/) (`>= 1.3`) and start the UI with the built-in mock API:

```bash
bun install
bun run dev:mock
```

Open <http://localhost:5173>. To start signed out:

```bash
YURUCOMMU_MOCK_AUTH=signed-out bun run dev:mock
```

To point the Vite dev server at an existing Yurucommu API (see [`.env.example`](.env.example)):

```bash
YURUCOMMU_DEV_PROXY_TARGET=http://localhost:8787 bun run dev
```

### 2. Docker Compose (Self-Host)

Run Yurucommu as a single non-root (`bun`) container backed by SQLite WAL and a persistent volume via the product-owned entrypoint (`deploy/docker/server.ts`), with automatic migrations and fail-closed secret/auth validation:

```bash
cp deploy/docker/.env.example deploy/docker/.env
# Generate ENCRYPTION_KEY and YURUCOMMU_SESSION_HASH_SALT with `openssl rand -hex 32`,
# uncomment AUTH_PASSWORD_HASH (or configure OIDC), and set APP_URL in deploy/docker/.env
docker compose -f deploy/docker/compose.yml up -d --build
```

The container binds `127.0.0.1:3000` by default (`YURUCOMMU_BIND_HOST`) and health-checks `/readyz`. Verify with `curl -fsS http://127.0.0.1:3000/readyz`. See [`deploy/docker/README.md`](deploy/docker/README.md) for persistence, reverse-proxy (`TAKOS_TRUST_PROXY`), and backup notes.

### 3. Takoform Edge v2 / Takosumi v2.6 (Recommended)

Pass the canonical repository URL and Edge v2 module path to Takosumi's `/install` screen (matching [`.well-known/tcs.json`](.well-known/tcs.json)):

```text
https://app.takosumi.com/install?git=https%3A%2F%2Fgithub.com%2Ftakos-inc%2Fyurucommu.git&path=deploy%2Ftakoform-edge-v2
```

`deploy/takoform-edge-v2` targets any Takoform v1 (`takoform.com/v1`) Host implementing Edge Forms `2.0.0` (including Takoserver at `https://api.takoserver.com`) using `takos-inc/edge` (`~> 2.0`). `variables.tf` pins the immutable Edge `2.0.0` Worker and SQLite migration manifests by URL and SHA-256 digest, the Worker runs natively on Cloudflare-aligned bindings without a v1 shim, and secrets are delivered via write-only `private_inputs_wo` so they are never stored in `edge_worker` state.

For CLI deployment (`tofu -chdir=deploy/takoform-edge-v2 apply`), Takoserver requires `TAKOFORM_ENDPOINT`, `TAKOFORM_TOKEN`, and an active `TAKOFORM_ALLOWANCE_ID` with an explicit spending cap. See [`deploy/takoform-edge-v2/README.md`](deploy/takoform-edge-v2/README.md).

### 4. Cloudflare Workers (OpenTofu or Wrangler)

- **Managed/direct OpenTofu (`deploy/cloudflare/`)**: Provisions Worker, D1, R2, KV, Queues, and hourly Cron using `cloudflare/cloudflare` `5.19.1` and enables automatic bundled D1 schema migration (`YURUCOMMU_APPLY_BUNDLED_MIGRATIONS=true`). See [`deploy/cloudflare/README.md`](deploy/cloudflare/README.md).
- **Manual OpenTofu (`main.tf`)**: Compatibility root module (`enable_cloudflare_resources` and `enable_cloudflare_worker_script` default to `false`). Requires explicit `session_hash_salt`, `encryption_key`, and either `auth_password_hash` or OIDC configuration; operator manages D1 migrations separately.
- **Direct Wrangler (`wrangler.jsonc`)**: Connects the built Worker (`bun run build:worker` -> `dist/yurucommu-worker.js`) to existing Cloudflare D1, R2, KV, and Queues. Set `ENCRYPTION_KEY`, `YURUCOMMU_SESSION_HASH_SALT`, and `AUTH_PASSWORD_HASH` (or OIDC secrets) via `wrangler secret put` — never commit secrets or put `YURUCOMMU_SESSION_HASH_SALT` in plaintext `vars`. Keep `YURUCOMMU_SESSION_HASH_SALT` unchanged across updates so active sessions remain valid.

## Data & Runtime Architecture

| Role | Responsibility | Cloudflare Mapping |
| --- | --- | --- |
| SQL database | Actors, posts, follows, DMs, notifications | D1 |
| Object storage | Post, story, and profile media | R2 |
| Key-value store | Sessions, rate limits, canonical origin pin | Workers KV |
| Delivery queues | Asynchronous ActivityPub delivery and dead-letter queue | Queues (`DELIVERY_QUEUE`, `DELIVERY_DLQ`) |
| Scheduler | Hourly retention sweep | Cron Trigger (`0 * * * *`) |
| HTTP service | Embedded SPA and server API | Worker |

The server engine, ActivityPub implementation, and SQL migrations are owned by `@takosjp/yurucommu-core`; typed client calls come from `@takosjp/yurucommu-api`.

## Notifications

In-app notifications work out of the box. Browser Web Push (RFC 8291/8292) is built into the Worker: VAPID keys are derived deterministically from `ENCRYPTION_KEY` and advertised via `GET /api/notifications/pushers/config` (`web_push_instance_public_key`). No external push gateway or manual VAPID key is required for browsers.

For native mobile push notifications, optionally configure `notification_push_gateway_url` (and `notification_push_gateway_token` when the gateway requires authentication).

## Verification & Checks

Run the complete portable repository gate before committing:

```bash
bun run check
```

This runs Prettier (`fmt:check`), TypeScript (`lint`), core release floor validation (`check:core-release`), OpenTofu validation and tests (`check:opentofu`), unit/integration tests, Worker build (`dist/yurucommu-worker.js`, gitignored), and native Miniflare release smokes (artifact, federation, foreign wire ID, SSRF, and D1 schema). Requires Bun `>= 1.3`, Node `>= 22`, and OpenTofu `>= 1.11`.

Additional checks:

```bash
bun run check:site                                      # verify site-src/ -> site/ parity and formatting
bun run smoke:release-browser -- dist/yurucommu-worker.js  # full Chrome E2E against built Worker
docker compose -f deploy/docker/compose.yml config      # validate Docker Compose config (requires ENCRYPTION_KEY & YURUCOMMU_SESSION_HASH_SALT)
```

## Troubleshooting

- **Health & readiness**: Check `GET /healthz` (inspect both `status` and `missingBindings`) and `GET /readyz` (returns `503` if `DB`, `KV`, `APP_URL`, `ENCRYPTION_KEY`, `YURUCOMMU_SESSION_HASH_SALT`, or an auth method is missing).
- **Every request fails**: Verify `YURUCOMMU_SESSION_HASH_SALT` is set as a non-blank secret (development fallback values are rejected).
- **Sign-in fails**: Verify `AUTH_PASSWORD_HASH` (no boundary whitespace) or OIDC issuer/client ID/callback URL/owner subject, plus a valid 64-hex `ENCRYPTION_KEY`.
- **Federation stalled**: Inspect `DELIVERY_QUEUE` / `DELIVERY_DLQ` consumers and error logs before manually retrying.
- **Maintainer deploys**: Inspect release/deploy surface contracts without side effects via `bun run deploy -- --contract`.

## Repository Guide

- [`src/`](src/) — SolidJS web application and Worker runtime helpers
- [`scripts/`](scripts/) — Build, smoke tests, mock server, and deploy entrypoints
- [`deploy/docker/`](deploy/docker/) — Self-hosted Docker Compose configuration
- [`deploy/takoform-edge-v2/`](deploy/takoform-edge-v2/) — Takoform v1 / Edge Forms `2.0.0` module (`takos-inc/edge` `~> 2.0`)
- [`deploy/cloudflare/`](deploy/cloudflare/) — Direct Cloudflare OpenTofu module (auto-migrating D1)
- [`main.tf`](main.tf) and [`wrangler.jsonc`](wrangler.jsonc) — Manual Cloudflare self-host configs
- [`site-src/`](site-src/) and [`site/`](site/) — `yurucommu.com` static site source and generated output ([`site/DEPLOY.md`](site/DEPLOY.md))
- [`docs/`](docs/) — Product ownership, integration, and qualification notes

## Security & License

- **Security**: Each instance enforces a single-owner trust model ([`docs/product/single-owner.md`](docs/product/single-owner.md)), fail-closed session/auth validation, SSRF-hardened ActivityPub federation, and write-only `private_inputs_wo` secrets on Edge v2. See [`SECURITY.md`](SECURITY.md) for vulnerability reporting.
- **License**: AGPL-3.0-only. See [`LICENSE`](LICENSE).
