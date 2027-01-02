import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { lockedPackageVersion } from "./check-core-release.mjs";

const PACKAGES = ["@takosjp/yurucommu-core", "@takosjp/yurucommu-api"];
// `since` is the first 4.3 patch release that ships the migration.
const CANDIDATE_MIGRATIONS = {
  "0042_scoped_media_staged_references.sql": {
    since: 1,
    sha256: "cce73b16d10b071afe37feeb1ab1d7694e9d28cd3a8180372e2e0899bd2a90d6",
  },
  "0043_takosumi_oidc_issuer.sql": {
    since: 1,
    sha256: "ab4b6be5717d869d99b6f54d27486578845db8177740757d3c4706a876fc2223",
  },
  "0044_former_recipient_names.sql": {
    since: 5,
    sha256: "3ebbd26613e0f5fe3a49cd37d8d4860e93de265fffaee58b2093f978341e139f",
  },
};

// Called only after the owner gate has built the bundle from this worktree.
// A command-line version or a selected target cannot choose a schema lane.
export function pinnedReleaseCoreVersion(repo) {
  const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  const lock = readFileSync(join(repo, "bun.lock"), "utf8");
  const lockfile = Bun.JSONC.parse(lock);
  const versions = PACKAGES.map((name) => {
    const locked = lockedPackageVersion(lock, name);
    const installed = JSON.parse(
      readFileSync(
        join(repo, "node_modules", ...name.split("/"), "package.json"),
        "utf8",
      ),
    ).version;
    const declared = manifest.dependencies?.[name];
    const entry = lockfile.packages?.[name];
    if (
      !/^4\.3\.[0-24-9]$/u.test(locked ?? "") ||
      installed !== locked ||
      (declared !== locked && declared !== `^${locked}`) ||
      lockfile.workspaces?.[""]?.dependencies?.[name] !== declared ||
      !Array.isArray(entry) ||
      entry[0] !== `${name}@${locked}` ||
      !/^sha512-[A-Za-z0-9+/]+={0,2}$/u.test(entry.at(-1))
    ) {
      throw new Error(
        `${name} source, registry lock, and installed release do not identify the same supported Core`,
      );
    }
    return locked;
  });
  if (versions[0] !== versions[1]) {
    throw new Error("Core and API release identities differ");
  }
  const migrations = join(
    repo,
    "node_modules",
    "@takosjp",
    "yurucommu-core",
    "migrations",
  );
  const patch = Number(versions[0].split(".")[2]);
  for (const [name, { since, sha256 }] of Object.entries(
    CANDIDATE_MIGRATIONS,
  )) {
    const path = join(migrations, name);
    if (patch < since) {
      if (existsSync(path)) {
        throw new Error(
          `Core ${versions[0]} installation contains a later migration artifact`,
        );
      }
    } else if (
      !existsSync(path) ||
      createHash("sha256").update(readFileSync(path)).digest("hex") !== sha256
    ) {
      throw new Error(
        `Core ${versions[0]} migration artifact ${name} does not match the reviewed candidate`,
      );
    }
  }
  return versions[0];
}
