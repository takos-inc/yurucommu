import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SITE = "site";
const PROJECT = "yurucommu-website";
const PUBLIC_ORIGIN = "https://yurucommu.com";
const SURFACE = "yurucommu-site";
const CHECK = ["bun", "run", "check:site"];
const EDGE_V2_VARIABLES_PATH = "deploy/takoform-edge-v2/variables.tf";
const EDGE_V2_PREPARE_SCRIPT = "scripts/prepare-takoform-edge-v2-artifacts.ts";
const EDGE_V2_ARTIFACTS_PATH = "deploy/takoform-edge-v2/artifacts";
const EDGE_V2_SOURCE_BASE_PATTERN =
  /^https:\/\/raw\.githubusercontent\.com\/takos-inc\/yurucommu\/[0-9a-f]{40}\/deploy\/takoform-edge-v2\/artifacts\/$/u;
/**
 * Published immutable Edge 2.0.0 artifact versions hosted under
 * `https://yurucommu.com/artifacts/edge-v2/v<version>/` and their pinned
 * manifest SHA-256 digests.
 *
 * Cloudflare Pages deploys replace the entire uploaded directory snapshot.
 * Until `/artifacts/edge-v2/*` is backed by an append-only R2 bucket, any
 * deploy whose active `deploy/takoform-edge-v2/variables.tf` moves past a
 * previously published artifact version must carry all historical versions in
 * the staging directory (via `YURUCOMMU_EDGE_V2_ARCHIVE_DIR` /
 * `preservedEdgeV2ArtifactsDir`), verify their pinned manifest SHA-256 digests
 * before upload, and verify them on post-upload readback.
 */
export const EDGE_V2_HISTORICAL_MANIFEST_PINS = Object.freeze({
  "2.5.4": Object.freeze({
    workerManifestSha256:
      "ae3fc5b736a8349b1713c4d787c1efdb0ff1c051128cc535b0db07f85803316f",
    schemaManifestSha256:
      "0b5f38b8674b44b042c68258c4a95a922a555e4bd5ee7b5e952b1b0f4bbe8a9c",
  }),
});
export const EDGE_V2_PUBLISHED_ARTIFACT_VERSIONS = Object.freeze(
  Object.keys(EDGE_V2_HISTORICAL_MANIFEST_PINS),
);
const EDGE_V2_ARCHIVE_ENV = "YURUCOMMU_EDGE_V2_ARCHIVE_DIR";
const EDGE_V2_HYDRATE_ENV = "YURUCOMMU_EDGE_V2_HYDRATE_FROM_ORIGIN";
const EDGE_V2_R2_BUCKET_ENV = "YURUCOMMU_EDGE_V2_R2_BUCKET";
const RELEASE_LOCK_PATH = "release.lock.json";
const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000;
const R2_BUCKET_PATTERN = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u;
const EDGE_V2_TAG_PATTERN = /^v([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)$/u;
const EDGE_V2_MANIFEST_URL_PATTERN = new RegExp(
  `^${PUBLIC_ORIGIN.replaceAll(".", "\\.")}/artifacts/edge-v2/v([0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?)/(worker|schema)-manifest\\.json$`,
  "u",
);
const EDGE_V2_RAW_MANIFEST_URL_PATTERN =
  /^https:\/\/raw\.githubusercontent\.com\/takos-inc\/yurucommu\/([0-9a-f]{40})\/deploy\/takoform-edge-v2\/artifacts\/(worker|schema)-manifest\.json$/u;
const ENVIRONMENTS = new Set(["integration", "production"]);
const IMMUTABLE_HOST = new RegExp(
  `^[a-z0-9-]+\\.${PROJECT}\\.pages\\.dev$`,
  "u",
);
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

const bytesDigest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const asText = (value) =>
  typeof value === "string" ? value : Buffer.from(value ?? "").toString("utf8");
const statusOf = (result) => result?.status ?? result?.exitCode;

class CommandFailure extends Error {
  constructor(command, result) {
    super(
      `${command.join(" ")} exited ${statusOf(result) ?? "without a status"}`,
    );
    this.stdout = asText(result.stdout);
    this.stderr = asText(result.stderr);
  }
}

export class YurucommuSiteReleaseFailure extends Error {
  constructor(message, { phase, evidence = {}, provider = null, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "YurucommuSiteReleaseFailure";
    this.phase = phase;
    this.evidence = evidence;
    this.provider = provider;
  }
}

function defaultRun(
  command,
  args,
  { cwd = REPO, env = process.env, onSpawn } = {},
) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.pid > 0 && typeof onSpawn === "function") onSpawn();
  if (result.error) throw result.error;
  if (result.status !== 0) throw new CommandFailure([command, ...args], result);
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function outputOf(result) {
  if (typeof result === "string" || result instanceof Uint8Array) {
    return { stdout: asText(result), stderr: "" };
  }
  return {
    stdout: asText(result?.stdout),
    stderr: asText(result?.stderr),
  };
}

async function invoke(run, command, args, options) {
  const result = await run(command, args, options);
  const output = outputOf(result);
  const status = statusOf(result);
  if (status !== undefined && status !== 0) {
    throw new CommandFailure([command, ...args], {
      ...output,
      status,
    });
  }
  return output;
}

async function gitText(git, args) {
  return outputOf(await git(args)).stdout.trim();
}

function terraformStringDefault(source, variable) {
  return source
    .match(
      new RegExp(`variable\\s+"${variable}"\\s*\\{([\\s\\S]*?)\\n\\}`, "u"),
    )?.[1]
    ?.match(/default\s+=\s+"([^"]*)"/u)?.[1];
}

function readPinnedEdgeV2Artifacts(repo) {
  const varsSource = readFileSync(
    resolve(repo, EDGE_V2_VARIABLES_PATH),
    "utf8",
  );
  const workerManifestUrl = terraformStringDefault(
    varsSource,
    "worker_manifest_url",
  );
  const workerManifestSha256 = terraformStringDefault(
    varsSource,
    "worker_manifest_sha256",
  );
  const schemaManifestUrl = terraformStringDefault(
    varsSource,
    "schema_manifest_url",
  );
  const schemaManifestSha256 = terraformStringDefault(
    varsSource,
    "schema_manifest_sha256",
  );
  const workerMirrorMatch = EDGE_V2_MANIFEST_URL_PATTERN.exec(
    workerManifestUrl ?? "",
  );
  const schemaMirrorMatch = EDGE_V2_MANIFEST_URL_PATTERN.exec(
    schemaManifestUrl ?? "",
  );
  const workerRawMatch = EDGE_V2_RAW_MANIFEST_URL_PATTERN.exec(
    workerManifestUrl ?? "",
  );
  const schemaRawMatch = EDGE_V2_RAW_MANIFEST_URL_PATTERN.exec(
    schemaManifestUrl ?? "",
  );
  let version;
  let sourceCommit = null;
  if (
    workerMirrorMatch?.[2] === "worker" &&
    schemaMirrorMatch?.[2] === "schema"
  ) {
    version = workerMirrorMatch[1];
    if (schemaMirrorMatch[1] !== version) {
      throw new Error(
        `${EDGE_V2_VARIABLES_PATH} schema_manifest_url version v${schemaMirrorMatch[1]} does not match worker_manifest_url version v${version}`,
      );
    }
  } else if (
    workerRawMatch?.[2] === "worker" &&
    schemaRawMatch?.[2] === "schema" &&
    workerRawMatch[1] === schemaRawMatch[1]
  ) {
    sourceCommit = workerRawMatch[1];
    version = JSON.parse(
      readFileSync(resolve(repo, "package.json"), "utf8"),
    ).version;
    if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/u.test(version)) {
      throw new Error("package.json version is not a stable SemVer release");
    }
  } else {
    throw new Error(
      `${EDGE_V2_VARIABLES_PATH} worker and schema manifest URLs must both use one versioned yurucommu.com mirror or one exact 40-character Git commit URL`,
    );
  }
  const tag = `v${version}`;
  const prefix = `/artifacts/edge-v2/${tag}/`;
  const baseUrl = `${PUBLIC_ORIGIN}${prefix}`;
  if (!SHA256_PATTERN.test(workerManifestSha256 ?? "")) {
    throw new Error(
      `${EDGE_V2_VARIABLES_PATH} worker_manifest_sha256 is invalid`,
    );
  }
  if (!SHA256_PATTERN.test(schemaManifestSha256 ?? "")) {
    throw new Error(
      `${EDGE_V2_VARIABLES_PATH} schema_manifest_sha256 is invalid`,
    );
  }
  return {
    version,
    tag,
    prefix,
    baseUrl,
    sourceCommit,
    workerManifestUrl,
    workerManifestSha256,
    schemaManifestUrl,
    schemaManifestSha256,
  };
}

