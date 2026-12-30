export const CORE_UPGRADE_MIGRATIONS: string[];
export const CORE_UPGRADE_SCHEMA_QUERY: string;

export type CoreUpgradeSchemaQualification = {
  kind: "yurucommu.core-upgrade-schema@v1";
  migrations: string[];
  scope: "migration-0031-through-0041-prerequisites";
  issuerFence: "absent";
};

export function validateCoreUpgradeQueryResults(
  queryResults: unknown,
): CoreUpgradeSchemaQualification;

export type Core431SchemaQualification = {
  kind: "yurucommu.core-upgrade-schema@v2";
  migrations: string[];
  scope: "migration-0031-through-0043-prerequisites";
  issuerFence: "present";
};

export function validateCore431QueryResults(
  queryResults: unknown,
): Core431SchemaQualification;
