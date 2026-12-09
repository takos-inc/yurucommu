import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SITE = "site";
const PROJECT = "yurucommu-website";
const PUBLIC_ORIGIN = "https://yurucommu.com";
const SURFACE = "yurucommu-site";
const CHECK = ["bun", "run", "check:site"];
const EDGE_V1_VARIABLES_PATH = "deploy/takoform-edge-v1/variables.tf";
const EDGE_V1_PREPARE_SCRIPT = "scripts/prepare-takoform-edge-v1-artifacts.ts";
/**
 * Published immutable Edge 1.0.0 artifact versions hosted under
 * `https://yurucommu.com/artifacts/edge-v1/v<version>/` and their pinned
 * manifest SHA-256 digests.
 *
 * Cloudflare Pages deploys replace the entire uploaded directory snapshot.
 * Until `/artifacts/edge-v1/*` is backed by an append-only R2 bucket, any
 * deploy whose active `deploy/takoform-edge-v1/variables.tf` moves past a
 * previously published artifact version must carry all historical versions in
 * the staging directory (via `YURUCOMMU_EDGE_V1_ARCHIVE_DIR` /
 * `preservedEdgeV1ArtifactsDir`), verify their pinned manifest SHA-256 digests
 * before upload, and verify them on post-upload readback.
 */
export const EDGE_V1_HISTORICAL_MANIFEST_PINS = Object.freeze({
  "2.5.2": Object.freeze({
    workerManifestSha256:
      "160dbd745eec6ca06de1545d08bb0c061133dd06196b6dc34fb5ba89b83cf0ee",
    schemaManifestSha256:
      "dc8138d4190d3fe28778d26164fa7f3c763c02ea082958cb45493b5dfad4edcd",
  }),
});
export const EDGE_V1_PUBLISHED_ARTIFACT_VERSIONS = Object.freeze(
  Object.keys(EDGE_V1_HISTORICAL_MANIFEST_PINS),
);
const EDGE_V1_ARCHIVE_ENV = "YURUCOMMU_EDGE_V1_ARCHIVE_DIR";
const EDGE_V1_MANIFEST_URL_PATTERN = new RegExp(
  `^${PUBLIC_ORIGIN.replaceAll(".", "\\.")}/artifacts/edge-v1/v([0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?)/(worker|schema)-manifest\\.json$`,
  "u",
);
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