/**
 * Read the payload source commit from the checked-in Edge v2 manifests and
 * confirm every local artifact byte equals the Git object addressed by that
 * immutable source URL. The versioned yurucommu.com URL is a public mirror of
 * these bytes; it is not their source identity.
 */
export function readEdgeV2ArtifactSource(repo = REPO, descriptorCommit = null) {
  const workerManifestBytes = readFileSync(
    resolve(repo, EDGE_V2_ARTIFACTS_PATH, "worker-manifest.json"),
  );
  const schemaManifestBytes = readFileSync(
    resolve(repo, EDGE_V2_ARTIFACTS_PATH, "schema-manifest.json"),
  );
  const workerManifest = JSON.parse(workerManifestBytes.toString("utf8"));
  const schemaManifest = JSON.parse(schemaManifestBytes.toString("utf8"));
  if (
    workerManifest?.entrypoint !== "yurucommu-worker.js" ||
    !Array.isArray(workerManifest?.files) ||
    workerManifest.files.length !== 1 ||
    workerManifest.files[0]?.path !== "yurucommu-worker.js" ||
    !Array.isArray(schemaManifest?.files) ||
    schemaManifest.files.length === 0
  ) {
    throw new Error(
      "checked-in Edge v2 artifact manifests have an invalid shape",
    );
  }
  const workerUrl = workerManifest.files[0].url;
  const workerMatch =
    /^https:\/\/raw\.githubusercontent\.com\/takos-inc\/yurucommu\/([0-9a-f]{40})\/deploy\/takoform-edge-v2\/artifacts\/yurucommu-worker\.js$/u.exec(
      workerUrl ?? "",
    );
  if (!workerMatch) {
    throw new Error(
      "checked-in Edge v2 Worker payload must use an exact 40-character takos-inc/yurucommu Git commit URL",
    );
  }
  const sourceCommit = workerMatch[1];
  const baseUrl = `${workerUrl.slice(0, -"yurucommu-worker.js".length)}`;
  const entries = [workerManifest.files[0], ...schemaManifest.files];
  for (const entry of entries) {
    if (
      typeof entry?.path !== "string" ||
      typeof entry?.url !== "string" ||
      !SHA256_PATTERN.test(entry?.sha256 ?? "") ||
      entry.url !== `${baseUrl}${entry.path}`
    ) {
      throw new Error(
        `checked-in Edge v2 artifact source URL does not match the exact commit for ${String(entry?.path)}`,
      );
    }
    const localPath = resolveSafeArtifactPath(
      resolve(repo, EDGE_V2_ARTIFACTS_PATH),
      entry.path,
      "checked-in Edge v2 artifact source",
    );
    const localBytes = readFileSync(localPath);
    const localSha = bytesDigest(localBytes);
    if (localSha !== entry.sha256) {
      throw new Error(
        `checked-in Edge v2 artifact ${entry.path} sha256 ${localSha} does not match its manifest ${entry.sha256}`,
      );
    }
    const gitObject = spawnSync(
      "git",
      ["show", `${sourceCommit}:${EDGE_V2_ARTIFACTS_PATH}/${entry.path}`],
      {
        cwd: repo,
        encoding: null,
        maxBuffer: MAX_FILE_BYTES + 1024,
        timeout: FETCH_TIMEOUT_MS,
      },
    );
    if (gitObject.error) throw gitObject.error;
    if (gitObject.status !== 0 || !Buffer.isBuffer(gitObject.stdout)) {
      throw new Error(
        `pinned Edge v2 artifact commit ${sourceCommit} is unavailable for ${entry.path}`,
      );
    }
    const sourceSha = bytesDigest(gitObject.stdout);
    if (sourceSha !== entry.sha256 || !gitObject.stdout.equals(localBytes)) {
      throw new Error(
        `pinned Edge v2 Git object ${sourceCommit}:${entry.path} differs from the checked-in artifact bytes`,
      );
    }
  }
  if (descriptorCommit !== null) {
    if (!/^[0-9a-f]{40}$/u.test(descriptorCommit)) {
      throw new Error("Edge v2 descriptor source must be an exact Git commit");
    }
    for (const [path, localBytes] of [
      ["worker-manifest.json", workerManifestBytes],
      ["schema-manifest.json", schemaManifestBytes],
    ]) {
      const gitObject = spawnSync(
        "git",
        ["show", `${descriptorCommit}:${EDGE_V2_ARTIFACTS_PATH}/${path}`],
        {
          cwd: repo,
          encoding: null,
          maxBuffer: MAX_MANIFEST_BYTES + 1024,
          timeout: FETCH_TIMEOUT_MS,
        },
      );
      if (gitObject.error) throw gitObject.error;
      if (
        gitObject.status !== 0 ||
        !Buffer.isBuffer(gitObject.stdout) ||
        !gitObject.stdout.equals(localBytes)
      ) {
        throw new Error(
          `pinned Edge v2 descriptor commit ${descriptorCommit} differs for ${path}`,
        );
      }
    }
  }
  return { sourceCommit, descriptorCommit, baseUrl };
}

function edgeV2ContentType(relPath) {
  if (relPath.endsWith(".json")) return "application/json; charset=utf-8";
  if (relPath.endsWith(".js")) return "application/javascript; charset=utf-8";
  if (relPath.endsWith(".sql")) return "application/sql; charset=utf-8";
  return "application/octet-stream";
}

/**
 * Loads the append-only Edge 2.0.0 artifact pin map from `release.lock.json`
 * (`edgeV2Artifacts`) merged with the built-in baseline pins so historical
 * published versions can never be silently dropped or overwritten.
 */
