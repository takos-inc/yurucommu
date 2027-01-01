import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import {
  CORE_UPGRADE_MIGRATIONS,
  CORE_UPGRADE_SCHEMA_QUERY,
  validateCore431QueryResults,
  validateCoreUpgradeQueryResults,
} from "./core-upgrade-schema.mjs";

import {
  candidate431MigrationEntries,
  candidate435MigrationEntries,
  metadataRows,
} from "./core-upgrade-fixture.ts";
import {
  CORE_431_CUSTODY_QUERY,
  validateCore431CustodyQueryResults,
} from "./core-431-custody.mjs";

function response(rows: unknown[], meta: Record<string, unknown> = {}) {
  return [{ success: true, results: rows, meta }];
}

function candidateRows(
  selectEntries: typeof candidate431MigrationEntries,
  lastMigration: string,
) {
  const db = new Database(":memory:");
  try {
    const bundle = JSON.parse(
      readFileSync(
        new URL(
          "../deploy/takoform/migrations/schema-bundle.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as {
      entries: Array<{ name: string; sha256: string; sql: string }>;
    };
    const entries = selectEntries(bundle);
    expect(entries.at(-1)?.name).toBe(lastMigration);
    for (const entry of entries)
      db.transaction(() => db.exec(entry.sql)).immediate();
    db.exec(
      "CREATE TABLE yurucommu_migrations (name TEXT PRIMARY KEY, applied_at TEXT)",
    );
    const insert = db.query(
      "INSERT INTO yurucommu_migrations(name,applied_at) VALUES (?,?)",
    );
    for (const entry of entries) insert.run(entry.name, "fixture");
    return db.query(CORE_UPGRADE_SCHEMA_QUERY).all() as Array<
      Record<string, unknown>
    >;
  } finally {
    db.close();
  }
}

const candidate431Rows = () =>
  candidateRows(candidate431MigrationEntries, "0043_takosumi_oidc_issuer.sql");
const candidate435Rows = () =>
  candidateRows(
    candidate435MigrationEntries,
    "0044_former_recipient_names.sql",
  );

describe("Core 4.3.0 D1 upgrade readiness", () => {
  test("accepts the bounded target metadata shape", () => {
    expect(CORE_UPGRADE_SCHEMA_QUERY.split("\nUNION ALL\n")).toHaveLength(5);
    expect(validateCoreUpgradeQueryResults(response(metadataRows()))).toEqual({
      kind: "yurucommu.core-upgrade-schema@v1",
      migrations: CORE_UPGRADE_MIGRATIONS,
      scope: "migration-0031-through-0041-prerequisites",
      issuerFence: "absent",
    });
  });

  test("rejects a missing part of the current schema even with a complete ledger", () => {
    const rows = metadataRows();
    for (const [kind, name] of [
      ["trigger", "talk_reads_member_epoch"],
      ["table", "inbound_object_deletions"],
      ["index", "inbound_note_update_event_object_sequence_idx"],
      ["column", "endpoint_recovery_pending"],
      ["trigger", "account_deletion_actor_call_sessions_delete"],
      ["migration", "0041_call_sessions_actor_scope.sql"],
    ]) {
      const incomplete = rows.filter(
        (row) => row.kind !== kind || row.name !== name,
      );
      expect(incomplete).toHaveLength(rows.length - 1);
      expect(() =>
        validateCoreUpgradeQueryResults(response(incomplete)),
      ).toThrow();
    }
  });

  test("refuses the Core 4.3.1 issuer fence from the ledger or actual schema", () => {
    for (const issuerFence of [
      "ledger",
      "table",
      "both",
      "candidate",
      "case",
    ] as const) {
      expect(() =>
        validateCoreUpgradeQueryResults(
          response(metadataRows({ issuerFence }), {
            changed_db: false,
            rows_written: 0,
          }),
        ),
      ).toThrow("Core 4.3.1 issuer fence exists");
    }
  });

  test("refuses media 0042 from the ledger even without the issuer fence", () => {
    const rows = metadataRows();
    for (const name of [
      "0042_scoped_media_staged_references.sql",
      "0042_SCOPED_MEDIA_STAGED_REFERENCES.SQL",
    ]) {
      expect(() =>
        validateCoreUpgradeQueryResults(
          response([
            ...rows,
            { kind: "migration", owner: "", name, detail: "" },
          ]),
        ),
      ).toThrow("media migration exists");
    }
  });

  test("refuses a changed or partly applied media trigger without a ledger mark", () => {
    const rows = metadataRows();
    for (const name of [
      "media_staged_objects_insert",
      "media_staged_objects_update",
    ]) {
      const changed = rows.map((row) =>
        row.kind === "trigger" && row.name === name
          ? {
              ...row,
              detail: String(row.detail).replace(
                "ON objects",
                "ON objects WHEN NEW.is_local = 1",
              ),
            }
          : row,
      );
      expect(() => validateCoreUpgradeQueryResults(response(changed))).toThrow(
        `media object trigger ${name}`,
      );
      expect(() =>
        validateCoreUpgradeQueryResults(
          response(
            rows.filter((row) => row.kind !== "trigger" || row.name !== name),
          ),
        ),
      ).toThrow(`media object trigger ${name}`);
    }
  });

  test("requires owner-scoped call history and unique federation events", () => {
    const rows = metadataRows();
    for (const [kind, name, detail] of [
      [
        "table",
        "actor_call_sessions",
        "CREATE TABLE actor_call_sessions (id TEXT PRIMARY KEY)",
      ],
      [
        "index",
        "inbound_note_update_event_activity_idx",
        "CREATE INDEX inbound_note_update_event_activity_idx ON inbound_note_update_events(activity_ap_id)",
      ],
    ]) {
      const wrong = rows.map((row) =>
        row.kind === kind && row.name === name ? { ...row, detail } : row,
      );
      expect(() => validateCoreUpgradeQueryResults(response(wrong))).toThrow();
    }
  });

  test("rejects an old 0030-only database", () => {
    const db = new Database(":memory:");
    let rows: Record<string, unknown>[] = [];
    try {
      db.exec("CREATE TABLE yurucommu_migrations (name TEXT PRIMARY KEY)");
      db.exec(
        "INSERT INTO yurucommu_migrations(name) VALUES ('0030_media_blob_deletion_jobs.sql')",
      );
      db.exec(
        "CREATE TABLE media_blob_deletion_jobs (r2_key TEXT PRIMARY KEY, uploader_ap_id TEXT)",
      );
      db.exec(
        "CREATE INDEX media_blob_deletion_jobs_uploader_idx ON media_blob_deletion_jobs(uploader_ap_id)",
      );
      rows = db.query(CORE_UPGRADE_SCHEMA_QUERY).all() as Record<
        string,
        unknown
      >[];
    } finally {
      db.close();
    }
    expect(() => validateCoreUpgradeQueryResults(response(rows))).toThrow(
      "0031_account_deletion_reservations.sql",
    );
  });

  test("rejects a missing migration, column, index, or reservation trigger", () => {
    const cases = [
      ["migration", "0036_notification_push_actor_fk_repair.sql"],
      ["column", "dlq_pending"],
      ["index", "delivery_queue_reconcile_due_idx"],
      ["trigger", "account_deletion_notification_push_jobs_insert"],
    ];
    for (const [kind, name] of cases) {
      const rows = metadataRows().filter(
        (row) => row.kind !== kind || row.name !== name,
      );
      expect(() => validateCoreUpgradeQueryResults(response(rows))).toThrow();
    }
  });

  test("rejects an actor foreign key in the final push table", () => {
    expect(() =>
      validateCoreUpgradeQueryResults(
        response(metadataRows({ actorForeignKey: true })),
      ),
    ).toThrow("still have foreign keys");
  });

  test("rejects denied, malformed, or write-reported query results", () => {
    const rows = metadataRows();
    for (const result of [
      null,
      [],
      [{ success: false, results: rows }],
      [{ success: true, results: null }],
      response(rows, { changed_db: true }),
      response(rows, { rows_written: 1 }),
      response(rows, { changes: 1 }),
      response(rows, { changes: "0" }),
      response(rows, { rows_written: "0" }),
    ]) {
      expect(() => validateCoreUpgradeQueryResults(result)).toThrow();
    }
  });
});

describe("Core 4.3.1 candidate D1 schema qualification", () => {
  test("keeps the same qualification after the Core 4.3.5 migration", () => {
    expect(validateCore431QueryResults(response(candidate435Rows()))).toEqual(
      validateCore431QueryResults(response(candidate431Rows())),
    );
  });

  test("accepts only both numbered migrations, the issuer table, and scoped object triggers", () => {
    expect(validateCore431QueryResults(response(candidate431Rows()))).toEqual({
      kind: "yurucommu.core-upgrade-schema@v2",
      migrations: [
        ...CORE_UPGRADE_MIGRATIONS,
        "0042_scoped_media_staged_references.sql",
        "0043_takosumi_oidc_issuer.sql",
      ],
      scope: "migration-0031-through-0043-prerequisites",
      issuerFence: "present",
    });
  });

  test("refuses missing ledger/schema, a partial trigger, and malformed D1 results", () => {
    const rows = candidate431Rows();
    for (const name of [
      "0042_scoped_media_staged_references.sql",
      "0043_takosumi_oidc_issuer.sql",
      "takosumi_oidc_issuer",
      "media_staged_objects_insert",
    ]) {
      expect(() =>
        validateCore431QueryResults(
          response(rows.filter((row) => row.name !== name)),
        ),
      ).toThrow();
    }
    expect(() =>
      validateCore431QueryResults(
        response(
          rows.map((row) =>
            row.name === "media_staged_objects_update"
              ? {
                  ...row,
                  detail: String(row.detail).replace(
                    "WHERE NEW.is_local = 1",
                    "WHERE 1 = 1",
                  ),
                }
              : row,
          ),
        ),
      ),
    ).toThrow("media object trigger");
    expect(() =>
      validateCore431QueryResults(
        response([...rows, { kind: "migration", name: null }]),
      ),
    ).toThrow("malformed");
    expect(() =>
      validateCore431QueryResults(response(rows, { rows_written: 1 })),
    ).toThrow("write");
    expect(() =>
      validateCore431QueryResults(
        response([
          ...rows,
          {
            kind: "migration",
            owner: "",
            name: "0042_takosumi_oidc_issuer.sql",
            detail: "",
          },
        ]),
      ),
    ).toThrow("historical custody review");
  });
});

describe("Core 4.3.1 empty-instance custody", () => {
  const read = (db: Database) => [
    {
      success: true,
      results: db.query(CORE_431_CUSTODY_QUERY).all(),
      meta: { changed_db: false, rows_written: 0 },
    },
  ];

  test("accepts a fresh database with no actors or issuer registration", () => {
    const db = new Database(":memory:");
    try {
      db.exec(
        "CREATE TABLE actors (takos_user_id TEXT); CREATE TABLE takosumi_oidc_issuer (slot INTEGER PRIMARY KEY, issuer TEXT NOT NULL)",
      );
      expect(validateCore431CustodyQueryResults(read(db))).toEqual({
        kind: "yurucommu.core-431-empty-custody@v1",
        status: "empty",
      });
    } finally {
      db.close();
    }
  });

  test("refuses any prior actor, Takosumi subject, issuer row, or unproven D1 metadata", () => {
    const db = new Database(":memory:");
    try {
      db.exec(
        "CREATE TABLE actors (takos_user_id TEXT); CREATE TABLE takosumi_oidc_issuer (slot INTEGER PRIMARY KEY, issuer TEXT NOT NULL)",
      );
      db.exec("INSERT INTO actors VALUES ('takos:prior')");
      expect(() => validateCore431CustodyQueryResults(read(db))).toThrow(
        "verified prior registered issuer",
      );
      db.exec("DELETE FROM actors; INSERT INTO actors VALUES (NULL)");
      expect(() => validateCore431CustodyQueryResults(read(db))).toThrow(
        "verified prior registered issuer",
      );
      db.exec(
        "DELETE FROM actors; INSERT INTO takosumi_oidc_issuer VALUES (1, 'https://prior.example')",
      );
      expect(() => validateCore431CustodyQueryResults(read(db))).toThrow(
        "already registered",
      );
      expect(() =>
        validateCore431CustodyQueryResults([
          {
            success: true,
            results: [{ actor_count: 0, subject_count: 0, issuer_rows: 0 }],
          },
        ]),
      ).toThrow("malformed");
      expect(() =>
        validateCore431CustodyQueryResults([
          {
            success: true,
            results: [{ actor_count: 0, subject_count: "0", issuer_rows: 0 }],
            meta: { changed_db: false, rows_written: 0 },
          },
        ]),
      ).toThrow("malformed");
    } finally {
      db.close();
    }
  });
});
