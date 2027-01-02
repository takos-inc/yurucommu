import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertPublicHttpsArtifactUrl,
  edgeV2GitTfvars,
  EDGE_V2_ARTIFACT_FORM_URLS,
  prepareTakoformEdgeV2Publication,
  verifyTakoformEdgeV2GitPublication,
} from "./prepare-takoform-edge-v2-artifacts.ts";
import { readSchemaBundleProvenance } from "./generate-schema-bundle.ts";
import { takoformV2Migrations } from "./prepare-takoform-v2-artifacts.ts";

const schemaPath = new URL(
  "../deploy/takoform/migrations/schema-bundle.json",
  import.meta.url,
);

const edgeArtifactDir = new URL(
  "../deploy/takoform-edge-v2/artifacts/",
  import.meta.url,
);
const CORE_SCHEMA_RELEASES = {
  "4.3.0": {
    coreIntegrity:
      "sha512-UWaNfA907OrtsauxoRE7GfNp2b4D+5/hepa4kaKj0MSgqUES5QcrmofNNA0LlLa/SAcj4EO9JOGCTejc3IlZEg==",
    apiIntegrity:
      "sha512-kkpuALkoBzcILESzIQljdU0QVHAoq9vxM0pi9HupFvH/ZK/j1hbcn4SrsgQNOsmqp30pW/6kPuOJd5V2okk9FA==",
    migrationCount: 40,
  },
  "4.3.1": {
    coreIntegrity:
      "sha512-RKrg8hx3LvkOfgiJgAqz0tLLJrlHGTgO0vRGdEpPNLgWmN17ikk7IijonZ7b81f05S/4x7sZKUYukdAIstXwOA==",
    apiIntegrity:
      "sha512-o8KYhoWrOrIOyCCI3WXmAX8ElnF+mEhQ2v+xip7qUaITL2odJaoBOfic3ls4zxbiQHDo8wgQ+UV0ppUQNKKc1w==",
    migrationCount: 42,
    suffix: [
      [
        "migrations/0042_scoped_media_staged_references.sql",
        "cce73b16d10b071afe37feeb1ab1d7694e9d28cd3a8180372e2e0899bd2a90d6",
      ],
      [
        "migrations/0043_takosumi_oidc_issuer.sql",
        "ab4b6be5717d869d99b6f54d27486578845db8177740757d3c4706a876fc2223",
      ],
    ],
  },
  "4.3.2": {
    coreIntegrity:
      "sha512-56KZLNMuKrA8QiRDP/77Q7GF8pBMomwmQDkwg9Twz1p9AZc2HSmDlt7T+rKchrHXGFR1mL1tbKcnzIrWNte2hg==",
    apiIntegrity:
      "sha512-Wj6My6qZr9qwtpgxMm3IrcpTnVcft/U+eRrd/v+V8BgVh2RMTs82vVhI671wCjBp3Vybx13tTlDlG4Loa2ugvw==",
    migrationCount: 42,
    suffix: [
      [
        "migrations/0042_scoped_media_staged_references.sql",
        "cce73b16d10b071afe37feeb1ab1d7694e9d28cd3a8180372e2e0899bd2a90d6",
      ],
      [
        "migrations/0043_takosumi_oidc_issuer.sql",
        "ab4b6be5717d869d99b6f54d27486578845db8177740757d3c4706a876fc2223",
      ],
    ],
  },
  "4.3.4": {
    coreIntegrity:
      "sha512-W2B7MOjIIxsKAg4oAWamLRFqRir7yYeTt0cGKLHdjNdMv9ilGbf1wOmhYIHptuq8MZNCaOdeH8M1PZ/BiS7TBA==",
    apiIntegrity:
      "sha512-CaheKSjLAHhKpPm/vSOABxRyu5RWFWfKricGPxgQkHafnL7jzFXleGsHOSMqvO6eLwFozIJaQY+mExpEIQ0f+A==",
    migrationCount: 42,
    suffix: [
      [
        "migrations/0042_scoped_media_staged_references.sql",
        "cce73b16d10b071afe37feeb1ab1d7694e9d28cd3a8180372e2e0899bd2a90d6",
      ],
      [
        "migrations/0043_takosumi_oidc_issuer.sql",
        "ab4b6be5717d869d99b6f54d27486578845db8177740757d3c4706a876fc2223",
      ],
    ],
  },
  "4.3.5": {
    coreIntegrity:
      "sha512-J6YsZPBXHRwZR5b61UuQLUhCRO+NON63Pig64No7JDtRt8DVHlvZ2aiBlENR9Aedjs6XQ1tQkjXcq1+fiFYt9Q==",
    apiIntegrity:
      "sha512-WYRO4P594CI+Fuk9wjGzP1P7mdz7eBjgWkR+KvieowIfFZg09XUiPF/HYjDAK942h1RdU0JrIWGeThCZkfcxNg==",
    migrationCount: 43,
    suffix: [
      [
        "migrations/0042_scoped_media_staged_references.sql",
        "cce73b16d10b071afe37feeb1ab1d7694e9d28cd3a8180372e2e0899bd2a90d6",
      ],
      [
        "migrations/0043_takosumi_oidc_issuer.sql",
        "ab4b6be5717d869d99b6f54d27486578845db8177740757d3c4706a876fc2223",
      ],
      [
        "migrations/0044_former_recipient_names.sql",
        "3ebbd26613e0f5fe3a49cd37d8d4860e93de265fffaee58b2093f978341e139f",
      ],
    ],
  },
  "4.3.6": {
    coreIntegrity:
      "sha512-VD0qunbzbCvak95XNinOBYEy3ybPZq+kPxXyk9lS8qh0Wn7nMESa6HovU5kuMAdeSLsRMcn7evIAD4Pih5jfTA==",
    apiIntegrity:
      "sha512-AfVYThfsQ+4U28Vi3UM3ZkveH45NW9gzOTJ/juLWcPRmjY9Md4H1YPWnHioHkHf54UsgFJB2HX9qhOv9CNbRjQ==",
    migrationCount: 43,
    suffix: [
      [
        "migrations/0042_scoped_media_staged_references.sql",
        "cce73b16d10b071afe37feeb1ab1d7694e9d28cd3a8180372e2e0899bd2a90d6",
      ],
      [
        "migrations/0043_takosumi_oidc_issuer.sql",
        "ab4b6be5717d869d99b6f54d27486578845db8177740757d3c4706a876fc2223",
      ],
      [
        "migrations/0044_former_recipient_names.sql",
        "3ebbd26613e0f5fe3a49cd37d8d4860e93de265fffaee58b2093f978341e139f",
      ],
    ],
  },
  "4.3.7": {
    coreIntegrity:
      "sha512-mS2tSZ/I8Rg++ehW2oEiKYNNx/TJJ4XLBl+Us74TOdN2wmblZYJ/68MmDFakWfSGnmSCzr/CytK/XrViSol+Rw==",
    apiIntegrity:
      "sha512-kZ1uqUYA/pOasEDPlw4pQT5mAyHT30cQocWyh5F5x5h7D+yMhMXpXyqlm4wXqDmc+kZxyFItNa/11Cbc03DbqA==",
    migrationCount: 43,
    suffix: [
      [
        "migrations/0042_scoped_media_staged_references.sql",
        "cce73b16d10b071afe37feeb1ab1d7694e9d28cd3a8180372e2e0899bd2a90d6",
      ],
      [
        "migrations/0043_takosumi_oidc_issuer.sql",
        "ab4b6be5717d869d99b6f54d27486578845db8177740757d3c4706a876fc2223",
      ],
      [
        "migrations/0044_former_recipient_names.sql",
        "3ebbd26613e0f5fe3a49cd37d8d4860e93de265fffaee58b2093f978341e139f",
      ],
    ],
  },
  "4.3.8": {
    coreIntegrity:
      "sha512-QsE+WGJISkL8zIaT/GP4laCdZrdvd/RMJjzixNJF6tes46FdZxFhKiI8c6AJO4RzVifgTVqSxXBKzX319nC6Yw==",
    apiIntegrity:
      "sha512-7fV75s7hM2+jTTAtkRx7ZFCtlZvOYLXo7XdNYmRlDn8RXXHGXOWaxTircy03DIXP4wu2UrNGX65HFRWttQ6bXQ==",
    migrationCount: 43,
    suffix: [
      [
        "migrations/0042_scoped_media_staged_references.sql",
        "cce73b16d10b071afe37feeb1ab1d7694e9d28cd3a8180372e2e0899bd2a90d6",
      ],
      [
        "migrations/0043_takosumi_oidc_issuer.sql",
        "ab4b6be5717d869d99b6f54d27486578845db8177740757d3c4706a876fc2223",
      ],
      [
        "migrations/0044_former_recipient_names.sql",
        "3ebbd26613e0f5fe3a49cd37d8d4860e93de265fffaee58b2093f978341e139f",
      ],
    ],
  },
  "4.3.9": {
    coreIntegrity:
      "sha512-O8dp2z8H2oHt2Oe9FSOnSqgR6MH7BxN4zKtYEDNJ5bU86D4lzhoIZd7LrDGi39hx+b3qNyRsaE68Q3g0Z9x0Aw==",
    apiIntegrity:
      "sha512-Xx9DcGsSuFI33xptdokKfpi0ybTKOI5JsHDrqBJh2WgynbO9+N9e4OfoKsIH2ekIJ7iqiqJFWIBpZ9Ed/ysNOA==",
    migrationCount: 43,
    suffix: [
      [
        "migrations/0042_scoped_media_staged_references.sql",
        "cce73b16d10b071afe37feeb1ab1d7694e9d28cd3a8180372e2e0899bd2a90d6",
      ],
      [
        "migrations/0043_takosumi_oidc_issuer.sql",
        "ab4b6be5717d869d99b6f54d27486578845db8177740757d3c4706a876fc2223",
      ],
      [
        "migrations/0044_former_recipient_names.sql",
        "3ebbd26613e0f5fe3a49cd37d8d4860e93de265fffaee58b2093f978341e139f",
      ],
    ],
  },
} as const;
const CHECKED_IN_SCHEMA_MANIFEST_SHA256 =
  "c7e5e5d2730aa022f8e6da2ee14d795d584d3dcf39f75fd89183df172d1b33f8";