function readPinnedEdgeV1Artifacts(repo) {
  const varsSource = readFileSync(
    resolve(repo, EDGE_V1_VARIABLES_PATH),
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
  const workerMatch = EDGE_V1_MANIFEST_URL_PATTERN.exec(
    workerManifestUrl ?? "",
  );
  const schemaMatch = EDGE_V1_MANIFEST_URL_PATTERN.exec(
    schemaManifestUrl ?? "",
  );
  if (workerMatch?.[2] !== "worker") {
    throw new Error(
      `${EDGE_V1_VARIABLES_PATH} worker_manifest_url is ${workerManifestUrl ?? "<missing>"}, expected ${PUBLIC_ORIGIN}/artifacts/edge-v1/v<version>/worker-manifest.json`,
    );
  }
  if (schemaMatch?.[2] !== "schema") {
    throw new Error(
      `${EDGE_V1_VARIABLES_PATH} schema_manifest_url is ${schemaManifestUrl ?? "<missing>"}, expected ${PUBLIC_ORIGIN}/artifacts/edge-v1/v<version>/schema-manifest.json`,
    );
  }
  const version = workerMatch[1];
  if (schemaMatch[1] !== version) {
    throw new Error(
      `${EDGE_V1_VARIABLES_PATH} schema_manifest_url version v${schemaMatch[1]} does not match worker_manifest_url version v${version}`,
    );
  }
  const tag = `v${version}`;
  const prefix = `/artifacts/edge-v1/${tag}/`;
  const baseUrl = `${PUBLIC_ORIGIN}${prefix}`;
  if (!SHA256_PATTERN.test(workerManifestSha256 ?? "")) {
    throw new Error(
      `${EDGE_V1_VARIABLES_PATH} worker_manifest_sha256 is invalid`,
    );
  }
  if (!SHA256_PATTERN.test(schemaManifestSha256 ?? "")) {
    throw new Error(
      `${EDGE_V1_VARIABLES_PATH} schema_manifest_sha256 is invalid`,
    );
  }
  return {
    version,
    tag,
    prefix,
    baseUrl,
    workerManifestUrl,
    workerManifestSha256,
    schemaManifestUrl,
    schemaManifestSha256,
  };
}

function verifyStagedEdgeV1Manifests(artifactDir, labelPrefix) {
  const workerManifestBytes = readFileSync(
    join(artifactDir, "worker-manifest.json"),
  );
  const schemaManifestBytes = readFileSync(
    join(artifactDir, "schema-manifest.json"),
  );
  const workerManifest = JSON.parse(workerManifestBytes.toString("utf8"));
  const schemaManifest = JSON.parse(schemaManifestBytes.toString("utf8"));
  for (const [label, manifest] of [
    ["worker-manifest.json", workerManifest],
    ["schema-manifest.json", schemaManifest],
  ]) {
    if (!Array.isArray(manifest?.files)) {
      throw new Error(`${labelPrefix}${label} is missing files array`);
    }
    for (const entry of manifest.files) {
      if (
        typeof entry?.path !== "string" ||
        !entry.path ||
        entry.path.startsWith("/") ||
        entry.path.includes("..")
      ) {
        throw new Error(
          `${labelPrefix}${label} contains unsafe path ${entry?.path}`,
        );
      }
      const entryBytes = readFileSync(join(artifactDir, entry.path));
      const entrySha = bytesDigest(entryBytes);
      if (entrySha !== entry.sha256) {
        throw new Error(
          `staged ${labelPrefix}${entry.path} sha256 ${entrySha} does not match ${label} entry ${entry.sha256}`,
        );
      }
    }
  }
  return {
    workerManifestBytes,
    schemaManifestBytes,
    workerManifest,
    schemaManifest,
  };
}

async function stageSiteWithEdgeV1Artifacts({
  repo,
  siteRoot,
  command,
  stageHook,
  preservedEdgeV1ArtifactsDir,
  historicalManifestPins = EDGE_V1_HISTORICAL_MANIFEST_PINS,
}) {
  const pinned = readPinnedEdgeV1Artifacts(repo);
  const priorEntries = Object.entries(historicalManifestPins).filter(
    ([version]) => version !== pinned.version,
  );
  const priorTags = priorEntries.map(([version]) => `v${version}`);
  const archiveDir =
    preservedEdgeV1ArtifactsDir ?? process.env[EDGE_V1_ARCHIVE_ENV]?.trim();
  if (priorTags.length > 0 && !archiveDir) {
    throw new Error(
      `refusing to wipe historical Edge v1 artifacts (${priorTags.join(", ")}) on Cloudflare Pages snapshot deploy; supply ${EDGE_V1_ARCHIVE_ENV} containing each prior v<version>/ directory or move /artifacts/edge-v1/* to append-only R2`,
    );
  }
  const stagingRoot = mkdtempSync(join(tmpdir(), "yurucommu-site-stage-"));
  chmodSync(stagingRoot, 0o700);
  try {
    cpSync(siteRoot, stagingRoot, { recursive: true });
    const artifactParent = join(stagingRoot, "artifacts", "edge-v1");
    mkdirSync(artifactParent, { recursive: true });
    const preservedReadbackFiles = [];
    for (const [priorVersion, expectedPin] of priorEntries) {
      const priorTag = `v${priorVersion}`;
      const sourceDir = resolve(archiveDir, priorTag);
      if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
        throw new Error(
          `missing archived historical Edge v1 artifact directory ${priorTag} under ${archiveDir}; refusing upload that would wipe ${priorTag}`,
        );
      }
      const targetDir = join(artifactParent, priorTag);
      cpSync(sourceDir, targetDir, { recursive: true });
      const { workerManifestBytes, schemaManifestBytes } =
        verifyStagedEdgeV1Manifests(targetDir, `${priorTag}/`);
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
          path: `/artifacts/edge-v1/${priorTag}/worker-manifest.json`,
          bytes: workerManifestBytes.length,
          sha256: archivedWorkerSha,
        },
        {
          path: `/artifacts/edge-v1/${priorTag}/schema-manifest.json`,
          bytes: schemaManifestBytes.length,
          sha256: archivedSchemaSha,
        },
      );
    }
    const artifactDir = join(artifactParent, pinned.tag);
    if (stageHook) {
      await stageHook({
        repo,
        outputDir: artifactDir,
        baseUrl: pinned.baseUrl,
        pinned,
      });
    } else {
      await invoke(
        command,
        "bun",
        [EDGE_V1_PREPARE_SCRIPT, artifactDir, pinned.baseUrl, "--build"],
        { cwd: repo },
      );
    }

    const workerManifestBytes = readFileSync(
      join(artifactDir, "worker-manifest.json"),
    );
    const schemaManifestBytes = readFileSync(
      join(artifactDir, "schema-manifest.json"),
    );
    const workerEntryBytes = readFileSync(
      join(artifactDir, "yurucommu-worker.js"),
    );
    const workerManifestSha = bytesDigest(workerManifestBytes);
    const schemaManifestSha = bytesDigest(schemaManifestBytes);
    const workerEntrySha = bytesDigest(workerEntryBytes);
    if (workerManifestSha !== pinned.workerManifestSha256) {
      throw new Error(
        `built worker-manifest.json sha256 ${workerManifestSha} does not match pinned ${pinned.workerManifestSha256} in ${EDGE_V1_VARIABLES_PATH}`,
      );
    }
    if (schemaManifestSha !== pinned.schemaManifestSha256) {
      throw new Error(
        `built schema-manifest.json sha256 ${schemaManifestSha} does not match pinned ${pinned.schemaManifestSha256} in ${EDGE_V1_VARIABLES_PATH}`,
      );
    }
    const { schemaManifest } = verifyStagedEdgeV1Manifests(artifactDir, "");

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
 * Verifies staged Edge 1.0.0 artifacts under the exact anonymous zero-redirect
 * identity-encoding transport that production Takoserver v2.0.0 enforces.
 */
