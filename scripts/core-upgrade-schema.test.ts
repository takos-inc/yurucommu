import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  CORE_UPGRADE_MIGRATIONS,
  CORE_UPGRADE_SCHEMA_QUERY,
  validateCoreUpgradeQueryResults,
} from "./core-upgrade-schema.mjs";

import { metadataRows } from "./core-upgrade-fixture.ts";

function response(rows: unknown[], meta: Record<string, unknown> = {}) {
  return [{ success: true, results: rows, meta }];
}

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