export function readLockedEdgeV2Artifacts(
  repo,
  baselinePins = EDGE_V2_HISTORICAL_MANIFEST_PINS,
) {
  const locked = {};
  for (const [version, pin] of Object.entries(baselinePins)) {
    locked[version] = {
      workerManifestSha256: pin.workerManifestSha256,
      schemaManifestSha256: pin.schemaManifestSha256,
    };
  }
  const lockPath = resolve(repo, RELEASE_LOCK_PATH);
  if (!existsSync(lockPath)) {
    return locked;
  }
  const parsed = JSON.parse(readFileSync(lockPath, "utf8"));
  const table = parsed?.edgeV2Artifacts;
  if (table === undefined) {
    if (Object.keys(baselinePins).length > 0) {
      throw new Error(
        `${RELEASE_LOCK_PATH} is missing edgeV2Artifacts append-only ledger`,
      );
    }
    return locked;
  }
  if (table === null || typeof table !== "object" || Array.isArray(table)) {
    throw new Error(`${RELEASE_LOCK_PATH} edgeV2Artifacts must be an object`);
  }
  for (const [tag, entry] of Object.entries(table)) {
    const match = EDGE_V2_TAG_PATTERN.exec(tag);
    if (!match) {
      throw new Error(
        `${RELEASE_LOCK_PATH} edgeV2Artifacts contains invalid tag ${tag}`,
      );
    }
    const version = match[1];
    const expectedBaseUrl = `${PUBLIC_ORIGIN}/artifacts/edge-v2/${tag}/`;
    const workerUrl = entry?.workerManifest?.url;
    const workerSha = entry?.workerManifest?.sha256;
    const schemaUrl = entry?.schemaManifest?.url;
    const schemaSha = entry?.schemaManifest?.sha256;
    if (entry?.baseUrl !== expectedBaseUrl) {
      throw new Error(
        `${RELEASE_LOCK_PATH} edgeV2Artifacts.${tag}.baseUrl must be ${expectedBaseUrl}`,
      );
    }
    if (workerUrl !== `${expectedBaseUrl}worker-manifest.json`) {
      throw new Error(
        `${RELEASE_LOCK_PATH} edgeV2Artifacts.${tag}.workerManifest.url must be ${expectedBaseUrl}worker-manifest.json`,
      );
    }
    if (schemaUrl !== `${expectedBaseUrl}schema-manifest.json`) {
      throw new Error(
        `${RELEASE_LOCK_PATH} edgeV2Artifacts.${tag}.schemaManifest.url must be ${expectedBaseUrl}schema-manifest.json`,
      );
    }
    if (!SHA256_PATTERN.test(workerSha ?? "")) {
      throw new Error(
        `${RELEASE_LOCK_PATH} edgeV2Artifacts.${tag}.workerManifest.sha256 is invalid`,
      );
    }
    if (!SHA256_PATTERN.test(schemaSha ?? "")) {
      throw new Error(
        `${RELEASE_LOCK_PATH} edgeV2Artifacts.${tag}.schemaManifest.sha256 is invalid`,
      );
    }
    const baseline = baselinePins[version];
    if (
      baseline &&
      (workerSha !== baseline.workerManifestSha256 ||
        schemaSha !== baseline.schemaManifestSha256)
    ) {
      throw new Error(
        `${RELEASE_LOCK_PATH} edgeV2Artifacts.${tag} mutates locked baseline digest for ${tag}`,
      );
    }
    locked[version] = {
      workerManifestSha256: workerSha,
      schemaManifestSha256: schemaSha,
    };
  }
  for (const version of Object.keys(baselinePins)) {
    const tag = `v${version}`;
    if (!Object.hasOwn(table, tag)) {
      throw new Error(
        `${RELEASE_LOCK_PATH} edgeV2Artifacts dropped locked historical version ${tag}`,
      );
    }
  }
  return locked;
}

/**
 * Strictly validates a manifest-relative artifact path (rejecting backslashes,
 * NUL/control bytes, `?`, `#`, Windows drive prefixes, leading/trailing `/`,
 * empty segments, and `.`/`..` traversal) and guarantees containment inside
 * `baseDir`.
 */
function resolveSafeArtifactPath(baseDir, relPath, contextLabel) {
  if (
    typeof relPath !== "string" ||
    !relPath ||
    relPath.startsWith("/") ||
    relPath.endsWith("/") ||
    relPath.includes("\\") ||
    relPath.includes("?") ||
    relPath.includes("#") ||
    /[\x00-\x1f\x7f]/u.test(relPath) ||
    /^[A-Za-z]:/u.test(relPath)
  ) {
    throw new Error(`${contextLabel} contains unsafe path ${String(relPath)}`);
  }
  const segments = relPath.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      throw new Error(`${contextLabel} contains unsafe path ${relPath}`);
    }
  }
  const baseResolved = resolve(baseDir);
  const targetResolved = resolve(baseResolved, relPath);
  const prefix = baseResolved.endsWith(sep) ? baseResolved : baseResolved + sep;
  if (!targetResolved.startsWith(prefix)) {
    throw new Error(
      `${contextLabel} path escapes staging directory: ${relPath}`,
    );
  }
  return targetResolved;
}

const DESCRIPTOR_MANIFEST_NAMES = new Set([
  "worker-manifest.json",
  "schema-manifest.json",
]);

function assertRealDirectory(dirPath, contextLabel) {
  let stats;
  try {
    stats = lstatSync(dirPath);
  } catch (error) {
    throw new Error(`${contextLabel} directory is missing: ${dirPath}`, {
      cause: error,
    });
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(
      `${contextLabel} must be a real directory (symlinks are disallowed): ${dirPath}`,
    );
  }
  return realpathSync(dirPath);
}

/**
 * Resolves a manifest-relative path under `baseDir`, rejecting any symbolic
 * link in `baseDir`, intermediate directories, or the target file itself, and
 * guaranteeing that `realpathSync` stays contained inside `baseDir`.
 */
function resolveVerifiedRegularArtifactFile(baseDir, relPath, contextLabel) {
  resolveSafeArtifactPath(baseDir, relPath, contextLabel);
  const realBase = assertRealDirectory(baseDir, contextLabel);
  const segments = relPath.split("/");
  let cursor = baseDir;
  let finalStats = null;
  for (let index = 0; index < segments.length; index += 1) {
    cursor = join(cursor, segments[index]);
    const stats = lstatSync(cursor);
    if (stats.isSymbolicLink()) {
      throw new Error(
        `${contextLabel} contains disallowed symlink: ${relPath}`,
      );
    }
    if (index < segments.length - 1) {
      if (!stats.isDirectory()) {
        throw new Error(
          `${contextLabel} parent path is not a directory: ${relPath}`,
        );
      }
    } else {
      if (!stats.isFile()) {
        throw new Error(`${contextLabel} must be a regular file: ${relPath}`);
      }
      finalStats = stats;
    }
  }
  const realTarget = realpathSync(cursor);
  const realPrefix = realBase.endsWith(sep) ? realBase : realBase + sep;
  if (!realTarget.startsWith(realPrefix)) {
    throw new Error(
      `${contextLabel} path escapes staging directory via realpath: ${relPath}`,
    );
  }
  return { filePath: realTarget, size: finalStats.size };
}

function readVerifiedRegularArtifactFile(
  baseDir,
  relPath,
  maxBytes,
  contextLabel,
) {
  const { filePath, size } = resolveVerifiedRegularArtifactFile(
    baseDir,
    relPath,
    contextLabel,
  );
  if (size > maxBytes) {
    throw new Error(
      `${contextLabel} ${relPath} exceeds ${maxBytes} byte limit`,
    );
  }
  return { filePath, bytes: readFileSync(filePath) };
}

function assertExactStagedArtifactTree(
  artifactDir,
  allowedRelPaths,
  labelPrefix,
) {
  const realBase = assertRealDirectory(
    artifactDir,
    `staged ${labelPrefix || "artifact"}`,
  );
  const realPrefix = realBase.endsWith(sep) ? realBase : realBase + sep;
  const walk = (currentDir, relPrefix) => {
    const entries = readdirSync(currentDir);
    if (relPrefix && entries.length === 0) {
      throw new Error(
        `staged ${labelPrefix}${relPrefix} is an unlisted empty directory`,
      );
    }
    for (const name of entries) {
      const fullPath = join(currentDir, name);
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      const stats = lstatSync(fullPath);
      if (stats.isSymbolicLink()) {
        throw new Error(
          `staged ${labelPrefix}${relPath} is a disallowed symlink`,
        );
      }
      const realEntry = realpathSync(fullPath);
      if (!realEntry.startsWith(realPrefix)) {
        throw new Error(
          `staged ${labelPrefix}${relPath} escapes staging directory`,
        );
      }
      if (stats.isDirectory()) {
        walk(fullPath, relPath);
      } else if (stats.isFile()) {
        if (!allowedRelPaths.has(relPath)) {
          throw new Error(
            `staged ${labelPrefix}${relPath} is not listed in Edge v2 manifests`,
          );
        }
      } else {
        throw new Error(
          `staged ${labelPrefix}${relPath} is not a regular file or directory`,
        );
      }
    }
  };
  walk(artifactDir, "");
}

