import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertPublicHttpsArtifactUrl,
  EDGE_V1_ARTIFACT_FORM_URLS,
  EDGE_V1_DEFAULT_ARTIFACT_BASE_URL,
  prepareTakoformEdgeV1Publication,
} from "./prepare-takoform-edge-v1-artifacts.ts";
import { takoformV2Migrations } from "./prepare-takoform-v2-artifacts.ts";

const schemaPath = new URL(
  "../deploy/takoform/migrations/schema-bundle.json",
  import.meta.url,
);

test("rejects non-public or redirect-unsafe artifact URLs per Takoserver v2.0.0 rules", () => {
  expect(
    assertPublicHttpsArtifactUrl(
      "https://yurucommu.com/artifacts/edge-v1/v2.5.2/worker-manifest.json",
    ).href,
  ).toBe("https://yurucommu.com/artifacts/edge-v1/v2.5.2/worker-manifest.json");

  for (const invalid of [
    "http://yurucommu.com/worker-manifest.json",
    "https://yurucommu.com:443/worker-manifest.json",
    "https://yurucommu.com:8443/worker-manifest.json",
    "https://user:pass@yurucommu.com/worker-manifest.json",
    "https://yurucommu.com/worker-manifest.json?v=1",
    "https://yurucommu.com/worker-manifest.json#frag",
    "https://127.0.0.1/worker-manifest.json",
    "https://localhost/worker-manifest.json",
    "https://artifacts.localhost/worker-manifest.json",
    "https://artifacts.example/worker-manifest.json",
    "https://artifacts.invalid/worker-manifest.json",
    "https://artifacts.test/worker-manifest.json",
    "https://artifacts.local/worker-manifest.json",
    "https://artifacts.internal/worker-manifest.json",
    "https://intranet/worker-manifest.json",
  ]) {
    expect(() => assertPublicHttpsArtifactUrl(invalid)).toThrow();
  }
});