const publishedWorker = JSON.parse(
  await readFile(new URL("worker-manifest.json", edgeArtifactDir), "utf8"),
);
const payloadUrl = new URL(publishedWorker.files[0].url);
const payloadBase = new URL(".", payloadUrl).href;

test("rejects a branch name before producing a release manifest", async () => {
  const root = await mkdtemp(join(tmpdir(), "edge-v2-branch-"));
  try {
    await expect(
      prepareTakoformEdgeV2Publication(
        join(root, "output"),
        "https://raw.githubusercontent.com/takos-inc/yurucommu/main/deploy/takoform-edge-v2/artifacts/",
      ),
    ).rejects.toThrow("immutable commit");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("raw GitHub CLI output stays pending until an exact descriptor commit is supplied", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "yuru-edge-v2-cli-pending-"));
  const workerFixture = join(scratch, "synthetic-worker.js");
  const script = fileURLToPath(
    new URL("./prepare-takoform-edge-v2-artifacts.ts", import.meta.url),
  );
  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  const run = (output: string, ...flags: string[]) =>
    spawnSync(
      process.execPath,
      [script, output, payloadBase, `--worker-file=${workerFixture}`, ...flags],
      {
        cwd: repoRoot,
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        timeout: 30_000,
      },
    );
  try {
    await writeFile(
      workerFixture,
      'export default { fetch() { return new Response("ok"); } };\n',
    );
    for (const flags of [[], ["--publication-inventory"]]) {
      const output = join(scratch, `pending-${flags.length}`);
      const result = run(output, ...flags);
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      const pending = JSON.parse(result.stdout) as {
        status: string;
        pendingDescriptorCommit: {
          payloadCommit: string;
          workerManifestSha256: string;
          schemaManifestSha256: string;
        };
        files: Array<Record<string, unknown>>;
      };
      expect(pending.status).toBe("PENDING_DESCRIPTOR_COMMIT");
      expect(pending.pendingDescriptorCommit.payloadCommit).toMatch(
        /^[0-9a-f]{40}$/u,
      );
      expect(pending.pendingDescriptorCommit.workerManifestSha256).toMatch(
        /^[0-9a-f]{64}$/u,
      );
      expect(pending.pendingDescriptorCommit.schemaManifestSha256).toMatch(
        /^[0-9a-f]{64}$/u,
      );
      expect(pending.files.length).toBeGreaterThan(2);
      for (const file of pending.files) {
        expect(Object.keys(file).sort()).toEqual([
          "mediaType",
          "path",
          "sha256",
          "sizeBytes",
        ]);
      }
      expect(result.stdout).not.toContain("raw.githubusercontent.com");
      expect(result.stdout).not.toContain("worker_manifest_url");
    }

    const rejectedOutput = join(scratch, "tfvars-without-descriptor");
    const rejected = run(rejectedOutput, "--tfvars");
    expect(rejected.status).not.toBe(0);
    expect(rejected.stdout).toBe("");
    expect(rejected.stderr).toContain(
      "raw GitHub --tfvars requires --descriptor-commit=",
    );
    await expect(
      readFile(join(rejectedOutput, "worker-manifest.json")),
    ).rejects.toThrow();
    for (const badBase of [
      payloadBase.replace("takos-inc/yurucommu", "other/yurucommu"),
      payloadBase.replace(
        "deploy/takoform-edge-v2/artifacts/",
        "other/artifacts/",
      ),
    ]) {
      const bad = spawnSync(
        process.execPath,
        [
          script,
          join(scratch, "bad-base"),
          badBase,
          `--worker-file=${workerFixture}`,
        ],
        {
          cwd: repoRoot,
          encoding: "utf8",
          timeout: 30_000,
        },
      );
      expect(bad.status).not.toBe(0);
      expect(bad.stdout).toBe("");
      expect(bad.stderr).toContain("exact takos-inc/yurucommu artifact path");
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("GitHub Edge v2 verification separates descriptor and payload commits", async () => {
  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  const descriptorCommitResult = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  expect(descriptorCommitResult.status).toBe(0);
  const descriptorCommit = (descriptorCommitResult.stdout ?? "").trim();
  expect(descriptorCommit).toMatch(/^[0-9a-f]{40}$/u);
  const workerBytes = await readFile(
    new URL("yurucommu-worker.js", edgeArtifactDir),
  );
  const workerManifestBytes = await readFile(
    new URL("worker-manifest.json", edgeArtifactDir),
  );
  const schemaManifestBytes = await readFile(
    new URL("schema-manifest.json", edgeArtifactDir),
  );
  const schemaManifest = JSON.parse(schemaManifestBytes.toString("utf8")) as {
    files: Array<{ path: string; url: string; sha256: string }>;
  };
  const migrationFiles = await Promise.all(
    schemaManifest.files.map(async (entry) => {
      const bytes = await readFile(new URL(entry.path, edgeArtifactDir));
      return {
        ...entry,
        mediaType: "application/sql",
        sizeBytes: bytes.byteLength,
      };
    }),
  );
  const workerEntry = publishedWorker.files[0] as {
    path: string;
    url: string;
    sha256: string;
  };
  const manifestFiles = [
    {
      path: "worker-manifest.json",
      url: `${payloadBase}worker-manifest.json`,
      sha256: createHash("sha256").update(workerManifestBytes).digest("hex"),
      mediaType: "application/json",
      sizeBytes: workerManifestBytes.byteLength,
    },
    {
      path: "schema-manifest.json",
      url: `${payloadBase}schema-manifest.json`,
      sha256: createHash("sha256").update(schemaManifestBytes).digest("hex"),
      mediaType: "application/json",
      sizeBytes: schemaManifestBytes.byteLength,
    },
  ];
  const files = [
    {
      ...workerEntry,
      mediaType: "application/javascript+module",
      sizeBytes: workerBytes.byteLength,
    },
    ...migrationFiles,
    ...manifestFiles,
  ];
  const payloadCommit =
    /^https:\/\/raw\.githubusercontent\.com\/takos-inc\/yurucommu\/([0-9a-f]{40})\//u.exec(
      workerEntry.url,
    )?.[1];
  expect(payloadCommit).toBeDefined();

  const verified = verifyTakoformEdgeV2GitPublication({
    repoRoot,
    payloadCommit: payloadCommit!,
    descriptorCommit,
    outputDirectory: fileURLToPath(edgeArtifactDir),
    files,
  });
  expect(verified.payloadCommit).toBe(payloadCommit!);
  expect(verified.descriptorCommit).toBe(descriptorCommit);
  expect(verified.payloadBase).toBe(payloadBase);
  expect(verified.descriptorBase).toContain(`/${descriptorCommit}/`);

  const tfvars = edgeV2GitTfvars(
    {
      artifacts: {
        worker: { url: "pending", sha256: manifestFiles[0]!.sha256 },
        schema: { url: "pending", sha256: manifestFiles[1]!.sha256 },
      },
    },
    descriptorCommit,
  );
  expect(tfvars).toEqual({
    worker_manifest_url: `${verified.descriptorBase}worker-manifest.json`,
    worker_manifest_sha256: manifestFiles[0]!.sha256,
    schema_manifest_url: `${verified.descriptorBase}schema-manifest.json`,
    schema_manifest_sha256: manifestFiles[1]!.sha256,
  });
  expect(workerEntry.url).toBe(`${verified.payloadBase}${workerEntry.path}`);
});

test("rejects non-public or redirect-unsafe artifact URLs per Edge 2.0.0 rules", () => {
  expect(
    assertPublicHttpsArtifactUrl(`${payloadBase}worker-manifest.json`).href,
  ).toBe(`${payloadBase}worker-manifest.json`);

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

test("prepareTakoformEdgeV2Publication emits exact Worker/2.0.0 and SQLiteMigration/2.0.0 manifests", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "yuru-edge-v2-test-"));
  const workerFixture = join(scratch, "fixture-worker.js");
  const output = join(scratch, "release");
  try {
    await writeFile(
      workerFixture,
      'export default { async fetch() { return new Response("ok"); } };\n',
      "utf8",
    );
    const result = await prepareTakoformEdgeV2Publication(
      output,
      payloadBase,
      new URL(`file://${workerFixture}`),
      schemaPath,
    );

    expect(result.forms).toEqual(EDGE_V2_ARTIFACT_FORM_URLS);
    expect(result.forms.worker).toBe(
      "https://edge.forms.takoform.com/forms/Worker/2.0.0/",
    );
    expect(result.forms.schema).toBe(
      "https://edge.forms.takoform.com/forms/SQLiteMigration/2.0.0/",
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
    expect(workerManifest.files[0]).toEqual({
      path: "yurucommu-worker.js",
      url: `${payloadBase}yurucommu-worker.js`,
      sha256: createHash("sha256")
        .update(await readFile(workerFixture))
        .digest("hex"),
      moduleType: "esm",
    });

    const schemaManifest = JSON.parse(schemaManifestBytes.toString("utf8")) as {
      files: Array<{ path: string; sha256: string; url: string }>;
    };
    expect(Object.keys(schemaManifest)).toEqual(["files"]);
    const provenance = await readSchemaBundleProvenance();
    const coreVersion =
      provenance.lockedVersion as keyof typeof CORE_SCHEMA_RELEASES;
    const release = CORE_SCHEMA_RELEASES[coreVersion];
    expect(release).toBeDefined();
    expect(provenance.installedVersion).toBe(coreVersion);
    expect(provenance.lockIntegrity).toBe(release!.coreIntegrity);
    const apiPackage = JSON.parse(
      await readFile(
        new URL(
          "../node_modules/@takosjp/yurucommu-api/package.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as { version: string };
    const lockText = await readFile(
      new URL("../bun.lock", import.meta.url),
      "utf8",
    );
    const apiLockLine = lockText
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) =>
        line.startsWith('"@takosjp/yurucommu-api": ["@takosjp/yurucommu-api@'),
      );
    const apiIntegrity = apiLockLine?.match(
      /,\s*"(sha512-[^"]+)"\],?\s*$/u,
    )?.[1];
    expect(apiPackage.version).toBe(coreVersion);
    expect(apiLockLine).toContain(`@takosjp/yurucommu-api@${coreVersion}"`);
    expect(apiIntegrity).toBe(release!.apiIntegrity);

    const schemaBundle = JSON.parse(await readFile(schemaPath, "utf8")) as {
      entries: Array<{ name: string; sha256: string; sql: string }>;
    };
    expect(schemaBundle.entries).toHaveLength(release!.migrationCount);
    if (coreVersion !== "4.3.0") {
      expect(
        schemaBundle.entries
          .slice(40)
          .map(({ name, sha256 }) => [name, sha256]),
      ).toEqual(
        CORE_SCHEMA_RELEASES["4.3.9"].suffix.map(([path, digest]) => [
          path.slice("migrations/".length),
          `sha256:${digest}`,
        ]),
      );
    }
    const expectedSchemaFiles = takoformV2Migrations(schemaBundle).map(
      ({ name, sql }) => ({
        path: `migrations/${name}`,
        url: `${payloadBase}migrations/${name}`,
        sha256: createHash("sha256").update(sql).digest("hex"),
      }),
    );
    expect(schemaManifest.files).toEqual(expectedSchemaFiles);
    let previousPath = "";
    for (const file of schemaManifest.files) {
      expect(Object.keys(file).sort()).toEqual(["path", "sha256", "url"]);
      expect(file.path).toMatch(/^migrations\/.+\.sql$/u);
      if (previousPath !== "") {
        expect(previousPath < file.path).toBe(true);
      }
      previousPath = file.path;
      const bytes = await readFile(join(output, file.path));
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(
        file.sha256,
      );
    }

    // The module pins the tracked manifest bytes; the release site stages
    // those exact bytes at the versioned URL without rewriting their payload
    // URLs.
    const variablesTf = await readFile(
      new URL("../deploy/takoform-edge-v2/variables.tf", import.meta.url),
      "utf8",
    );
    const checkedInSchemaBytes = await readFile(
      new URL(
        "../deploy/takoform-edge-v2/artifacts/schema-manifest.json",
        import.meta.url,
      ),
    );
    expect(
      createHash("sha256").update(checkedInSchemaBytes).digest("hex"),
    ).toBe(CHECKED_IN_SCHEMA_MANIFEST_SHA256);
    const checkedInSchema = JSON.parse(
      checkedInSchemaBytes.toString("utf8"),
    ) as {
      files: Array<{ path: string; sha256: string; url: string }>;
    };
    // The first 40 payloads are the ones already pinned by earlier candidates;
    // a new release may only append to them.
    expect(checkedInSchema.files).toHaveLength(43);
    expect(
      createHash("sha256")
        .update(
          checkedInSchema.files
            .slice(0, 40)
            .map(({ path, sha256 }) => `${path}:${sha256}\n`)
            .join(""),
        )
        .digest("hex"),
    ).toBe("50ea5c8243d36fea1bd2e1ec8fe2754591c6f8ab53ca8c55775cd4ad458e9f30");
    expect(
      checkedInSchema.files.slice(40).map(({ path, sha256 }) => [path, sha256]),
    ).toEqual(CORE_SCHEMA_RELEASES["4.3.9"].suffix.map((entry) => [...entry]));
    expect(schemaManifestBytes.equals(checkedInSchemaBytes)).toBe(
      coreVersion === "4.3.9",
    );
    expect(variablesTf).toContain(
      createHash("sha256").update(checkedInSchemaBytes).digest("hex"),
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("rejects worker bundles with BOM or proprietary cloudflare:* imports", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "yuru-edge-v2-bad-"));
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
      prepareTakoformEdgeV2Publication(
        join(scratch, "out-bom"),
        payloadBase,
        new URL(`file://${bomWorker}`),
        schemaPath,
      ),
    ).rejects.toThrow("UTF-8 BOM");

    const cfImportWorker = join(scratch, "cf-import.js");
    await writeFile(
      cfImportWorker,
      'import { RpcTarget } from "cloudflare:workers";\nexport default { RpcTarget };\n',
      "utf8",
    );
    await expect(
      prepareTakoformEdgeV2Publication(
        join(scratch, "out-cf"),
        payloadBase,
        new URL(`file://${cfImportWorker}`),
        schemaPath,
      ),
    ).rejects.toThrow("cloudflare:*");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("deploy/takoform-edge-v2 HCL stays formatted and uses native Edge 2.0.0 resources without v1 shim", async () => {
  const edgeDir = new URL("../deploy/takoform-edge-v2/", import.meta.url);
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
  expect(mainTf).toContain('version = "~> 2.0"');
  expect(mainTf).toContain('resource "edge_worker" "worker"');
  expect(mainTf).toContain('resource "edge_sqlite_migration" "schema"');
  expect(mainTf).toContain('resource "edge_queue" "delivery"');
  expect(mainTf).toContain('resource "edge_cron_trigger" "retention"');
  expect(mainTf).toContain("private_inputs_wo");
  expect(mainTf).toContain("private_inputs_wo_version");
  expect(
    mainTf.match(
      /allowance_id\s+= var\.resource_allowance_id != "" \? var\.resource_allowance_id : null/g,
    ),
  ).toHaveLength(10);
  const variablesTf = await readFile(new URL("variables.tf", edgeDir), "utf8");
  expect(variablesTf).toMatch(
    /variable "resource_allowance_id" \{[\s\S]*?default\s+= ""/,
  );
  expect(mainTf).toContain('YURUCOMMU_RUNTIME_LANE = "cloudflare"');
  expect(mainTf).not.toContain("edge_module_worker");
  expect(mainTf).not.toContain("edge_worker_endpoint");
  expect(mainTf).not.toContain("vars_json");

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
