import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  BUNDLE_RELATIVE_PATH,
  CORE_PACKAGE_NAME,
  buildSchemaBundle,
  generateSchemaBundle,
  readCheckedSchemaBundle,
  readSchemaBundleProvenance,
  serializeSchemaBundle,
  TAKOFORM_MIGRATION_OVERRIDES,
} from "./generate-schema-bundle";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const bundlePath = join(repositoryRoot, BUNDLE_RELATIVE_PATH);
const moduleMigrationRoot = join(
  repositoryRoot,
  "deploy/takoform/migrations/sql",
);
const bundleText = await readFile(bundlePath, "utf8");
const bundle = JSON.parse(bundleText) as {
  apiVersion: "takosumi.resource-migrations/v1";
  engine: "sqlite";
  entries: Array<{ name: string; sha256: string; sql: string }>;
};
const qualifiedCoreSchemas = {
  "4.3.0": {
    lockIntegrity:
      "sha512-UWaNfA907OrtsauxoRE7GfNp2b4D+5/hepa4kaKj0MSgqUES5QcrmofNNA0LlLa/SAcj4EO9JOGCTejc3IlZEg==",
    count: 40,
    lastMigration: "0041_call_sessions_actor_scope.sql",
  },
  "4.3.1": {
    lockIntegrity:
      "sha512-RKrg8hx3LvkOfgiJgAqz0tLLJrlHGTgO0vRGdEpPNLgWmN17ikk7IijonZ7b81f05S/4x7sZKUYukdAIstXwOA==",
    count: 42,
    lastMigration: "0043_takosumi_oidc_issuer.sql",
  },
  "4.3.2": {
    lockIntegrity:
      "sha512-56KZLNMuKrA8QiRDP/77Q7GF8pBMomwmQDkwg9Twz1p9AZc2HSmDlt7T+rKchrHXGFR1mL1tbKcnzIrWNte2hg==",
    count: 42,
    lastMigration: "0043_takosumi_oidc_issuer.sql",
  },
  "4.3.4": {
    lockIntegrity:
      "sha512-W2B7MOjIIxsKAg4oAWamLRFqRir7yYeTt0cGKLHdjNdMv9ilGbf1wOmhYIHptuq8MZNCaOdeH8M1PZ/BiS7TBA==",
    count: 42,
    lastMigration: "0043_takosumi_oidc_issuer.sql",
  },
  "4.3.5": {
    lockIntegrity:
      "sha512-J6YsZPBXHRwZR5b61UuQLUhCRO+NON63Pig64No7JDtRt8DVHlvZ2aiBlENR9Aedjs6XQ1tQkjXcq1+fiFYt9Q==",
    count: 43,
    lastMigration: "0044_former_recipient_names.sql",
  },
  "4.3.6": {
    lockIntegrity:
      "sha512-VD0qunbzbCvak95XNinOBYEy3ybPZq+kPxXyk9lS8qh0Wn7nMESa6HovU5kuMAdeSLsRMcn7evIAD4Pih5jfTA==",
    count: 43,
    lastMigration: "0044_former_recipient_names.sql",
  },
  "4.3.7": {
    lockIntegrity:
      "sha512-mS2tSZ/I8Rg++ehW2oEiKYNNx/TJJ4XLBl+Us74TOdN2wmblZYJ/68MmDFakWfSGnmSCzr/CytK/XrViSol+Rw==",
    count: 43,
    lastMigration: "0044_former_recipient_names.sql",
  },
  "4.3.8": {
    lockIntegrity:
      "sha512-QsE+WGJISkL8zIaT/GP4laCdZrdvd/RMJjzixNJF6tes46FdZxFhKiI8c6AJO4RzVifgTVqSxXBKzX319nC6Yw==",
    count: 43,
    lastMigration: "0044_former_recipient_names.sql",
  },
  "4.3.9": {
    lockIntegrity:
      "sha512-O8dp2z8H2oHt2Oe9FSOnSqgR6MH7BxN4zKtYEDNJ5bU86D4lzhoIZd7LrDGi39hx+b3qNyRsaE68Q3g0Z9x0Aw==",
    count: 43,
    lastMigration: "0044_former_recipient_names.sql",
  },
} as const;
const core431MigrationDigests = {
  "0042_scoped_media_staged_references.sql":
    "sha256:cce73b16d10b071afe37feeb1ab1d7694e9d28cd3a8180372e2e0899bd2a90d6",
  "0043_takosumi_oidc_issuer.sql":
    "sha256:ab4b6be5717d869d99b6f54d27486578845db8177740757d3c4706a876fc2223",
} as const;
const core435MigrationDigests = {
  ...core431MigrationDigests,
  "0044_former_recipient_names.sql":
    "sha256:3ebbd26613e0f5fe3a49cd37d8d4860e93de265fffaee58b2093f978341e139f",
} as const;