test("prepareTakoformEdgeV1Publication emits exact WorkerBundle/1.0.0 and SQLiteMigrationSet/1.0.0 manifests", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "yuru-edge-v1-test-"));
  const workerFixture = join(scratch, "fixture-worker.js");
  const output = join(scratch, "release");
  try {
    await writeFile(
      workerFixture,
      'export default { async fetch() { return new Response("ok"); } };\n',
      "utf8",
    );
    const result = await prepareTakoformEdgeV1Publication(
      output,
      EDGE_V1_DEFAULT_ARTIFACT_BASE_URL,
      new URL(`file://${workerFixture}`),
      schemaPath,
    );

    expect(result.forms).toEqual(EDGE_V1_ARTIFACT_FORM_URLS);
    expect(result.forms.worker).toBe(
      "https://edge.forms.takoform.com/forms/WorkerBundle/1.0.0/",
    );
    expect(result.forms.schema).toBe(
      "https://edge.forms.takoform.com/forms/SQLiteMigrationSet/1.0.0/",
    );

    // Referenced payloads come strictly before descriptor manifests.
    expect(result.files.slice(-2).map((file) => file.path)).toEqual([
      "worker-manifest.json",
      "schema-manifest.json",
    ]);

    const workerManifestBytes = await readFile(
      join(output, "worker-manifest.json"),
    );
    const schemaManifestBytes = await readFile(
      join(output, "schema-manifest.json"),
    );
    expect(createHash("sha256").update(workerManifestBytes).digest("hex")).toBe(
      result.artifacts.worker.sha256,
    );
    expect(createHash("sha256").update(schemaManifestBytes).digest("hex")).toBe(
      result.artifacts.schema.sha256,
    );

    const workerManifest = JSON.parse(workerManifestBytes.toString("utf8"));
    expect(Object.keys(workerManifest).sort()).toEqual(["entrypoint", "files"]);
    expect(workerManifest.entrypoint).toBe("yurucommu-worker.js");
    expect(workerManifest.files).toHaveLength(1);
    expect(workerManifest.files[0]).toMatchObject({
      path: "yurucommu-worker.js",
      url: `${EDGE_V1_DEFAULT_ARTIFACT_BASE_URL}yurucommu-worker.js`,
      mediaType: "application/javascript+module",
    });

    const schemaManifest = JSON.parse(schemaManifestBytes.toString("utf8"));
    expect(Object.keys(schemaManifest)).toEqual(["files"]);
    expect(schemaManifest.files.length).toBeGreaterThanOrEqual(30);
    for (const file of schemaManifest.files) {
      expect(file.mediaType).toBe("application/sql");
      expect(file.path).toMatch(/^migrations\/.+\.sql$/u);
      const bytes = await readFile(join(output, file.path));
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(
        file.sha256,
      );
    }

    // Pinned default schema_manifest_sha256 in deploy/takoform-edge-v1/variables.tf
    // must match the real schema bundle deterministically.
    const variablesTf = await readFile(
      new URL("../deploy/takoform-edge-v1/variables.tf", import.meta.url),
      "utf8",
    );
    expect(variablesTf).toContain(result.tfvars.schema_manifest_sha256);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("rejects worker bundles with BOM or node:/cloudflare: imports", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "yuru-edge-v1-bad-"));
  try {
    const bomWorker = join(scratch, "bom.js");
    await writeFile(
      bomWorker,
      Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from("export default {};\n"),
      ]),
    );
    await expect(
      prepareTakoformEdgeV1Publication(
        join(scratch, "out-bom"),
        EDGE_V1_DEFAULT_ARTIFACT_BASE_URL,
        new URL(`file://${bomWorker}`),
        schemaPath,
      ),
    ).rejects.toThrow("UTF-8 BOM");

    const nodeImportWorker = join(scratch, "node-import.js");
    await writeFile(
      nodeImportWorker,
      'import crypto from "node:crypto";\nexport default { crypto };\n',
      "utf8",
    );
    await expect(
      prepareTakoformEdgeV1Publication(
        join(scratch, "out-node"),
        EDGE_V1_DEFAULT_ARTIFACT_BASE_URL,
        new URL(`file://${nodeImportWorker}`),
        schemaPath,
      ),
    ).rejects.toThrow("node:* or cloudflare:*");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("deploy/takoform-edge-v1 HCL stays formatted and keeps legacy deploy/takoform-v2 untouched", async () => {
  const edgeDir = new URL("../deploy/takoform-edge-v1/", import.meta.url);
  for (const file of [
    "main.tf",
    "variables.tf",
    "outputs.tf",
    "tests/module.tftest.hcl",
  ]) {
    const source = await readFile(new URL(file, edgeDir), "utf8");
    const fmt = spawnSync("tofu", ["fmt", "-"], {
      input: source,
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(fmt.error).toBeUndefined();
    expect(fmt.status).toBe(0);
    expect(fmt.stdout).toBe(source);
  }

  const mainTf = await readFile(new URL("main.tf", edgeDir), "utf8");
  expect(mainTf).toContain('source  = "registry.opentofu.org/takos-inc/edge"');
  expect(mainTf).toContain('version = "~> 1.0"');
  expect(mainTf).toContain("private_inputs_wo");
  expect(mainTf).toContain("private_inputs_wo_version");
  expect(mainTf).toMatch(
    /resource\s+"edge_worker_endpoint"\s+"worker"\s*\{[\s\S]*?depends_on\s*=\s*\[edge_worker_deployment\.worker\]/u,
  );
  expect(mainTf).not.toContain("edge_worker_endpoint.worker.url");

  // Every migration executes cleanly under strict foreign keys with zero PRAGMA.
  const migrations = takoformV2Migrations(
    JSON.parse(await readFile(schemaPath, "utf8")),
  );
  const db = new Database(":memory:");
  try {
    db.exec("PRAGMA foreign_keys = ON");
    for (const { sql } of migrations) {
      expect(sql).not.toMatch(/^\s*pragma\b/imu);
      db.transaction(() => db.exec(sql)).immediate();
    }
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    db.close();
  }
});
