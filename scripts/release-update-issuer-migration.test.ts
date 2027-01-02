import { describe, expect, test } from "bun:test";
import { issuerMigrationForCore } from "./release-update-issuer-migration.mjs";

const entries = (...names: string[]) => names.map((name) => ({ name }));

describe("historical update issuer migration", () => {
  test("published Core 4.3.0 keeps the issuer lane optional", () => {
    expect(issuerMigrationForCore("4.3.0", entries())).toBeNull();
    expect(
      issuerMigrationForCore(
        "4.3.0",
        entries("0042_scoped_media_staged_references.sql"),
      ),
    ).toBeNull();
  });

  test("the old unpublished issuer 0042 is distinct from media 0042", () => {
    expect(
      issuerMigrationForCore(
        "4.3.0",
        entries(
          "0042_scoped_media_staged_references.sql",
          "0042_takosumi_oidc_issuer.sql",
        ),
      ),
    ).toBe("0042_takosumi_oidc_issuer.sql");
  });

  test("Core 4.3.1 and later require issuer 0043 even if old 0042 exists", () => {
    const current = entries(
      "0042_scoped_media_staged_references.sql",
      "0043_takosumi_oidc_issuer.sql",
    );
    expect(issuerMigrationForCore("4.3.1", current)).toBe(
      "0043_takosumi_oidc_issuer.sql",
    );
    expect(issuerMigrationForCore("4.4.0", current)).toBe(
      "0043_takosumi_oidc_issuer.sql",
    );
    for (const version of [
      "4.3.1",
      "4.3.2",
      "4.3.4",
      "4.3.5",
      "4.3.6",
      "4.3.7",
      "4.3.8",
      "4.3.9",
      "4.4.0",
      "5.0.0",
    ]) {
      expect(() => issuerMigrationForCore(version, entries())).toThrow(
        "core-4-3-1-issuer-migration-required",
      );
      expect(() =>
        issuerMigrationForCore(
          version,
          entries("0042_scoped_media_staged_references.sql"),
        ),
      ).toThrow("core-4-3-1-issuer-migration-required");
      expect(() =>
        issuerMigrationForCore(
          version,
          entries("0042_takosumi_oidc_issuer.sql"),
        ),
      ).toThrow("core-4-3-1-issuer-migration-required");
    }
  });

  test("a bundle cannot include both issuer names or duplicate either name", () => {
    for (const version of ["4.3.0", "4.3.1"]) {
      for (const conflicting of [
        entries(
          "0042_takosumi_oidc_issuer.sql",
          "0043_takosumi_oidc_issuer.sql",
        ),
        entries(
          "0042_takosumi_oidc_issuer.sql",
          "0042_takosumi_oidc_issuer.sql",
        ),
        entries(
          "0043_takosumi_oidc_issuer.sql",
          "0043_takosumi_oidc_issuer.sql",
        ),
      ]) {
        expect(() => issuerMigrationForCore(version, conflicting)).toThrow(
          "ambiguous-issuer-migrations",
        );
      }
    }
  });

  test("an unparseable Core version cannot disable the issuer lane", () => {
    expect(() => issuerMigrationForCore("unknown", entries())).toThrow(
      "installed-core-version-invalid",
    );
  });
});
