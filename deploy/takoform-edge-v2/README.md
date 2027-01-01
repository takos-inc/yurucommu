# Yurucommu on `takos-inc/edge` `~> 2.0`

This OpenTofu module deploys Yurucommu onto any Takoform v1 (`takoform.com/v1`) Host implementing Edge Forms `2.0.0` using provider `registry.opentofu.org/takos-inc/edge` (`~> 2.0`, including Takoserver at `https://api.takoserver.com`).

## Resources Provisioned

- `edge_sqlite_database` (`DB`) and `edge_sqlite_migration` (Host-managed forward-only SQL migrations)
- `edge_kv_namespace` (`KV`) and `edge_object_bucket` (`MEDIA`)
- `edge_queue` (`DELIVERY_QUEUE`, `DELIVERY_DLQ`)
- `edge_worker` (atomic blue/green updates, write-only `private_inputs_wo` + `private_inputs_wo_version`, native `D1Database`/`KVNamespace`/`R2Bucket`/`Queue` bindings, and Host-assigned `url` and `hostname`)
- `edge_queue_consumer` (both consumers) and `edge_cron_trigger` (`0 * * * *`)

The Host chooses the name that a queue batch carries, so the module passes `queueName` from each Queue's output to the Worker as `DELIVERY_QUEUE_NAME` and `DELIVERY_DLQ_NAME`. A plan for a new install shows both values as known after apply. The Worker refuses a batch from any other queue and leaves its messages for a retry.

Because Edge Forms `2.0.0` exposes open `workerd` runtime interfaces directly, Yurucommu runs its standard native Worker bundle (`YURUCOMMU_RUNTIME_LANE = "cloudflare"`) with no Edge v1 translation shim.

## Artifact Wire Format and Direct HTTP 200 Hosting

Edge `2.0.0` Hosts fetch `Worker/2.0.0` and `SQLiteMigration/2.0.0` manifests and referenced files anonymously with `redirect: "manual"` and `accept-encoding: identity` over public DNS HTTPS:

- No `3xx` redirects (GitHub Releases `releases/download` 302 redirects are rejected).
- No `Content-Encoding` other than absent or `identity`.
- Strict JSON manifests:
  - `worker-manifest.json`: `{ "entrypoint": "yurucommu-worker.js", "files": [{ "path", "url", "sha256", "moduleType": "esm" }] }`
  - `schema-manifest.json`: `{ "files": [{ "path": "migrations/...", "url", "sha256" }, ...] }`

`deploy/takoform-edge-v2/variables.tf` pins the descriptor manifests to one exact 40-character `takos-inc/yurucommu` Git commit. Each manifest also pins its Worker and migration payload URLs to an exact source commit. The site release lane checks those Git objects against the local artifacts, rebuilds the current Worker, verifies the manifest digests, and stages the versioned yurucommu.com mirror as an archive. Runtime installs do not depend on the website mirror.

### Preparing payload and descriptor commits

The manifest commit and payload commit can differ. First prepare local payload files and digests with `--publication-inventory`. Raw GitHub mode returns `PENDING_DESCRIPTOR_COMMIT` with paths and SHA-256 values but no URLs or tfvars. Commit the Worker and migration payloads at an immutable payload commit `A`. Re-run preparation with `A` as the raw GitHub base so the generated manifests point to that payload commit, then commit only the generated `worker-manifest.json` and `schema-manifest.json` at descriptor commit `B`.

After both commits are present in the local Yurucommu Git object store, verify the exact two-commit pair and obtain tfvars:

```bash
bun scripts/prepare-takoform-edge-v2-artifacts.ts \
  "$TMPDIR/verified-edge-v2" \
  "https://raw.githubusercontent.com/takos-inc/yurucommu/$PAYLOAD_COMMIT/deploy/takoform-edge-v2/artifacts/" \
  --tfvars --descriptor-commit="$DESCRIPTOR_COMMIT"
```

`--descriptor-commit` must be one exact lowercase 40-character Git commit SHA. Verification reads local Git objects only: the payload commit must contain every referenced Worker/migration byte, and the descriptor commit must contain the generated manifest bytes. Missing objects or mismatches fail without fetching. Raw GitHub `--tfvars` is refused until this verification succeeds; default and `--publication-inventory` output remains pending and omits manifest URLs. Non-GitHub HTTPS preparation and the exported preparation API keep their existing behavior.

Use `--build` to generate the Worker first, or `--worker-file=<local-path>` to prepare an already built Worker explicitly. Build diagnostics go to stderr so stdout remains one JSON document. Verification needs both commits in the local object store; a configured Git origin is not required. Other raw GitHub owners or artifact paths are rejected.