async function readBoundedResponseBytes(response, maxBytes, url) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`${url} exceeds ${maxBytes} byte limit`);
  }
  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`${url} exceeds ${maxBytes} byte limit`);
    }
    return buf;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`${url} exceeds ${maxBytes} byte limit`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function fetchDirectIdentityBytes(fetchImpl, url, maxBytes) {
  const response = await fetchImpl(url, {
    method: "GET",
    credentials: "omit",
    redirect: "manual",
    headers: { "accept-encoding": "identity" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (response.status !== 200 || response.redirected) {
    throw new Error(
      `${url} must return direct HTTP 200 without redirects (got HTTP ${response.status})`,
    );
  }
  const encoding = response.headers
    .get("content-encoding")
    ?.trim()
    .toLowerCase();
  if (encoding && encoding !== "identity") {
    throw new Error(
      `${url} returned disallowed content-encoding ${encoding}; Takoserver requires identity`,
    );
  }
  return await readBoundedResponseBytes(response, maxBytes, url);
}

/**
 * Downloads a locked historical Edge 1.0.0 artifact version from the public
 * origin over zero-redirect identity transport and cryptographically verifies
 * both manifests and every referenced file against the locked SHA-256 digests
 * before writing into the staging directory.
 */
async function hydrateLockedHistoricalVersionFromOrigin({
  fetchImpl,
  priorTag,
  expectedPin,
  targetDir,
}) {
  const baseUrl = `${PUBLIC_ORIGIN}/artifacts/edge-v2/${priorTag}/`;
  const workerManifestUrl = `${baseUrl}worker-manifest.json`;
  const schemaManifestUrl = `${baseUrl}schema-manifest.json`;
  const workerManifestBytes = await fetchDirectIdentityBytes(
    fetchImpl,
    workerManifestUrl,
    MAX_MANIFEST_BYTES,
  );
  const schemaManifestBytes = await fetchDirectIdentityBytes(
    fetchImpl,
    schemaManifestUrl,
    MAX_MANIFEST_BYTES,
  );
  const actualWorkerSha = bytesDigest(workerManifestBytes);
  const actualSchemaSha = bytesDigest(schemaManifestBytes);
  if (actualWorkerSha !== expectedPin.workerManifestSha256) {
    throw new Error(
      `hydrated ${priorTag}/worker-manifest.json sha256 ${actualWorkerSha} does not match locked digest ${expectedPin.workerManifestSha256}`,
    );
  }
  if (actualSchemaSha !== expectedPin.schemaManifestSha256) {
    throw new Error(
      `hydrated ${priorTag}/schema-manifest.json sha256 ${actualSchemaSha} does not match locked digest ${expectedPin.schemaManifestSha256}`,
    );
  }
  const workerManifest = JSON.parse(workerManifestBytes.toString("utf8"));
  const schemaManifest = JSON.parse(schemaManifestBytes.toString("utf8"));
  mkdirSync(targetDir, { recursive: true });
  for (const [label, manifest] of [
    ["worker-manifest.json", workerManifest],
    ["schema-manifest.json", schemaManifest],
  ]) {
    if (!Array.isArray(manifest?.files)) {
      throw new Error(`hydrated ${priorTag}/${label} is missing files array`);
    }
    for (const entry of manifest.files) {
      const outPath = resolveSafeArtifactPath(
        targetDir,
        entry?.path,
        `hydrated ${priorTag}/${label}`,
      );
      if (DESCRIPTOR_MANIFEST_NAMES.has(entry.path)) {
        throw new Error(
          `hydrated ${priorTag}/${label} cannot reference descriptor ${entry.path}`,
        );
      }
      const expectedFileUrl = `${baseUrl}${entry.path}`;
      if (entry.url !== expectedFileUrl) {
        throw new Error(
          `hydrated ${priorTag}/${label} entry ${entry.path} url ${entry.url} does not match ${expectedFileUrl}`,
        );
      }
      const fileBytes = await fetchDirectIdentityBytes(
        fetchImpl,
        expectedFileUrl,
        MAX_FILE_BYTES,
      );
      const fileSha = bytesDigest(fileBytes);
      if (fileSha !== entry.sha256) {
        throw new Error(
          `hydrated ${priorTag}/${entry.path} sha256 ${fileSha} does not match manifest digest ${entry.sha256}`,
        );
      }
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, fileBytes);
    }
  }
  writeFileSync(join(targetDir, "worker-manifest.json"), workerManifestBytes);
  writeFileSync(join(targetDir, "schema-manifest.json"), schemaManifestBytes);
}

function collectOrderedTagArtifactFiles(artifactParent, tag) {
  const tagDir = join(artifactParent, tag);
  const { workerManifest, schemaManifest } = verifyStagedEdgeV2Manifests(
    tagDir,
    `${tag}/`,
    tag,
  );
  const orderedRelPaths = [];
  const seen = new Set();
  const pushRel = (relPath) => {
    if (seen.has(relPath)) return;
    seen.add(relPath);
    orderedRelPaths.push(relPath);
  };
  // Upload payload files before descriptor manifests so any reader observing a
  // manifest key immediately resolves every referenced object.
  for (const entry of workerManifest.files) pushRel(entry.path);
  for (const entry of schemaManifest.files) pushRel(entry.path);
  pushRel("worker-manifest.json");
  pushRel("schema-manifest.json");
  return orderedRelPaths.map((relPath) => {
    const maxBytes = DESCRIPTOR_MANIFEST_NAMES.has(relPath)
      ? MAX_MANIFEST_BYTES
      : MAX_FILE_BYTES;
    const { filePath, bytes } = readVerifiedRegularArtifactFile(
      tagDir,
      relPath,
      maxBytes,
      `${tag} R2 key`,
    );
    return {
      tag,
      relPath,
      key: `artifacts/edge-v2/${tag}/${relPath}`,
      filePath,
      bytes: bytes.length,
      sha256: bytesDigest(bytes),
      contentType: edgeV2ContentType(relPath),
      cacheControl: IMMUTABLE_CACHE_CONTROL,
    };
  });
}

function isR2NotFoundFailure(error) {
  const text = `${error?.message ?? ""}\n${error?.stdout ?? ""}\n${error?.stderr ?? ""}`;
  return /specified key does not exist|object not found|code:\s*10007/iu.test(
    text,
  );
}

/**
 * Mirrors all staged Edge 2.0.0 artifact versions to an append-only R2 bucket
 * in two phases: Phase 1 probes every candidate key read-only and fails before
 * any write if an existing immutable object has conflicting bytes; Phase 2
 * invokes `onFirstWrite()` immediately before the first remote put.
 */
export async function mirrorEdgeV2ArtifactsToR2({
  repo = REPO,
  stagingRoot,
  tags,
  bucket,
  command = defaultRun,
  mirrorHook,
  onFirstWrite,
}) {
  if (!R2_BUCKET_PATTERN.test(bucket ?? "")) {
    throw new Error(`invalid R2 mirror bucket name: ${bucket ?? "<empty>"}`);
  }
  const artifactParent = join(stagingRoot, "artifacts", "edge-v2");
  const objects = [];
  for (const tag of tags) {
    objects.push(...collectOrderedTagArtifactFiles(artifactParent, tag));
  }
  if (mirrorHook) {
    const hookResult = await mirrorHook({
      bucket,
      tags: [...tags],
      objects,
      onFirstWrite,
    });
    if (
      hookResult &&
      typeof hookResult === "object" &&
      typeof hookResult.uploaded === "number" &&
      typeof hookResult.skippedIdentical === "number"
    ) {
      return {
        bucket,
        tags: [...tags],
        uploaded: hookResult.uploaded,
        skippedIdentical: hookResult.skippedIdentical,
      };
    }
    return {
      bucket,
      tags: [...tags],
      uploaded: objects.length,
      skippedIdentical: 0,
    };
  }

  // Phase 1: probe every key read-only before performing any remote put so an
  // immutable digest conflict on a later key never leaves earlier writes behind.
  const toUpload = [];
  let skippedIdentical = 0;
  const probeDir = mkdtempSync(join(tmpdir(), "yurucommu-r2-probe-"));
  chmodSync(probeDir, 0o700);
  try {
    for (let index = 0; index < objects.length; index += 1) {
      const obj = objects[index];
      const probePath = join(probeDir, `probe-${index}`);
      let existingDigest = null;
      try {
        await invoke(
          command,
          "wrangler",
          [
            "r2",
            "object",
            "get",
            `${bucket}/${obj.key}`,
            "--file",
            probePath,
            "--remote",
          ],
          { cwd: repo },
        );
        existingDigest = bytesDigest(readFileSync(probePath));
      } catch (error) {
        if (!isR2NotFoundFailure(error)) {
          throw error;
        }
      } finally {
        rmSync(probePath, { force: true });
      }

      if (existingDigest !== null) {
        if (existingDigest !== obj.sha256) {
          throw new Error(
            `refusing to overwrite existing immutable R2 object ${bucket}/${obj.key}: remote sha256 ${existingDigest} differs from staged ${obj.sha256}`,
          );
        }
        skippedIdentical += 1;
      } else {
        toUpload.push(obj);
      }
    }
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }

  // Phase 2: write missing keys (payloads before manifests) only after every
  // probe passed cleanly.
  let uploaded = 0;
  for (const obj of toUpload) {
    if (uploaded === 0 && typeof onFirstWrite === "function") {
      onFirstWrite();
    }
    await invoke(
      command,
      "wrangler",
      [
        "r2",
        "object",
        "put",
        `${bucket}/${obj.key}`,
        "--file",
        obj.filePath,
        "--content-type",
        obj.contentType,
        "--cache-control",
        obj.cacheControl,
        "--remote",
      ],
      { cwd: repo },
    );
    uploaded += 1;
  }

  return {
    bucket,
    tags: [...tags],
    uploaded,
    skippedIdentical,
  };
}

function verifyStagedEdgeV2Manifests(
  artifactDir,
  labelPrefix,
  expectedTag,
  expectedPayloadBaseUrl = null,
  { requireExactTree = true } = {},
) {
  const { bytes: workerManifestBytes } = readVerifiedRegularArtifactFile(
    artifactDir,
    "worker-manifest.json",
    MAX_MANIFEST_BYTES,
    `staged ${labelPrefix}worker-manifest.json`,
  );
  const { bytes: schemaManifestBytes } = readVerifiedRegularArtifactFile(
    artifactDir,
    "schema-manifest.json",
    MAX_MANIFEST_BYTES,
    `staged ${labelPrefix}schema-manifest.json`,
  );
  const workerManifest = JSON.parse(workerManifestBytes.toString("utf8"));
  const schemaManifest = JSON.parse(schemaManifestBytes.toString("utf8"));
  const expectedBaseUrl = expectedTag
    ? `${PUBLIC_ORIGIN}/artifacts/edge-v2/${expectedTag}/`
    : null;
  const allowedRelPaths = new Set(DESCRIPTOR_MANIFEST_NAMES);
  const verifiedFiles = new Map();
  for (const [label, manifest] of [
    ["worker-manifest.json", workerManifest],
    ["schema-manifest.json", schemaManifest],
  ]) {
    if (!Array.isArray(manifest?.files)) {
      throw new Error(`${labelPrefix}${label} is missing files array`);
    }
    for (const entry of manifest.files) {
      if (DESCRIPTOR_MANIFEST_NAMES.has(entry?.path)) {
        throw new Error(
          `${labelPrefix}${label} cannot reference descriptor ${entry.path}`,
        );
      }
      const { bytes: entryBytes } = readVerifiedRegularArtifactFile(
        artifactDir,
        entry?.path,
        MAX_FILE_BYTES,
        `${labelPrefix}${label}`,
      );
      const matchesSiteMirror =
        expectedBaseUrl && entry.url === `${expectedBaseUrl}${entry.path}`;
      const matchesPinnedSource =
        EDGE_V2_SOURCE_BASE_PATTERN.test(
          typeof entry.url === "string"
            ? entry.url.slice(0, -String(entry.path).length)
            : "",
        ) && expectedPayloadBaseUrl === null;
      const matchesExplicitBase =
        expectedPayloadBaseUrl !== null &&
        entry.url === `${expectedPayloadBaseUrl}${entry.path}`;
      if (
        (expectedPayloadBaseUrl !== null && !matchesExplicitBase) ||
        (expectedPayloadBaseUrl === null &&
          expectedBaseUrl &&
          !matchesSiteMirror &&
          !matchesPinnedSource)
      ) {
        throw new Error(
          `staged ${labelPrefix}${label} entry ${entry.path} url ${entry.url} does not match its versioned mirror or pinned Git source`,
        );
      }
      const entrySha = bytesDigest(entryBytes);
      if (entrySha !== entry.sha256) {
        throw new Error(
          `staged ${labelPrefix}${entry.path} sha256 ${entrySha} does not match ${label} entry ${entry.sha256}`,
        );
      }
      allowedRelPaths.add(entry.path);
      verifiedFiles.set(entry.path, entryBytes);
    }
  }
  if (requireExactTree) {
    assertExactStagedArtifactTree(artifactDir, allowedRelPaths, labelPrefix);
  }
  return {
    workerManifestBytes,
    schemaManifestBytes,
    workerManifest,
    schemaManifest,
    verifiedFiles,
  };
}

/**
 * Verifies an archived historical Edge v2 directory against its pinned
 * manifest digests (rejecting any symlink or path escape) and copies ONLY
 * `worker-manifest.json`, `schema-manifest.json`, and the exact manifest-listed
 * regular files into a fresh `targetDir`.
 */
function stageVerifiedArchiveEdgeV2Version({
  sourceDir,
  priorTag,
  expectedPin,
  targetDir,
}) {
  assertRealDirectory(sourceDir, `archived ${priorTag}`);
  const { bytes: workerManifestBytes } = readVerifiedRegularArtifactFile(
    sourceDir,
    "worker-manifest.json",
    MAX_MANIFEST_BYTES,
    `archived ${priorTag}/worker-manifest.json`,
  );
  const { bytes: schemaManifestBytes } = readVerifiedRegularArtifactFile(
    sourceDir,
    "schema-manifest.json",
    MAX_MANIFEST_BYTES,
    `archived ${priorTag}/schema-manifest.json`,
  );
  const archivedWorkerSha = bytesDigest(workerManifestBytes);
  const archivedSchemaSha = bytesDigest(schemaManifestBytes);
  if (archivedWorkerSha !== expectedPin.workerManifestSha256) {
    throw new Error(
      `archived ${priorTag}/worker-manifest.json sha256 ${archivedWorkerSha} does not match pinned historical digest ${expectedPin.workerManifestSha256}`,
    );
  }
  if (archivedSchemaSha !== expectedPin.schemaManifestSha256) {
    throw new Error(
      `archived ${priorTag}/schema-manifest.json sha256 ${archivedSchemaSha} does not match pinned historical digest ${expectedPin.schemaManifestSha256}`,
    );
  }
  const { verifiedFiles } = verifyStagedEdgeV2Manifests(
    sourceDir,
    `${priorTag}/`,
    priorTag,
    null,
    { requireExactTree: false },
  );
  mkdirSync(targetDir, { recursive: true });
  for (const [relPath, fileBytes] of verifiedFiles.entries()) {
    const outPath = resolveSafeArtifactPath(
      targetDir,
      relPath,
      `staged ${priorTag}/`,
    );
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, fileBytes);
  }
  writeFileSync(join(targetDir, "worker-manifest.json"), workerManifestBytes);
  writeFileSync(join(targetDir, "schema-manifest.json"), schemaManifestBytes);
}

async function stageSiteWithEdgeV2Artifacts({
  repo,
  environment,
  siteRoot,
  command,
  fetchImpl = fetch,
  stageHook,
  preservedEdgeV2ArtifactsDir,
  hydrateHistoricalFromOrigin,
  historicalManifestPins = EDGE_V2_HISTORICAL_MANIFEST_PINS,
}) {
  const pinned = readPinnedEdgeV2Artifacts(repo);
  const lockedPins = readLockedEdgeV2Artifacts(repo, historicalManifestPins);
  const existingLocked = lockedPins[pinned.version];
  if (environment === "production" && !existingLocked) {
    throw new Error(
      `refusing to deploy unlocked Edge v2 artifact ${pinned.tag} to production; record ${pinned.tag} in ${RELEASE_LOCK_PATH} edgeV2Artifacts first`,
    );
  }
  if (
    existingLocked &&
    (pinned.workerManifestSha256 !== existingLocked.workerManifestSha256 ||
      pinned.schemaManifestSha256 !== existingLocked.schemaManifestSha256)
  ) {
    throw new Error(
      `refusing to overwrite locked immutable Edge v2 artifact ${pinned.tag}: ${EDGE_V2_VARIABLES_PATH} digests do not match ${RELEASE_LOCK_PATH}`,
    );
  }
  const priorEntries = Object.entries(lockedPins).filter(
    ([version]) => version !== pinned.version,
  );
  const priorTags = priorEntries.map(([version]) => `v${version}`);
  const archiveDir =
    preservedEdgeV2ArtifactsDir ?? process.env[EDGE_V2_ARCHIVE_ENV]?.trim();
  const hydrateEnabled =
    hydrateHistoricalFromOrigin ??
    process.env[EDGE_V2_HYDRATE_ENV]?.trim() === "1";
  if (priorTags.length > 0 && !archiveDir && !hydrateEnabled) {
    throw new Error(
      `refusing to wipe historical Edge v2 artifacts (${priorTags.join(", ")}) on Cloudflare Pages snapshot deploy; supply ${EDGE_V2_ARCHIVE_ENV} containing each prior v<version>/ directory, set ${EDGE_V2_HYDRATE_ENV}=1 for digest-pinned origin hydration, or move /artifacts/edge-v2/* to append-only R2`,
    );
  }
  const stagingRoot = mkdtempSync(join(tmpdir(), "yurucommu-site-stage-"));
  chmodSync(stagingRoot, 0o700);
  try {
    cpSync(siteRoot, stagingRoot, { recursive: true });
    const artifactParent = join(stagingRoot, "artifacts", "edge-v2");
    mkdirSync(artifactParent, { recursive: true });
    const preservedReadbackFiles = [];
    for (const [priorVersion, expectedPin] of priorEntries) {
      const priorTag = `v${priorVersion}`;
      const targetDir = join(artifactParent, priorTag);
      const sourceDir = archiveDir ? resolve(archiveDir, priorTag) : null;
      let sourceStats = null;
      if (sourceDir) {
        try {
          sourceStats = lstatSync(sourceDir);
        } catch (error) {
          if (error?.code !== "ENOENT") throw error;
        }
      }
      if (sourceStats) {
        if (sourceStats.isSymbolicLink() || !sourceStats.isDirectory()) {
          throw new Error(
            `archived ${priorTag} path under ${archiveDir} must be a real directory (symlinks are disallowed)`,
          );
        }
        stageVerifiedArchiveEdgeV2Version({
          sourceDir,
          priorTag,
          expectedPin,
          targetDir,
        });
      } else if (hydrateEnabled) {
        await hydrateLockedHistoricalVersionFromOrigin({
          fetchImpl,
          priorTag,
          expectedPin,
          targetDir,
        });
      } else {
        throw new Error(
          `missing archived historical Edge v2 artifact directory ${priorTag} under ${archiveDir}; refusing upload that would wipe ${priorTag}`,
        );
      }
      const { workerManifestBytes, schemaManifestBytes, workerManifest } =
        verifyStagedEdgeV2Manifests(targetDir, `${priorTag}/`, priorTag);
      const archivedWorkerSha = bytesDigest(workerManifestBytes);
      const archivedSchemaSha = bytesDigest(schemaManifestBytes);
      if (archivedWorkerSha !== expectedPin.workerManifestSha256) {
        throw new Error(
          `archived ${priorTag}/worker-manifest.json sha256 ${archivedWorkerSha} does not match pinned historical digest ${expectedPin.workerManifestSha256}`,
        );
      }
      if (archivedSchemaSha !== expectedPin.schemaManifestSha256) {
        throw new Error(
          `archived ${priorTag}/schema-manifest.json sha256 ${archivedSchemaSha} does not match pinned historical digest ${expectedPin.schemaManifestSha256}`,
        );
      }
      preservedReadbackFiles.push(
        {
          path: `/artifacts/edge-v2/${priorTag}/worker-manifest.json`,
          bytes: workerManifestBytes.length,
          sha256: archivedWorkerSha,
        },
        {
          path: `/artifacts/edge-v2/${priorTag}/schema-manifest.json`,
          bytes: schemaManifestBytes.length,
          sha256: archivedSchemaSha,
        },
      );
      const priorWorkerEntry = workerManifest.files[0];
      if (priorWorkerEntry) {
        const priorWorkerBytes = readFileSync(
          join(targetDir, priorWorkerEntry.path),
        );
        preservedReadbackFiles.push({
          path: `/artifacts/edge-v2/${priorTag}/${priorWorkerEntry.path}`,
          bytes: priorWorkerBytes.length,
          sha256: priorWorkerEntry.sha256,
        });
      }
    }
    const artifactSource = stageHook
      ? { sourceCommit: null, descriptorCommit: null, baseUrl: pinned.baseUrl }
      : readEdgeV2ArtifactSource(repo, pinned.sourceCommit);
    const artifactDir = join(artifactParent, pinned.tag);
    if (stageHook) {
      await stageHook({
        repo,
        outputDir: artifactDir,
        baseUrl: pinned.baseUrl,
        payloadBaseUrl: artifactSource.baseUrl,
        pinned,
      });
    } else {
      await invoke(
        command,
        "bun",
        [
          EDGE_V2_PREPARE_SCRIPT,
          artifactDir,
          artifactSource.baseUrl,
          "--build",
        ],
        { cwd: repo },
      );
    }

    const { bytes: workerManifestBytes } = readVerifiedRegularArtifactFile(
      artifactDir,
      "worker-manifest.json",
      MAX_MANIFEST_BYTES,
      "built worker-manifest.json",
    );
    const { bytes: schemaManifestBytes } = readVerifiedRegularArtifactFile(
      artifactDir,
      "schema-manifest.json",
      MAX_MANIFEST_BYTES,
      "built schema-manifest.json",
    );
    const { bytes: workerEntryBytes } = readVerifiedRegularArtifactFile(
      artifactDir,
      "yurucommu-worker.js",
      MAX_FILE_BYTES,
      "built yurucommu-worker.js",
    );
    const workerManifestSha = bytesDigest(workerManifestBytes);
    const schemaManifestSha = bytesDigest(schemaManifestBytes);
    const workerEntrySha = bytesDigest(workerEntryBytes);
    if (workerManifestSha !== pinned.workerManifestSha256) {
      throw new Error(
        `built worker-manifest.json sha256 ${workerManifestSha} does not match pinned ${pinned.workerManifestSha256} in ${EDGE_V2_VARIABLES_PATH}`,
      );
    }
    if (schemaManifestSha !== pinned.schemaManifestSha256) {
      throw new Error(
        `built schema-manifest.json sha256 ${schemaManifestSha} does not match pinned ${pinned.schemaManifestSha256} in ${EDGE_V2_VARIABLES_PATH}`,
      );
    }
    const { schemaManifest } = verifyStagedEdgeV2Manifests(
      artifactDir,
      "",
      pinned.tag,
      stageHook ? pinned.baseUrl : artifactSource.baseUrl,
    );

    const readbackFiles = [
      {
        path: `${pinned.prefix}worker-manifest.json`,
        bytes: workerManifestBytes.length,
        sha256: workerManifestSha,
      },
      {
        path: `${pinned.prefix}schema-manifest.json`,
        bytes: schemaManifestBytes.length,
        sha256: schemaManifestSha,
      },
      {
        path: `${pinned.prefix}yurucommu-worker.js`,
        bytes: workerEntryBytes.length,
        sha256: workerEntrySha,
      },
    ];
    const firstMigration = schemaManifest.files[0];
    if (firstMigration) {
      const firstMigrationBytes = readFileSync(
        join(artifactDir, firstMigration.path),
      );
      readbackFiles.push({
        path: `${pinned.prefix}${firstMigration.path}`,
        bytes: firstMigrationBytes.length,
        sha256: firstMigration.sha256,
      });
    }
    readbackFiles.push(...preservedReadbackFiles);

    return {
      stagingRoot,
      artifacts: {
        version: pinned.version,
        tag: pinned.tag,
        prefix: pinned.prefix,
        sourceCommit: artifactSource.sourceCommit,
        descriptorCommit: artifactSource.descriptorCommit,
        preservedTags: priorTags,
        files: readbackFiles,
      },
    };
  } catch (error) {
    rmSync(stagingRoot, { recursive: true, force: true });
    throw error;
  }
}

async function sourceIdentity(environment, git) {
  if (environment === "production") {
    const dirty = await gitText(git, [
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
    ]);
    if (dirty) throw new Error("production requires a clean worktree");
    const branch = await gitText(git, ["branch", "--show-current"]);
    if (branch !== "main")
      throw new Error(
        `production requires main, found ${branch || "detached HEAD"}`,
      );
    await git([
      "fetch",
      "--quiet",
      "origin",
      "refs/heads/main:refs/remotes/origin/main",
    ]);
    const commit = await gitText(git, ["rev-parse", "HEAD"]);
    const remote = await gitText(git, [
      "rev-parse",
      "refs/remotes/origin/main",
    ]);
    if (commit !== remote)
      throw new Error("HEAD is not equal to freshly fetched origin/main");
    return { branch, commit };
  }

  let branch = "integration";
  let commit = null;
  try {
    branch =
      (await gitText(git, ["branch", "--show-current"])) || "integration";
  } catch {
    // A provider-only harness may not have a Git checkout.
  }
  try {
    commit = await gitText(git, ["rev-parse", "HEAD"]);
  } catch {
    // Dirty integration bytes are intentionally identified as the worktree.
  }
  return { branch, commit };
}

function deploymentUrl(value) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    throw new Error("Wrangler did not return a deployment URL");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    !IMMUTABLE_HOST.test(url.hostname) ||
    url.hostname.startsWith("main.")
  ) {
    throw new Error(`unsafe Pages deployment URL: ${url}`);
  }
  return url.origin;
}

