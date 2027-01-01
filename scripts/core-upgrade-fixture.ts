import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CORE_UPGRADE_MIGRATIONS,
  CORE_UPGRADE_SCHEMA_QUERY,
} from "./core-upgrade-schema.mjs";

const CORE_430_MIGRATION_COUNT = 40;
const CORE_431_SUFFIX = [
  {
    name: "0042_scoped_media_staged_references.sql",
    sha256: "cce73b16d10b071afe37feeb1ab1d7694e9d28cd3a8180372e2e0899bd2a90d6",
  },
  {
    name: "0043_takosumi_oidc_issuer.sql",
    sha256: "ab4b6be5717d869d99b6f54d27486578845db8177740757d3c4706a876fc2223",
  },
] as const;
const CORE_435_SUFFIX = [
  {
    name: "0044_former_recipient_names.sql",
    sha256: "3ebbd26613e0f5fe3a49cd37d8d4860e93de265fffaee58b2093f978341e139f",
  },
] as const;

type MigrationEntry = { name: string; sha256: string; sql: string };
type SchemaBundle = { entries: MigrationEntry[] };

function readQualifiedEntries(bundle: SchemaBundle) {
  const entries = bundle.entries;
  if (
    ![
      CORE_430_MIGRATION_COUNT,
      CORE_430_MIGRATION_COUNT + CORE_431_SUFFIX.length,
      CORE_430_MIGRATION_COUNT +
        CORE_431_SUFFIX.length +
        CORE_435_SUFFIX.length,
    ].includes(entries.length) ||
    entries[0]?.name !== "0001_init.sql"
  ) {
    throw new Error("unexpected Core 4.3 migration sequence");
  }

  const core430Entries = entries.slice(0, CORE_430_MIGRATION_COUNT);
  if (core430Entries.at(-1)?.name !== "0041_call_sessions_actor_scope.sql") {
    throw new Error("Core 4.3.0 migration sequence is not exact");
  }
  for (const entry of core430Entries) {
    const moduleSql = readFileSync(
      new URL(
        `../deploy/takoform/migrations/sql/${entry.name}`,
        import.meta.url,
      ),
    );
    if (
      entry.sha256 !==
        `sha256:${createHash("sha256").update(entry.sql).digest("hex")}` ||
      moduleSql.toString("utf8") !== entry.sql ||
      `sha256:${createHash("sha256").update(moduleSql).digest("hex")}` !==
        entry.sha256
    ) {
      throw new Error(
        `Core 4.3.0 migration bytes do not match repository inputs: ${entry.name}`,
      );
    }
  }

  if (entries.length === CORE_430_MIGRATION_COUNT) {
    const core431Entries = CORE_431_SUFFIX.map((entry) => {
      const sql = readFileSync(
        new URL(
          `./fixtures/core-431-migrations/${entry.name}`,
          import.meta.url,
        ),
        "utf8",
      );
      if (createHash("sha256").update(sql).digest("hex") !== entry.sha256) {
        throw new Error(
          `Core 4.3.1 fixture bytes differ from the pinned migration: ${entry.name}`,
        );
      }
      return { ...entry, sha256: `sha256:${entry.sha256}`, sql };
    });
    return {
      core430Entries,
      core431Entries,
      core435Entries: [],
    };
  }

  const laterEntries = entries.slice(CORE_430_MIGRATION_COUNT);
  const laterPins = [...CORE_431_SUFFIX, ...CORE_435_SUFFIX];
  if (
    laterEntries.some(
      (entry, index) =>
        entry.name !== laterPins[index].name ||
        entry.sha256 !== `sha256:${laterPins[index].sha256}` ||
        createHash("sha256").update(entry.sql).digest("hex") !==
          laterPins[index].sha256,
    )
  ) {
    throw new Error(
      "Core migration suffix after 4.3.0 differs from the pinned bytes",
    );
  }
  return {
    core430Entries,
    core431Entries: laterEntries.slice(0, CORE_431_SUFFIX.length),
    core435Entries: laterEntries.slice(CORE_431_SUFFIX.length),
  };
}

// Keep the older Worker fixture at exactly 40 pinned migrations even when the
// installed candidate bundle also carries the later Core migrations.
export function candidate431MigrationEntries(bundle: SchemaBundle) {
  const { core430Entries, core431Entries } = readQualifiedEntries(bundle);
  return [...core430Entries, ...core431Entries];
}

// Migration 0044 only rewrites rows, so the 4.3.1 schema qualification must
// still hold on a database that has it.
export function candidate435MigrationEntries(bundle: SchemaBundle) {
  const { core430Entries, core431Entries, core435Entries } =
    readQualifiedEntries(bundle);
  return [...core430Entries, ...core431Entries, ...core435Entries];
}

// Read exactly the product SQL used for installation. Do not construct an
// approximation from the requirements of the preflight under test.
export function metadataRows(
  options: {
    actorForeignKey?: boolean;
    issuerFence?: "ledger" | "table" | "both" | "candidate" | "case";
  } = {},
) {
  const bundle = JSON.parse(
    readFileSync(
      new URL(
        "../deploy/takoform/migrations/schema-bundle.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as SchemaBundle;
  const { core430Entries } = readQualifiedEntries(bundle);
  const names = core430Entries.map((entry) => entry.name);
  if (
    names.slice(-CORE_UPGRADE_MIGRATIONS.length).join() !==
    CORE_UPGRADE_MIGRATIONS.join()
  )
    throw new Error("unexpected Core 4.3.0 migration sequence");
  const db = new Database(":memory:");
  try {
    db.exec("PRAGMA foreign_keys = ON");
    for (const entry of core430Entries)
      db.transaction(() => db.exec(entry.sql)).immediate();
    db.exec(
      "CREATE TABLE yurucommu_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, applied_at TEXT)",
    );
    const record = db.query(
      "INSERT INTO yurucommu_migrations (name, applied_at) VALUES (?, ?)",
    );
    for (const name of names) record.run(name, "portable-schema-fixture");
    if (options.issuerFence === "candidate")
      record.run("0042_TAKOSUMI_OIDC_ISSUER.sql", "portable-schema-fixture");
    if (options.issuerFence === "case")
      db.exec("CREATE TABLE Takosumi_OIDC_Issuer (slot INTEGER PRIMARY KEY)");
    if (options.issuerFence === "ledger" || options.issuerFence === "both")
      record.run("0043_takosumi_oidc_issuer.sql", "portable-schema-fixture");
    if (options.issuerFence === "table" || options.issuerFence === "both")
      db.exec(`CREATE TABLE IF NOT EXISTS takosumi_oidc_issuer (
        slot INTEGER PRIMARY KEY CHECK (slot = 1),
        issuer TEXT NOT NULL CHECK (length(issuer) BETWEEN 1 AND 2048)
      )`);
    if (db.query("PRAGMA foreign_key_check").all().length)
      throw new Error("inconsistent schema fixture");
    if (options.actorForeignKey)
      db.exec(
        "ALTER TABLE notification_pushers ADD COLUMN stale_actor TEXT REFERENCES actors(ap_id) ON DELETE CASCADE",
      );
    return db.query(CORE_UPGRADE_SCHEMA_QUERY).all() as Record<
      string,
      unknown
    >[];
  } finally {
    db.close();
  }
}