Do not use a moving `main` URL in a newly generated manifest. Prepare a new payload source commit first, then point the manifest payload URLs at that commit and update the descriptor digests. Keep prior published versions in `release.lock.json` append-only; an unpublished candidate stays out of that lock until its publication readback is complete.

All referenced files (`yurucommu-worker.js` and `migrations/*.sql`) and descriptor manifests (`worker-manifest.json`, `schema-manifest.json`) are committed under `deploy/takoform-edge-v2/artifacts/` so Hosts fetch them over HTTPS with HTTP `200`, zero redirects, and `identity` encoding.

## Sign-In and Write-Only Secrets

All secrets (`ENCRYPTION_KEY`, `YURUCOMMU_SESSION_HASH_SALT`, optional CLI `AUTH_PASSWORD_HASH`, and optional `YURUCOMMU_NOTIFICATION_PUSH_GATEWAY_TOKEN`) are delivered via OpenTofu write-only `private_inputs_wo` + `private_inputs_wo_version` and are never written to `edge_worker` state.

- Takosumi OIDC install: Takosumi wires `takosumi_accounts_issuer_url`, `takosumi_accounts_client_id`, and `takosumi_accounts_owner_sub` (forwarded to `TAKOSUMI_ACCOUNTS_ISSUER_URL`, `TAKOSUMI_ACCOUNTS_CLIENT_ID`, and `OIDC_OWNER_SUB`) with no password stored in Takosumi. `ENCRYPTION_KEY` and `YURUCOMMU_SESSION_HASH_SALT` are generated once via `random_bytes`.
- CLI password and zero-secret state: supply `encryption_key` (64 lowercase hex chars), `session_hash_salt`, and `auth_password_hash` via `TF_VAR_*` or a secret manager; `random_bytes` count drops to `0`, leaving zero secret material in OpenTofu state.
- Secret rotation: pass updated secret values and increment `private_inputs_version` (for example `"2"`). OpenTofu sends a full `privateInputs` replacement to `edge_worker` and the Host activates the updated revision atomically.

## CLI Quickstart

Takoserver meters Edge `2.0.0` resources against an organization Settlement Allowance with an explicit spending cap. Set `TAKOFORM_ALLOWANCE_ID` alongside `TAKOFORM_ENDPOINT` and `TAKOFORM_TOKEN` before running `tofu apply`:

```bash
export TAKOFORM_ENDPOINT="https://api.takoserver.com"
export TAKOFORM_TOKEN="<your-host-token>"
export TAKOFORM_ALLOWANCE_ID="<your-allowance-id>"
export TF_VAR_auth_password_hash="<your-admin-password>"
export TF_VAR_encryption_key="$(openssl rand -hex 32)"
export TF_VAR_session_hash_salt="$(openssl rand -hex 32)"

tofu -chdir=deploy/takoform-edge-v2 init
tofu -chdir=deploy/takoform-edge-v2 apply
```

## Resume on a New Settlement Allowance

The default `resource_allowance_id = ""` leaves every resource's `allowance_id` null, so ordinary initial installs continue to use the provider's `TAKOFORM_ALLOWANCE_ID`. For an existing installation, explicitly set `resource_allowance_id` to a new, already authorized Allowance ID. The module applies it to all ten Edge resources without changing their resource UIDs. Set `TAKOFORM_ALLOWANCE_ID` to the same new ID for the provider's fallback, and keep the existing state and all secret inputs unchanged.

To reactivate the Worker on the new Allowance, also advance `private_inputs_version` once. This makes the provider send a full write-only Worker input replacement while the other nine resources receive billing-only updates:

```bash
export TAKOFORM_ALLOWANCE_ID="<new-authorized-allowance-id>"
export TF_VAR_resource_allowance_id="$TAKOFORM_ALLOWANCE_ID"
export TF_VAR_private_inputs_version="<next-version>"

tofu -chdir=deploy/takoform-edge-v2 plan -out=resume.tfplan
tofu -chdir=deploy/takoform-edge-v2 apply resume.tfplan
tofu -chdir=deploy/takoform-edge-v2 plan
```

Review the saved plan before applying: all ten resources should update in place, with no replacement or deletion. The last plan should have no changes; confirm the Worker URL and retained app data through the Host after activation. Do not use the published Edge provider v2.0.0 backed by SDK v1.0.2 for this operation: it rejects billing-only changes on Forms without spec updates. Use a provider release that includes the billing-only update fix, once available. A failed or ambiguous apply requires state and Host readback before another attempt.

## Validation

```bash
tofu -chdir=deploy/takoform-edge-v2 init -backend=false
tofu -chdir=deploy/takoform-edge-v2 validate
tofu -chdir=deploy/takoform-edge-v2 test
```