export function parsePagesDeploymentUrl(result) {
  if (result && typeof result === "object" && result.url)
    return deploymentUrl(result.url);
  const text = `${outputOf(result).stdout}\n${outputOf(result).stderr}`;
  const matches = [
    ...text.matchAll(
      new RegExp(
        `https://[a-z0-9-]+\\.${PROJECT}\\.pages\\.dev[^\\s"'<>]*`,
        "gu",
      ),
    ),
  ];
  for (const match of matches.reverse()) {
    const candidate = match[0].replace(/[,;!?)]{1,}$/u, "");
    try {
      return deploymentUrl(candidate);
    } catch {
      // A malformed Pages-looking token must not hide a later valid URL.
    }
  }
  throw new Error("Wrangler output did not contain an immutable Pages URL");
}

async function readback(fetchImpl, origin, expected, providerReadback) {
  if (providerReadback) {
    const result = await providerReadback({ origin, path: "/", expected });
    if (
      result?.status !== 200 ||
      result.bytes !== expected.bytes ||
      result.sha256 !== expected.sha256
    ) {
      throw new Error(`${origin}/ did not serve the uploaded index.html bytes`);
    }
    return result;
  }
  const response = await fetchImpl(`${origin}/`);
  if (response.status !== 200)
    throw new Error(`${origin}/ returned HTTP ${response.status}`);
  const body = Buffer.from(await response.arrayBuffer());
  const digest = bytesDigest(body);
  if (body.length !== expected.bytes || digest !== expected.sha256) {
    throw new Error(`${origin}/ did not serve the uploaded index.html bytes`);
  }
  return {
    origin,
    path: "/",
    status: response.status,
    bytes: body.length,
    sha256: digest,
  };
}

