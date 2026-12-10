# Direct Cloudflare OpenTofu Module (`deploy/cloudflare`)

`deploy/cloudflare` deploys Yurucommu directly into a user's Cloudflare account using the official `cloudflare/cloudflare` provider (`5.19.1`), without going through a Takoform Host or Takoserver. It implements the same product resource contract ([`deploy/product-resources.json`](../product-resources.json)) as [`deploy/takoform-edge-v1`](../takoform-edge-v1/README.md).

## Resources Provisioned

| Role | Cloudflare Resource | Worker Binding |
| --- | --- | --- |
| HTTP service | Worker (named from `app_url` or `worker_name`) | — |
| SQL database | D1 (`<project_name>-db`, no read replication) | `DB` |
| Key-value store | Workers KV (`<project_name>-kv`) | `KV` |
| Media storage | R2 (`<project_name>-media`) | `MEDIA` |
| Delivery queue | Queue (`<project_name>-delivery`) | `DELIVERY_QUEUE` |
| Dead-letter queue | Queue (`<project_name>-delivery-dlq`) | `DELIVERY_DLQ` |
| Queue consumers | Worker consumer on each queue | `queue` handler |
| Scheduled retention | Hourly Cron Trigger (`0 * * * *`) | `scheduled` handler |
| Public URL | `workers.dev` or Workers Custom Domain | `APP_URL` |
| Encryption key & session salt | `random_bytes` (or caller-supplied secrets) | `ENCRYPTION_KEY`, `YURUCOMMU_SESSION_HASH_SALT` |

When `app_url` is `https://<name>.<subdomain>.workers.dev` and `worker_name` is omitted, the Worker name defaults to `<name>` while D1, KV, R2, and Queues use `project_name`. For custom domains, `worker_name` defaults to `project_name`. Preconditions reject mismatched explicit worker names or `workers.dev` subdomains.

The Worker runs on `YURUCOMMU_RUNTIME_LANE=cloudflare` (native D1/KV/R2/Queue bindings) with the same compatibility date and flags as [`wrangler.jsonc`](../../wrangler.jsonc) and no Durable Objects.

## Automatic Bundled D1 Migrations

Because `cloudflare/cloudflare` creates D1 databases but does not execute SQL migrations, this module enables `YURUCOMMU_APPLY_BUNDLED_MIGRATIONS=true` so the Worker applies migrations before handling requests:

- Migrations come from [`deploy/takoform/migrations/schema-bundle.json`](../takoform/migrations/schema-bundle.json) (generated from the locked `@takosjp/yurucommu-core` package, including the D1-safe `0003` rebuild) and are embedded into the Worker at build time.
- Uses the shared `yurucommu_migrations` ledger table (matching `@takosjp/yurucommu-core` and `wrangler.jsonc`).
- Each migration file executes atomically in a single D1 `batch` transaction with its ledger insert first; concurrent isolates safely roll back on the primary-key constraint so each file applies exactly once.
- On failure (or unreadable ledger), the transaction rolls back cleanly, HTTP requests receive `503 schema_unavailable` (`Retry-After: 5`), Queue batches back off (`60s` -> `4m` -> `16m` -> `1h`) via `retryAll`, Cron throws for the next run, and diagnostics log under `yurucommu.schema.failed`.
- Forward-only and opt-in: disabled by default in root `main.tf`, `wrangler.jsonc`, and Takoform Hosts, and rejected if combined with `YURUCOMMU_RUNTIME_LANE=portable`.
- **D1 30-second query limit**: Keep individual migration files fast enough to finish within D1's 30-second per-batch limit. Back up production data before applying upgrades marked stop-the-world in [`yurucommu-core/migrations/README.md`](https://github.com/takos-inc/yurucommu-core/blob/main/migrations/README.md).

## Inputs & Owner Assignment

- `app_url` (required): Public HTTPS origin (`https://<name>.<subdomain>.workers.dev` or custom domain). In Takosumi installs, Takosumi registers a Takosumi Accounts OIDC client against `<app_url>/api/auth/callback/takos` and injects issuer/client ID/redirect URI variables.
- `cloudflare_zone_id` (optional): Required only for a custom domain (disables `workers.dev` so the instance has a single canonical origin). Requires Cloudflare token permissions for Workers Scripts Write plus Zone Read/DNS access on that zone.
- `notification_push_gateway_url` (optional): Push gateway URL for native mobile apps (browser Web Push requires no gateway).
- **Owner claim**: On Takosumi installs, `@takosjp/yurucommu-core` `>= 4.2.1` grants initial ownership only to a signed Takosumi Accounts `app_role = "owner"` claim. `allow_unpinned_owner_claim` defaults to `false` and is only an escape hatch for manual OpenTofu deployments with non-Takosumi OIDC issuers.
- **Secrets**: `ENCRYPTION_KEY` and `YURUCOMMU_SESSION_HASH_SALT` are generated once via `random_bytes` if omitted; supply existing values when adopting an existing instance and never rotate them casually on a live instance.

## Direct OpenTofu Usage

```bash
bun install --frozen-lockfile
bun run build:worker
bun scripts/prepare-cloudflare-source.ts
cd deploy/cloudflare
export CLOUDFLARE_API_TOKEN="..." # Workers Scripts, D1, KV, R2, Queues edit + account/subdomain read
tofu init
tofu apply \
  -var cloudflare_account_id="<account-id>" \
  -var cloudflare_workers_subdomain="<workers-dev-subdomain>" \
  -var project_name="<name>" \
  -var app_url="https://<name>.<workers-dev-subdomain>.workers.dev" \
  -var auth_password_hash="<PBKDF2 salt:hash or bootstrap token>"
```

`prepare-cloudflare-source.ts` verifies the built Worker embeds the schema runner and all migrations before staging `.generated/yurucommu-worker.js`. Note that `tofu destroy` deletes the Worker, D1 database, KV namespace, Queues, and R2 bucket (R2 must be empty before deletion).

## Verification

`bun run check` verifies:

- `tofu validate` and mock-provider plan-only `tofu test` in `deploy/cloudflare/`
- SQL statement splitter and migration runner unit tests against SQLite
- `smoke:release-d1-schema`: real Miniflare D1 migration under concurrency and first sign-in on the built Worker