describe("Takosumi relational schema bundle", () => {
  test("uses the exact installed and locked core package provenance", async () => {
    const provenance = await readSchemaBundleProvenance(repositoryRoot);
    const packageJson = JSON.parse(
      await readFile(join(repositoryRoot, "package.json"), "utf8"),
    ) as {
      dependencies: Record<string, string>;
    };

    expect(provenance.packageName).toBe(CORE_PACKAGE_NAME);
    expect(provenance.declaredVersionSpec).toBe(
      packageJson.dependencies[CORE_PACKAGE_NAME],
    );
    expect(provenance.lockedVersionSpec).toBe(provenance.declaredVersionSpec);
    expect(provenance.lockedVersion).toBe(provenance.installedVersion);
    expect(provenance.lockIntegrity).toMatch(/^sha512-[A-Za-z0-9+/]+={0,2}$/u);

    const lockText = await readFile(join(repositoryRoot, "bun.lock"), "utf8");
    expect(lockText).toContain(
      '"' +
        CORE_PACKAGE_NAME +
        '": ["' +
        CORE_PACKAGE_NAME +
        "@" +
        provenance.lockedVersion +
        '"',
    );
    expect(provenance.migrationDirectory).toBe(
      join(
        repositoryRoot,
        "node_modules",
        ...CORE_PACKAGE_NAME.split("/"),
        "migrations",
      ),
    );
  });

  test("has the closed inline schema-bundle shape", () => {
    expect(Object.keys(bundle).sort()).toEqual([
      "apiVersion",
      "engine",
      "entries",
    ]);
    expect(bundle.apiVersion).toBe("takosumi.resource-migrations/v1");
    expect(bundle.engine).toBe("sqlite");
    expect(bundle.entries.length).toBeGreaterThan(0);
    for (const entry of bundle.entries) {
      expect(Object.keys(entry).sort()).toEqual(["name", "sha256", "sql"]);
      expect(entry.sha256).toMatch(/^sha256:[a-f0-9]{64}$/u);
      expect(entry.sql).toBeString();
    }
    expect(bundleText).not.toContain('"source"');
    expect(bundleText).not.toContain('"package"');
    expect(bundleText).not.toContain('"files"');
    expect(bundleText).not.toContain('"sizeBytes"');
  });

  test("bundles every migration shipped by the locked core package", async () => {
    const provenance = await readSchemaBundleProvenance(repositoryRoot);
    const release =
      qualifiedCoreSchemas[
        provenance.lockedVersion as keyof typeof qualifiedCoreSchemas
      ];
    expect(release).toBeDefined();
    expect(provenance.lockIntegrity).toBe(release!.lockIntegrity);
    expect(bundle.entries).toHaveLength(release!.count);
    expect(bundle.entries.at(-1)?.name).toBe(release!.lastMigration);

    const sourceNames = (await readdir(provenance.migrationDirectory))
      .filter((name) => name.endsWith(".sql"))
      .sort();
    expect(sourceNames).toHaveLength(release!.count);
    expect(bundle.entries.map((entry) => entry.name)).toEqual(sourceNames);

    if (provenance.lockedVersion !== "4.3.0") {
      expect(
        bundle.entries.slice(40).map(({ name, sha256 }) => [name, sha256]),
      ).toEqual(
        Object.entries(
          ["4.3.5", "4.3.6", "4.3.7", "4.3.8", "4.3.9"].includes(
            provenance.lockedVersion,
          )
            ? core435MigrationDigests
            : core431MigrationDigests,
        ),
      );
    }
  });

  test("keeps migration names ascending and unique", async () => {
    const provenance = await readSchemaBundleProvenance(repositoryRoot);
    const sourceNames = (
      await readdir(provenance.migrationDirectory, {
        withFileTypes: true,
      })
    )
      .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
      .map((entry) => entry.name)
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    const bundleNames = bundle.entries.map((entry) => entry.name);

    expect(bundleNames).toEqual(sourceNames);
    expect(new Set(bundleNames).size).toBe(bundleNames.length);
    expect(bundleNames).toEqual(
      [...bundleNames].sort((left, right) =>
        left < right ? -1 : left > right ? 1 : 0,
      ),
    );
  });

  test("binds each hash to its exact inline SQL bytes", async () => {
    const provenance = await readSchemaBundleProvenance(repositoryRoot);
    for (const entry of bundle.entries) {
      const override =
        TAKOFORM_MIGRATION_OVERRIDES[
          entry.name as keyof typeof TAKOFORM_MIGRATION_OVERRIDES
        ];
      const bytes = await readFile(
        override
          ? join(repositoryRoot, override.relativePath)
          : join(provenance.migrationDirectory, entry.name),
      );
      const sql = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      expect(entry.sql).toBe(sql);
      expect(entry.sha256).toBe(
        "sha256:" + createHash("sha256").update(bytes).digest("hex"),
      );
    }
  });

  test("ships the exact bundle entries as repository-owned OpenTofu inputs", async () => {
    const moduleNames = (await readdir(moduleMigrationRoot)).sort();
    expect(moduleNames).toEqual(bundle.entries.map((entry) => entry.name));
    for (const entry of bundle.entries) {
      const bytes = await readFile(join(moduleMigrationRoot, entry.name));
      expect(new TextDecoder("utf-8", { fatal: true }).decode(bytes)).toBe(
        entry.sql,
      );
      expect("sha256:" + createHash("sha256").update(bytes).digest("hex")).toBe(
        entry.sha256,
      );
    }
  });

  test("uses a D1-safe atomic override that preserves existing inbox rows", async () => {
    const migration = bundle.entries.find(
      (entry) => entry.name === "0003_activity_remote_object_edges.sql",
    );
    expect(migration).toBeDefined();
    expect(migration!.sql).not.toMatch(/PRAGMA\s+foreign_keys\s*=/iu);
    expect(migration!.sql).toContain("PRAGMA defer_foreign_keys = TRUE");

    const database = new Database(":memory:");
    database.exec("PRAGMA foreign_keys = ON");
    const provenance = await readSchemaBundleProvenance(repositoryRoot);
    database.exec(
      await readFile(
        join(provenance.migrationDirectory, "0001_init.sql"),
        "utf8",
      ),
    );
    database.exec(
      "INSERT INTO actors (ap_id,type,preferred_username,inbox,outbox,followers_url,following_url,public_key_pem,private_key_pem) VALUES ('actor','Person','actor','i','o','f','g','pk','sk')",
    );
    database.exec(
      "INSERT INTO activities (ap_id,type,actor_ap_id,raw_json) VALUES ('activity','Create','actor','{}')",
    );
    database.exec(
      "INSERT INTO inbox (actor_ap_id,activity_ap_id,read) VALUES ('actor','activity',1)",
    );

    database.transaction(() => database.exec(migration!.sql)).immediate();

    expect(
      database
        .query("SELECT actor_ap_id, activity_ap_id, read FROM inbox")
        .all(),
    ).toEqual([{ actor_ap_id: "actor", activity_ap_id: "activity", read: 1 }]);
    expect(
      String(
        (
          database
            .query("SELECT sql FROM sqlite_master WHERE name = 'activities'")
            .get() as { readonly sql: string }
        ).sql,
      ),
    ).not.toContain("REFERENCES");
  });

  test("is reproducible from the locked package and explicit overrides", async () => {
    expect(await generateSchemaBundle(repositoryRoot)).toBe(bundleText);
    expect(await generateSchemaBundle(repositoryRoot)).toBe(
      await generateSchemaBundle(repositoryRoot),
    );
    expect(await buildSchemaBundle(repositoryRoot)).toEqual(bundle);
    expect(await readCheckedSchemaBundle(repositoryRoot)).toEqual(bundle);
  });

  test("refuses a valid bundle missing a migration in the locked core package", async () => {
    const root = await mkdtemp(join(tmpdir(), "yurucommu-schema-provenance-"));
    try {
      const installed = join("node_modules", ...CORE_PACKAGE_NAME.split("/"));
      const inputs = [
        "package.json",
        "bun.lock",
        join(installed, "package.json"),
        ...Object.values(TAKOFORM_MIGRATION_OVERRIDES).map(
          ({ relativePath }) => relativePath,
        ),
      ];
      await Promise.all(
        inputs.map(async (input) => {
          const target = join(root, input);
          await mkdir(dirname(target), { recursive: true });
          await copyFile(join(repositoryRoot, input), target);
        }),
      );
      await cp(
        join(repositoryRoot, installed, "migrations"),
        join(root, installed, "migrations"),
        { recursive: true },
      );
      const stale = serializeSchemaBundle({
        ...bundle,
        entries: bundle.entries.slice(0, -1),
      });
      const target = join(root, BUNDLE_RELATIVE_PATH);
      await writeFile(target, stale);

      await expect(readCheckedSchemaBundle(root)).rejects.toThrow(
        "schema-bundle.json is stale; run bun run generate:schema-bundle",
      );
      expect(await readFile(target, "utf8")).toBe(stale);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