async function readbackEdgeV1Artifact(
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
        `${origin}${file.path} did not serve the staged Edge v1 artifact bytes`,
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
  edgeV1Artifacts,
}) {
  return {
    environment,
    ...(source.commit ? { commit: source.commit } : {}),
    branch: source.branch,
    site: SITE,
    siteSha256: siteDigest,
    ...(url ? { deploymentUrl: url } : {}),
    ...(edgeV1Artifacts ? { edgeV1Artifacts } : {}),
  };
}

export async function deployYurucommuSite({
  repo = REPO,
  environment,
  includeEdgeV1Artifacts = false,
  preservedEdgeV1ArtifactsDir,
  historicalManifestPins = EDGE_V1_HISTORICAL_MANIFEST_PINS,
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
    if (includeEdgeV1Artifacts) {
      const staged = await stageSiteWithEdgeV1Artifacts({
        repo,
        siteRoot,
        command,
        stageHook: provider.stageEdgeV1Artifacts,
        preservedEdgeV1ArtifactsDir,
        historicalManifestPins,
      });
      stagingRoot = staged.stagingRoot;
      stagedArtifacts = staged.artifacts;
      uploadRoot = stagingRoot;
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

    let edgeV1Evidence = null;
    if (stagedArtifacts) {
      const immutableArtifacts = [];
      const publicArtifacts = [];
      for (const file of stagedArtifacts.files) {
        immutableArtifacts.push(
          await readbackEdgeV1Artifact(
            fetchImpl,
            url,
            file,
            provider.readbackArtifact,
          ),
        );
        if (environment === "production") {
          publicArtifacts.push(
            await readbackEdgeV1Artifact(
              fetchImpl,
              PUBLIC_ORIGIN,
              file,
              provider.readbackArtifact,
            ),
          );
        }
      }
      edgeV1Evidence = {
        version: stagedArtifacts.version,
        prefix: stagedArtifacts.prefix,
        ...(stagedArtifacts.preservedTags.length > 0
          ? { preservedTags: stagedArtifacts.preservedTags }
          : {}),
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
        edgeV1Artifacts: edgeV1Evidence,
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
          edgeV1Artifacts: stagedArtifacts
            ? {
                version: stagedArtifacts.version,
                prefix: stagedArtifacts.prefix,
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
