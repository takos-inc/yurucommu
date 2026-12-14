# Yurucommu on `takos-inc/edge` `1.0.1`

This OpenTofu module deploys Yurucommu onto any Takoform v1 (`takoform.com/v1`) Host implementing Edge Forms `1.0.0` using provider `takos-inc/edge` `~> 1.0` (locked at `1.0.1`, including managed Takoserver at `https://api.takoserver.com`).

## Resources provisioned

- `edge_module_worker` — portable Worker identity
- `edge_sqlite_database`, `edge_sqlite_migration_set`, `edge_sqlite_migration_application` — relational DB and Host-managed SQL migrations
- `edge_kv_namespace` (`KV`) and `edge_object_bucket` (`MEDIA`)
- `edge_at_least_once_queue` (`DELIVERY_QUEUE`, `DELIVERY_DLQ`)
- `edge_worker_bundle`, `edge_worker_version` (using `private_inputs_wo` + `private_inputs_wo_version`), and `edge_worker_deployment`
- `edge_worker_endpoint` (`depends_on = [edge_worker_deployment.worker]`) — assigns the canonical `https://v1-<uid>.apps.takoserver.com/` URL once the deployment is active; Yurucommu automatically pins its public origin on first request (or uses optional `var.app_url` when supplied)
- `edge_queue_consumer` (both consumers) and `edge_worker_cron_trigger` (`0 * * * *`), each depending on `edge_worker_deployment.worker`

## Artifact wire format & direct HTTP 200 hosting

Production Takoserver `v2.0.0` fetches `WorkerBundle/1.0.0` and `SQLiteMigrationSet/1.0.0` artifacts with `redirect: "manual"` and `accept-encoding: identity` on a public DNS HTTPS hostname:

- **No 3xx redirects** (GitHub Releases `releases/download` 302 redirects are rejected).
- **No `Content-Encoding` other than absent / `identity`**.
- **Strict JSON manifests** (not `.tgz`):
  - `worker-manifest.json`: `{ "entrypoint": "yurucommu-worker.js", "files": [{ "path", "url", "sha256", "mediaType": "application/javascript+module" }] }`
  - `schema-manifest.json`: `{ "files": [{ "path": "migrations/...", "url", "sha256", "mediaType": "application/sql" }, ...] }`

`deploy/takoform-edge-v1/variables.tf` pins the immutable `v2.5.2` Edge v1 artifact manifests (`https://yurucommu.com/artifacts/edge-v1/v2.5.2/worker-manifest.json` and `schema-manifest.json`). Release `v2.5.4` intentionally reuses these exact immutable `v2.5.2` Edge v1 artifacts because the compiled Worker bundle and SQL schema are unchanged.

Build the exact publishable artifact directory and verify SHA-256 digests:

```bash
bun scripts/prepare-takoform-edge-v1-artifacts.ts \
  /tmp/yurucommu-edge-v1-artifacts \
  https://yurucommu.com/artifacts/edge-v1/v2.5.2/ \
  --build \
  --publication-inventory
```

Upload the referenced files (`yurucommu-worker.js` and `migrations/*.sql`) before the descriptor manifests (`worker-manifest.json`, `schema-manifest.json`) to an immutable public HTTPS static origin returning HTTP 200 with zero redirects.

For the official `yurucommu.com` release origin, `bun run deploy -- yurucommu-site --environment=production` automatically stages `site/` plus `/artifacts/edge-v1/v<package-version>/` into a temporary directory (never committing generated Worker bytes to Git), verifies SHA-256 parity with `deploy/takoform-edge-v1/variables.tf` before upload, and verifies zero-redirect `accept-encoding: identity` HTTP 200 readbacks after upload. Because Cloudflare Pages deploys replace the full directory snapshot, retaining historical artifact versions across future app releases requires an append-only R2 public bucket or Pages Function backed by R2.

## Sign-in & write-only secrets

All secrets (`ENCRYPTION_KEY`, `YURUCOMMU_SESSION_HASH_SALT`, optional CLI `AUTH_PASSWORD_HASH`, and optional `YURUCOMMU_NOTIFICATION_PUSH_GATEWAY_TOKEN`) are delivered via OpenTofu write-only `private_inputs_wo` + `private_inputs_wo_version` and are never written to `edge_worker_version` state.

- **Takosumi passwordless OIDC install**: Takosumi wires `takosumi_accounts_issuer_url`, `takosumi_accounts_client_id`, and `takosumi_accounts_owner_sub` (forwarded to `TAKOSUMI_ACCOUNTS_ISSUER_URL`, `TAKOSUMI_ACCOUNTS_CLIENT_ID`, and `OIDC_OWNER_SUB`) with zero passwords stored in Takosumi's database. `ENCRYPTION_KEY` and `YURUCOMMU_SESSION_HASH_SALT` are generated once automatically via `random_bytes`.
- **CLI password / zero-secret state**: supply `encryption_key` (64 lowercase hex chars), `session_hash_salt`, and `auth_password_hash` via `TF_VAR_*` or a secret manager; `random_bytes` count drops to `0`, leaving zero secret material in OpenTofu state.
- **Rotating secrets**: pass updated secret values and increment `private_inputs_version` (for example `"2"`). OpenTofu creates a new `edge_worker_version` (`create_before_destroy = true`), shifts `edge_worker_deployment` traffic to it, and retires the old version.

## CLI quickstart

### Allowance setup (required on Takoserver)

Takoserver meters `ModuleWorker`, `EdgeKVNamespace`, `SQLiteDatabase`, `ObjectBucket`, and `AtLeastOnceQueue` resources against an organization Settlement Allowance, even when staying within Takoserver's `$1.50/month` free personal org credit. Because of this, `takos-inc/edge` `1.0.1` requires an active `TAKOFORM_ALLOWANCE_ID` alongside `TAKOFORM_ENDPOINT` and `TAKOFORM_TOKEN`.

Before running `tofu apply` from the CLI:
1. Sign in to Takoserver (`https://api.takoserver.com`) and create a Personal Access Token (`TAKOFORM_TOKEN`).
2. Create or locate an active Allowance for your organization in Takoserver (via the Takoserver console or Allowances API) and copy its ID to `TAKOFORM_ALLOWANCE_ID`.

```bash
export TAKOFORM_ENDPOINT="https://api.takoserver.com"
export TAKOFORM_TOKEN="<your-host-token>"
export TAKOFORM_ALLOWANCE_ID="<your-allowance-id>"
export TF_VAR_auth_password_hash="<your-admin-password>"
export TF_VAR_encryption_key="$(openssl rand -hex 32)"
export TF_VAR_session_hash_salt="$(openssl rand -hex 32)"

tofu -chdir=deploy/takoform-edge-v1 init
tofu -chdir=deploy/takoform-edge-v1 apply
```

## Validation

```bash
tofu -chdir=deploy/takoform-edge-v1 init -backend=false -lockfile=readonly
tofu -chdir=deploy/takoform-edge-v1 validate
tofu -chdir=deploy/takoform-edge-v1 test
```