/**
 * Verifies staged Edge 2.0.0 artifacts under the exact anonymous zero-redirect
 * identity-encoding transport that Edge 2.0.0 Hosts enforce.
 */
async function readbackEdgeV2Artifact(
  fetchImpl,
  origin,
  file,
  providerReadback,
) {
  if (providerReadback) {
    const result = await providerReadback({
      origin,
      path: file.path,
      expected: { bytes: file.bytes, sha256: file.sha256 },
    });
    if (
      result?.status !== 200 ||
      result.bytes !== file.bytes ||
      result.sha256 !== file.sha256
    ) {
      throw new Error(
        `${origin}${file.path} did not serve the staged Edge v2 artifact bytes`,
      );
    }
    return result;
  }
  const url = `${origin}${file.path}`;
  const response = await fetchImpl(url, {
    method: "GET",
    credentials: "omit",
    redirect: "manual",
    headers: { "accept-encoding": "identity" },
  });
  if (response.status !== 200 || response.redirected) {
    throw new Error(
      `${url} must return direct HTTP 200 without redirects (got HTTP ${response.status})`,
    );
  }
  const encoding = response.headers
    .get("content-encoding")
    ?.trim()
    .toLowerCase();
  if (encoding && encoding !== "identity") {
    throw new Error(
      `${url} returned disallowed content-encoding ${encoding}; Takoserver requires identity`,
    );
  }
  const body = Buffer.from(await response.arrayBuffer());
  const digest = bytesDigest(body);
  if (body.length !== file.bytes || digest !== file.sha256) {
    throw new Error(
      `${url} bytes drifted (got sha256 ${digest}, expected ${file.sha256})`,
    );
  }
  return {
    origin,
    path: file.path,
    status: response.status,
    bytes: body.length,
    sha256: digest,
  };
}

