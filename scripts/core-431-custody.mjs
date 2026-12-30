// This lane is only for an empty database. Existing subjects need independent
// historical issuer registration evidence, which the Worker config cannot give.
export const CORE_431_CUSTODY_QUERY = `SELECT
  (SELECT COUNT(*) FROM actors) AS actor_count,
  (SELECT COUNT(*) FROM actors WHERE takos_user_id >= 'takos:' AND takos_user_id < 'takos;') AS subject_count,
  (SELECT COUNT(*) FROM takosumi_oidc_issuer) AS issuer_rows`;

export function validateCore431CustodyQueryResults(queryResults) {
  if (!Array.isArray(queryResults) || queryResults.length !== 1) {
    throw new Error("Core 4.3.1 custody preflight requires one D1 result");
  }
  const result = queryResults[0];
  const row = result?.results?.[0];
  if (
    result?.success !== true ||
    !Array.isArray(result.results) ||
    result.results.length !== 1 ||
    !row ||
    typeof row !== "object" ||
    Array.isArray(row) ||
    Object.keys(row).sort().join(",") !==
      "actor_count,issuer_rows,subject_count" ||
    ["actor_count", "issuer_rows", "subject_count"].some(
      (key) => !Number.isSafeInteger(row[key]) || row[key] < 0,
    ) ||
    !result.meta ||
    result.meta.changed_db !== false ||
    result.meta.rows_written !== 0 ||
    (result.meta.changes !== undefined && result.meta.changes !== 0)
  ) {
    throw new Error(
      "Core 4.3.1 custody D1 result or read-only proof is malformed",
    );
  }
  if (row.issuer_rows !== 0) {
    throw new Error(
      "Core 4.3.1 issuer is already registered; verify its historical custody before release",
    );
  }
  if (row.actor_count !== 0 || row.subject_count !== 0) {
    throw new Error(
      "Core 4.3.1 release of an existing instance needs verified prior registered issuer and subject custody; current Worker configuration cannot establish it",
    );
  }
  return { kind: "yurucommu.core-431-empty-custody@v1", status: "empty" };
}
