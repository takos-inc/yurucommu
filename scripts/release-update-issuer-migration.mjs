const ISSUER_MIGRATION = "0043_takosumi_oidc_issuer.sql";
const EARLY_ISSUER_MIGRATION = "0042_takosumi_oidc_issuer.sql";

export function issuerMigrationForCore(coreVersion, entries) {
  const version = /^(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/.exec(
    coreVersion,
  );
  if (!version) throw new Error("installed-core-version-invalid");
  const names = entries.map((entry) => entry.name);
  const issuerEntries = names.filter(
    (name) => name === ISSUER_MIGRATION || name === EARLY_ISSUER_MIGRATION,
  );
  if (issuerEntries.length > 1) {
    throw new Error("ambiguous-issuer-migrations");
  }
  const requires0043 =
    Number(version[1]) > 4 ||
    (Number(version[1]) === 4 &&
      (Number(version[2]) > 3 ||
        (Number(version[2]) === 3 && Number(version[3]) >= 1)));
  if (requires0043 && !names.includes(ISSUER_MIGRATION)) {
    throw new Error("core-4-3-1-issuer-migration-required");
  }
  if (names.includes(ISSUER_MIGRATION)) return ISSUER_MIGRATION;
  if (names.includes(EARLY_ISSUER_MIGRATION)) return EARLY_ISSUER_MIGRATION;
  return null;
}