function releaseEvidence({
  environment,
  source,
  siteDigest,
  deploymentUrl: url,
  edgeV2Artifacts,
}) {
  return {
    environment,
    ...(source.commit ? { commit: source.commit } : {}),
    branch: source.branch,
    site: SITE,
    siteSha256: siteDigest,
    ...(url ? { deploymentUrl: url } : {}),
    ...(edgeV2Artifacts ? { edgeV2Artifacts } : {}),
  };
}

export async function deployYurucommuSite({
  repo = REPO,
  environment,
  includeEdgeV2Artifacts = false,
  preservedEdgeV2ArtifactsDir,
  hydrateHistoricalFromOrigin,
  r2MirrorBucket,
  historicalManifestPins = EDGE_V2_HISTORICAL_MANIFEST_PINS,
  run = defaultRun,
  git,
  fetchImpl = fetch,
  provider = {},
} = {}) {
  if (!ENVIRONMENTS.has(environment)) {
    throw new YurucommuSiteReleaseFailure(
      "site deployment requires --environment=integration or --environment=production",
      {
        phase: "PRE_UPLOAD_FAILURE",
        evidence: { environment: environment ?? null },
      },
    );
  }
  const command = provider.run ?? run;
  const gitRun = git ?? ((args) => command("git", args, { cwd: repo }));
  const source = { branch: "integration", commit: null };
  let siteDigest = null;
  let uploadStarted = false;
  let url = null;
  let providerOutput = null;
  let stagingRoot = null;
  let stagedArtifacts = null;
  let r2MirrorResult = null;
  let r2MirrorBucketUsed = null;
  try {
    Object.assign(source, await sourceIdentity(environment, gitRun));
    const siteRoot = resolve(repo, SITE);
    if (!existsSync(siteRoot) || !statSync(siteRoot).isDirectory()) {
      throw new Error(`${SITE}/ is missing or is not a directory`);
    }
    if (provider.check) await provider.check({ repo, environment, siteRoot });
    else await invoke(command, CHECK[0], CHECK.slice(1), { cwd: repo });

    const index = readFileSync(join(siteRoot, "index.html"));
    siteDigest = bytesDigest(index);

    let uploadRoot = siteRoot;
    if (includeEdgeV2Artifacts) {
      const staged = await stageSiteWithEdgeV2Artifacts({
        repo,
        environment,
        siteRoot,
        command,
        fetchImpl,
        stageHook: provider.stageEdgeV2Artifacts,
        preservedEdgeV2ArtifactsDir,
        hydrateHistoricalFromOrigin,
        historicalManifestPins,
      });
      stagingRoot = staged.stagingRoot;
      stagedArtifacts = staged.artifacts;
      uploadRoot = stagingRoot;

      const mirrorBucket =
        r2MirrorBucket ?? process.env[EDGE_V2_R2_BUCKET_ENV]?.trim();
      if (mirrorBucket) {
        r2MirrorBucketUsed = mirrorBucket;
        r2MirrorResult = await mirrorEdgeV2ArtifactsToR2({
          repo,
          stagingRoot,
          tags: [...stagedArtifacts.preservedTags, stagedArtifacts.tag],
          bucket: mirrorBucket,
          command,
          mirrorHook: provider.mirrorToR2,
          onFirstWrite: () => {
            uploadStarted = true;
          },
        });
        if (r2MirrorResult.uploaded > 0) {
          uploadStarted = true;
        }
      }
    }

    const uploadArgs = [
      "pages",
      "deploy",
      uploadRoot,
      "--project-name",
      PROJECT,
      "--branch",
      source.branch,
      `--commit-dirty=${environment === "integration" ? "true" : "false"}`,
    ];
    let raw;
    if (provider.upload) {
      uploadStarted = true;
      raw = await provider.upload({
        repo,
        environment,
        siteRoot: uploadRoot,
        branch: source.branch,
        commit: source.commit,
      });
    } else {
      raw = await invoke(command, "wrangler", uploadArgs, {
        cwd: repo,
        onSpawn: () => {
          uploadStarted = true;
        },
      });
    }
    providerOutput = outputOf(raw);
    url = parsePagesDeploymentUrl(raw);

    const expected = { bytes: index.length, sha256: siteDigest };
    const immutable = await readback(
      fetchImpl,
      url,
      expected,
      provider.readback,
    );
    const publicReadback =
      environment === "production"
        ? await readback(fetchImpl, PUBLIC_ORIGIN, expected, provider.readback)
        : null;

    let edgeV2Evidence = null;
    if (stagedArtifacts) {
      const immutableArtifacts = [];
      const publicArtifacts = [];
      for (const file of stagedArtifacts.files) {
        immutableArtifacts.push(
          await readbackEdgeV2Artifact(
            fetchImpl,
            url,
            file,
            provider.readbackArtifact,
          ),
        );
        if (environment === "production") {
          publicArtifacts.push(
            await readbackEdgeV2Artifact(
              fetchImpl,
              PUBLIC_ORIGIN,
              file,
              provider.readbackArtifact,
            ),
          );
        }
      }
      edgeV2Evidence = {
        version: stagedArtifacts.version,
        prefix: stagedArtifacts.prefix,
        ...(stagedArtifacts.preservedTags.length > 0
          ? { preservedTags: stagedArtifacts.preservedTags }
          : {}),
        ...(r2MirrorResult ? { r2Mirror: r2MirrorResult } : {}),
        immutableReadbacks: immutableArtifacts,
        ...(environment === "production"
          ? { publicReadbacks: publicArtifacts }
          : {}),
      };
    }

    const result = {
      kind: "takos.deploy-result@v1",
      surface: SURFACE,
      target: `cloudflare-pages:${PROJECT}`,
      ...releaseEvidence({
        environment,
        source,
        siteDigest,
        deploymentUrl: url,
        edgeV2Artifacts: edgeV2Evidence,
      }),
      immutableReadback: immutable,
      ...(publicReadback ? { publicReadback } : {}),
      status: "PUBLISHED",
    };
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result;
  } catch (error) {
    const phase = uploadStarted
      ? "POST_UPLOAD_INDETERMINATE"
      : "PRE_UPLOAD_FAILURE";
    if (error instanceof YurucommuSiteReleaseFailure) throw error;
    throw new YurucommuSiteReleaseFailure(
      error instanceof Error ? error.message : "site publication failed",
      {
        phase,
        evidence: releaseEvidence({
          environment,
          source,
          siteDigest,
          deploymentUrl: url,
          edgeV2Artifacts: stagedArtifacts
            ? {
                version: stagedArtifacts.version,
                prefix: stagedArtifacts.prefix,
                ...(stagedArtifacts.preservedTags.length > 0
                  ? { preservedTags: stagedArtifacts.preservedTags }
                  : {}),
                ...(r2MirrorResult
                  ? { r2Mirror: r2MirrorResult }
                  : r2MirrorBucketUsed && uploadStarted
                    ? {
                        r2Mirror: {
                          bucket: r2MirrorBucketUsed,
                          tags: [
                            ...stagedArtifacts.preservedTags,
                            stagedArtifacts.tag,
                          ],
                          indeterminate: true,
                        },
                      }
                    : {}),
              }
            : null,
        }),
        provider:
          providerOutput ??
          (error instanceof CommandFailure
            ? { stdout: error.stdout, stderr: error.stderr }
            : null),
        cause: error instanceof Error ? error : undefined,
      },
    );
  } finally {
    if (stagingRoot) {
      rmSync(stagingRoot, { recursive: true, force: true });
    }
  }
}

export function reportYurucommuSiteReleaseFailure(error) {
  const failure =
    error instanceof YurucommuSiteReleaseFailure
      ? error
      : new YurucommuSiteReleaseFailure(String(error), {
          phase: "PRE_UPLOAD_FAILURE",
        });
  process.stderr.write(
    `deploy blocked [${failure.phase}]: ${failure.message}\n`,
  );
  if (failure.phase !== "PRE_UPLOAD_FAILURE") {
    process.stderr.write(
      "Upload may have completed; reconcile the immutable URL before retrying.\n",
    );
  }
  const result = {
    kind: "takos.deploy-result@v1",
    surface: SURFACE,
    target: `cloudflare-pages:${PROJECT}`,
    ...failure.evidence,
    failurePhase: failure.phase,
    status:
      failure.phase === "PRE_UPLOAD_FAILURE" ? "BLOCKED" : "INDETERMINATE",
  };
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
