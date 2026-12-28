import { describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  deployYurucommuSite,
  mirrorEdgeV2ArtifactsToR2,
  parsePagesDeploymentUrl,
  readEdgeV2ArtifactSource,
  readLockedEdgeV2Artifacts,
  YurucommuSiteReleaseFailure,
} from "./release-yurucommu-site.mjs";

const commit = "c".repeat(40);
const immutableUrl = "https://0123456789abcdef.yurucommu-website.pages.dev";

async function fixture() {
  const repo = await mkdtemp(join(tmpdir(), "yurucommu-site-publisher-"));
  await mkdir(join(repo, "site"), { recursive: true });
  const index = Buffer.from("<!doctype html><title>fixture</title>\n");
  await writeFile(join(repo, "site", "index.html"), index);
  return { repo, index };
}

function failureOf(error: unknown) {
  expect(error).toBeInstanceOf(YurucommuSiteReleaseFailure);
  return error as InstanceType<typeof YurucommuSiteReleaseFailure>;
}

async function cleanFixture<T>(
  callback: (value: Awaited<ReturnType<typeof fixture>>) => Promise<T>,
) {
  const value = await fixture();
  try {
    return await callback(value);
  } finally {
    await rm(value.repo, { recursive: true, force: true });
  }
}

describe("small yurucommu Pages publisher", () => {
  test("pins current Edge v2 descriptors and payloads to exact commits and verifies Git object bytes", async () => {
    const repo = new URL("../", import.meta.url).pathname;
    const variablesTf = await readFile(
      new URL("../deploy/takoform-edge-v2/variables.tf", import.meta.url),
      "utf8",
    );
    const descriptorUrl = variablesTf.match(
      /variable "worker_manifest_url" \{[\s\S]*?default\s+=\s+"([^"]+)"/u,
    )?.[1];
    const descriptorCommit =
      /^https:\/\/raw\.githubusercontent\.com\/takos-inc\/yurucommu\/([a-f0-9]{40})\/deploy\/takoform-edge-v2\/artifacts\/worker-manifest\.json$/u.exec(
        descriptorUrl ?? "",
      )?.[1];
    expect(descriptorCommit).toMatch(/^[a-f0-9]{40}$/u);
    const source = readEdgeV2ArtifactSource(repo, descriptorCommit!);
    expect(source.sourceCommit).toMatch(/^[a-f0-9]{40}$/u);
    expect(source.descriptorCommit).toBe(descriptorCommit ?? null);
    expect(source.baseUrl).toBe(
      `https://raw.githubusercontent.com/takos-inc/yurucommu/${source.sourceCommit}/deploy/takoform-edge-v2/artifacts/`,
    );
  });

  test("accepts a dirty non-main integration worktree and uploads once", () =>
    cleanFixture(async ({ repo, index }) => {
      let checks = 0;
      let uploads = 0;
      const readbacks: string[] = [];
      const result = await deployYurucommuSite({
        repo,
        environment: "integration",
        git: async (args) => {
          if (args[0] === "branch") return "feature/site";
          if (args[0] === "rev-parse") return commit;
          throw new Error(`unexpected git ${args.join(" ")}`);
        },
        run: async (command, args) => {
          if (command === "bun" && args.join(" ") === "run check:site") {
            checks += 1;
            return "site ok";
          }
          throw new Error(`unexpected process ${command} ${args.join(" ")}`);
        },
        provider: {
          upload: async (input) => {
            uploads += 1;
            expect(input.environment).toBe("integration");
            expect(input.branch).toBe("feature/site");
            expect(input.siteRoot).toBe(join(repo, "site"));
            return { url: immutableUrl };
          },
          readback: async ({ origin, expected }) => {
            readbacks.push(origin);
            expect(expected.bytes).toBe(index.length);
            return {
              origin,
              path: "/",
              status: 200,
              bytes: index.length,
              sha256: resultDigest(index),
            };
          },
        },
      });
      expect(checks).toBe(1);
      expect(uploads).toBe(1);
      expect(readbacks).toEqual([immutableUrl]);
      expect(result.environment).toBe("integration");
      expect(result.deploymentUrl).toBe(immutableUrl);
      expect(result.status).toBe("PUBLISHED");
    }));

  test("refuses a dirty production worktree before check or upload", () =>
    cleanFixture(async ({ repo }) => {
      let checks = 0;
      let uploads = 0;
      const failure = await deployYurucommuSite({
        repo,
        environment: "production",
        git: async (args) => {
          if (args[0] === "status") return " M site/index.html";
          throw new Error(`unexpected git ${args.join(" ")}`);
        },
        run: async () => {
          checks += 1;
          return "";
        },
        provider: {
          upload: async () => {
            uploads += 1;
            return { url: immutableUrl };
          },
        },
      }).catch((error) => error);
      expect(failureOf(failure).phase).toBe("PRE_UPLOAD_FAILURE");
      expect(checks).toBe(0);
      expect(uploads).toBe(0);
    }));

  test("classifies a scoped check failure as pre-upload", () =>
    cleanFixture(async ({ repo }) => {
      let uploads = 0;
      const failure = await deployYurucommuSite({
        repo,
        environment: "integration",
        git: async (args) => (args[0] === "branch" ? "feature/site" : commit),
        provider: {
          check: async () => {
            throw new Error("site validation failed");
          },
          upload: async () => {
            uploads += 1;
            return { url: immutableUrl };
          },
        },
      }).catch((error) => error);
      expect(failureOf(failure).phase).toBe("PRE_UPLOAD_FAILURE");
      expect(failure.message).toContain("site validation failed");
      expect(uploads).toBe(0);
    }));

  test("classifies a Wrangler startup failure before child start as pre-upload", () =>
    cleanFixture(async ({ repo }) => {
      let wranglerAttempts = 0;
      const failure = await deployYurucommuSite({
        repo,
        environment: "integration",
        git: async (args) => (args[0] === "branch" ? "feature/site" : commit),
        run: async (command) => {
          if (command === "bun") return "site ok";
          if (command === "wrangler") {
            wranglerAttempts += 1;
            throw Object.assign(new Error("spawn wrangler ENOENT"), {
              code: "ENOENT",
            });
          }
          throw new Error(`unexpected process ${command}`);
        },
      }).catch((error) => error);
      expect(failureOf(failure).phase).toBe("PRE_UPLOAD_FAILURE");
      expect(failure.message).toContain("spawn wrangler ENOENT");
      expect(wranglerAttempts).toBe(1);
    }));

  test("classifies a Wrangler failure after child start as indeterminate", () =>
    cleanFixture(async ({ repo }) => {
      let wranglerAttempts = 0;
      const failure = await deployYurucommuSite({
        repo,
        environment: "integration",
        git: async (args) => (args[0] === "branch" ? "feature/site" : commit),
        run: async (command, _args, options) => {
          if (command === "bun") return "site ok";
          if (command === "wrangler") {
            wranglerAttempts += 1;
            (options as { onSpawn?: () => void } | undefined)?.onSpawn?.();
            throw new Error("provider request failed");
          }
          throw new Error(`unexpected process ${command}`);
        },
      }).catch((error) => error);
      expect(failureOf(failure).phase).toBe("POST_UPLOAD_INDETERMINATE");
      expect(failure.message).toContain("provider request failed");
      expect(wranglerAttempts).toBe(1);
    }));

  test("classifies a provider error after upload begins as indeterminate", () =>
    cleanFixture(async ({ repo }) => {
      let uploads = 0;
      const failure = await deployYurucommuSite({
        repo,
        environment: "integration",
        git: async (args) => (args[0] === "branch" ? "feature/site" : commit),
        provider: {
          check: async () => {},
          upload: async () => {
            uploads += 1;
            throw new Error("lost provider acknowledgement");
          },
        },
      }).catch((error) => error);
      expect(failureOf(failure).phase).toBe("POST_UPLOAD_INDETERMINATE");
      expect(failure.message).toContain("lost provider acknowledgement");
      expect(uploads).toBe(1);
    }));

  test("reads immutable and production origins without cache bypass", () =>
    cleanFixture(async ({ repo, index }) => {
      const requests: Array<{ input: string; init?: RequestInit }> = [];
      const fetchImpl = async (input: string | URL, init?: RequestInit) => {
        requests.push({ input: String(input), init });
        return new Response(index, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      };
      const result = await deployYurucommuSite({
        repo,
        environment: "production",
        git: async (args) => {
          if (args[0] === "status") return "";
          if (args[0] === "branch") return "main";
          if (args[0] === "fetch") return "";
          return commit;
        },
        provider: {
          check: async () => {},
          upload: async ({ environment, branch, commit: source }) => {
            expect(environment).toBe("production");
            expect(branch).toBe("main");
            expect(source).toBe(commit);
            return { url: immutableUrl };
          },
        },
        fetchImpl,
      });
      expect(result.publicReadback?.origin).toBe("https://yurucommu.com");
      expect(requests.map(({ input }) => input)).toEqual([
        `${immutableUrl}/`,
        "https://yurucommu.com/",
      ]);
      expect(requests.every(({ init }) => init === undefined)).toBe(true);
    }));

  test("accepts only an immutable Pages URL", () => {
    expect(parsePagesDeploymentUrl({ url: immutableUrl })).toBe(immutableUrl);
    expect(parsePagesDeploymentUrl(`uploaded ${immutableUrl}/`)).toBe(
      immutableUrl,
    );
    expect(() =>
      parsePagesDeploymentUrl({
        url: "https://main.yurucommu-website.pages.dev",
      }),
    ).toThrow();
    expect(() =>
      parsePagesDeploymentUrl(
        `uploaded ${immutableUrl}.attacker.example.invalid`,
      ),
    ).toThrow();
  });

  test("stages Edge 2.0.0 artifacts into a clean temp dir and verifies zero-redirect identity readback", () =>
    cleanFixture(async ({ repo, index }) => {
      const workerBytes = Buffer.from("export default { fetch() {} };\n");
      const migrationBytes = Buffer.from("CREATE TABLE items (id TEXT);\n");
      const workerManifest = Buffer.from(
        JSON.stringify({
          entrypoint: "yurucommu-worker.js",
          files: [
            {
              path: "yurucommu-worker.js",
              url: "https://yurucommu.com/artifacts/edge-v2/v2.5.4/yurucommu-worker.js",
              sha256: resultDigest(workerBytes),
              moduleType: "esm",
            },
          ],
        }) + "\n",
      );
      const schemaManifest = Buffer.from(
        JSON.stringify({
          files: [
            {
              path: "migrations/0000_init.sql",
              url: "https://yurucommu.com/artifacts/edge-v2/v2.5.4/migrations/0000_init.sql",
              sha256: resultDigest(migrationBytes),
            },
          ],
        }) + "\n",
      );
      const workerManifestSha = resultDigest(workerManifest);
      const schemaManifestSha = resultDigest(schemaManifest);

      await writeFile(
        join(repo, "package.json"),
        JSON.stringify({ version: "2.5.4" }),
      );
      await mkdir(join(repo, "deploy", "takoform-edge-v2"), {
        recursive: true,
      });
      await writeFile(
        join(repo, "deploy", "takoform-edge-v2", "variables.tf"),
        `variable "worker_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v2/v2.5.4/worker-manifest.json"\n}\nvariable "worker_manifest_sha256" {\n  default = "${workerManifestSha}"\n}\nvariable "schema_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v2/v2.5.4/schema-manifest.json"\n}\nvariable "schema_manifest_sha256" {\n  default = "${schemaManifestSha}"\n}\n`,
      );

      let uploadedDir = "";
      const artifactRequests: Array<{ url: string; init?: RequestInit }> = [];
      const served = new Map<string, Buffer>([
        ["/", index],
        ["/artifacts/edge-v2/v2.5.4/worker-manifest.json", workerManifest],
        ["/artifacts/edge-v2/v2.5.4/schema-manifest.json", schemaManifest],
        ["/artifacts/edge-v2/v2.5.4/yurucommu-worker.js", workerBytes],
        ["/artifacts/edge-v2/v2.5.4/migrations/0000_init.sql", migrationBytes],
      ]);

      const result = await deployYurucommuSite({
        repo,
        environment: "production",
        includeEdgeV2Artifacts: true,
        historicalManifestPins: {
          "2.5.4": {
            workerManifestSha256: workerManifestSha,
            schemaManifestSha256: schemaManifestSha,
          },
        },
        git: async (args) => {
          if (args[0] === "status") return "";
          if (args[0] === "branch") return "main";
          if (args[0] === "fetch") return "";
          return commit;
        },
        provider: {
          check: async () => {},
          stageEdgeV2Artifacts: async ({ outputDir }) => {
            await mkdir(join(outputDir, "migrations"), { recursive: true });
            await writeFile(
              join(outputDir, "worker-manifest.json"),
              workerManifest,
            );
            await writeFile(
              join(outputDir, "schema-manifest.json"),
              schemaManifest,
            );
            await writeFile(
              join(outputDir, "yurucommu-worker.js"),
              workerBytes,
            );
            await writeFile(
              join(outputDir, "migrations", "0000_init.sql"),
              migrationBytes,
            );
          },
          upload: async ({ siteRoot }) => {
            uploadedDir = siteRoot;
            // Must upload the clean temp staging directory, never mutate site/.
            expect(siteRoot).not.toBe(join(repo, "site"));
            expect(
              await Bun.file(join(repo, "site", "artifacts")).exists(),
            ).toBe(false);
            expect(
              await Bun.file(
                join(
                  siteRoot,
                  "artifacts",
                  "edge-v2",
                  "v2.5.4",
                  "worker-manifest.json",
                ),
              ).exists(),
            ).toBe(true);
            return { url: immutableUrl };
          },
        },
        fetchImpl: async (input, init) => {
          const url = new URL(String(input));
          if (url.pathname.startsWith("/artifacts/")) {
            artifactRequests.push({ url: String(input), init });
          }
          const body = served.get(url.pathname);
          return new Response(body ? new Uint8Array(body) : "not found", {
            status: body ? 200 : 404,
            headers: { "content-type": "application/octet-stream" },
          });
        },
      });

      expect(result.status).toBe("PUBLISHED");
      expect(result.edgeV2Artifacts?.version).toBe("2.5.4");
      expect(result.edgeV2Artifacts?.immutableReadbacks).toHaveLength(4);
      expect(result.edgeV2Artifacts?.publicReadbacks).toHaveLength(4);
      expect(artifactRequests).toHaveLength(8);
      for (const req of artifactRequests) {
        expect(req.init?.redirect).toBe("manual");
        expect(req.init?.credentials).toBe("omit");
        expect(
          (req.init?.headers as Record<string, string>)?.["accept-encoding"],
        ).toBe("identity");
      }
      // Temp staging directory is removed after deploy.
      expect(await Bun.file(join(uploadedDir, "index.html")).exists()).toBe(
        false,
      );
    }));

  test("blocks Edge 2.0.0 staging before upload when digest drifts from variables.tf", () =>
    cleanFixture(async ({ repo }) => {
      await writeFile(
        join(repo, "package.json"),
        JSON.stringify({ version: "2.5.4" }),
      );
      await mkdir(join(repo, "deploy", "takoform-edge-v2"), {
        recursive: true,
      });
      await writeFile(
        join(repo, "deploy", "takoform-edge-v2", "variables.tf"),
        `variable "worker_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v2/v2.5.4/worker-manifest.json"\n}\nvariable "worker_manifest_sha256" {\n  default = "${"a".repeat(64)}"\n}\nvariable "schema_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v2/v2.5.4/schema-manifest.json"\n}\nvariable "schema_manifest_sha256" {\n  default = "${"b".repeat(64)}"\n}\n`,
      );

      let uploads = 0;
      const failure = await deployYurucommuSite({
        repo,
        environment: "integration",
        includeEdgeV2Artifacts: true,
        historicalManifestPins: {},
        git: async (args) => (args[0] === "branch" ? "feature/edge" : commit),
        provider: {
          check: async () => {},
          stageEdgeV2Artifacts: async ({ outputDir }) => {
            await mkdir(outputDir, { recursive: true });
            await writeFile(join(outputDir, "worker-manifest.json"), "{}\n");
            await writeFile(join(outputDir, "schema-manifest.json"), "{}\n");
            await writeFile(
              join(outputDir, "yurucommu-worker.js"),
              "export default {};\n",
            );
          },
          upload: async () => {
            uploads += 1;
            return { url: immutableUrl };
          },
        },
      }).catch((error) => error);
      expect(failureOf(failure).phase).toBe("PRE_UPLOAD_FAILURE");
      expect(failure.message).toContain("does not match pinned");
      expect(uploads).toBe(0);
    }));

  test("refuses a newer Edge 2.0.0 release before upload if historical v2.5.4 artifacts would be wiped", () =>
    cleanFixture(async ({ repo }) => {
      const workerManifest = Buffer.from(
        JSON.stringify({ entrypoint: "yurucommu-worker.js", files: [] }) + "\n",
      );
      const schemaManifest = Buffer.from(JSON.stringify({ files: [] }) + "\n");
      await writeFile(
        join(repo, "package.json"),
        JSON.stringify({ version: "2.5.5" }),
      );
      await mkdir(join(repo, "deploy", "takoform-edge-v2"), {
        recursive: true,
      });
      await writeFile(
        join(repo, "deploy", "takoform-edge-v2", "variables.tf"),
        `variable "worker_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v2/v2.5.5/worker-manifest.json"\n}\nvariable "worker_manifest_sha256" {\n  default = "${resultDigest(workerManifest)}"\n}\nvariable "schema_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v2/v2.5.5/schema-manifest.json"\n}\nvariable "schema_manifest_sha256" {\n  default = "${resultDigest(schemaManifest)}"\n}\n`,
      );

      let uploads = 0;
      const failure = await deployYurucommuSite({
        repo,
        environment: "integration",
        includeEdgeV2Artifacts: true,
        preservedEdgeV2ArtifactsDir: "",
        git: async (args) => (args[0] === "branch" ? "feature/edge" : commit),
        provider: {
          check: async () => {},
          upload: async () => {
            uploads += 1;
            return { url: immutableUrl };
          },
        },
      }).catch((error) => error);
      expect(failureOf(failure).phase).toBe("PRE_UPLOAD_FAILURE");
      expect(failure.message).toContain("refusing to wipe historical Edge v2");
      expect(failure.message).toContain("v2.5.4");
      expect(uploads).toBe(0);
    }));

  test("preserves archived historical Edge 2.0.0 artifact versions alongside a newer release and verifies pinned digests + readbacks", () =>
    cleanFixture(async ({ repo, index }) => {
      const oldWorker = Buffer.from(
        "export default { fetch() { return new Response('2.5.4'); } };\n",
      );
      const oldWorkerManifest = Buffer.from(
        JSON.stringify({
          entrypoint: "yurucommu-worker.js",
          files: [
            {
              path: "yurucommu-worker.js",
              url: "https://yurucommu.com/artifacts/edge-v2/v2.5.4/yurucommu-worker.js",
              sha256: resultDigest(oldWorker),
              moduleType: "esm",
            },
          ],
        }) + "\n",
      );
      const oldSchemaManifest = Buffer.from(
        JSON.stringify({ files: [] }) + "\n",
      );

      const archiveRoot = join(repo, ".edge-v2-archive");
      await mkdir(join(archiveRoot, "v2.5.4"), { recursive: true });
      await writeFile(
        join(archiveRoot, "v2.5.4", "yurucommu-worker.js"),
        oldWorker,
      );
      await writeFile(
        join(archiveRoot, "v2.5.4", "worker-manifest.json"),
        oldWorkerManifest,
      );
      await writeFile(
        join(archiveRoot, "v2.5.4", "schema-manifest.json"),
        oldSchemaManifest,
      );

      const newWorker = Buffer.from(
        "export default { fetch() { return new Response('2.5.5'); } };\n",
      );
      const newWorkerManifest = Buffer.from(
        JSON.stringify({
          entrypoint: "yurucommu-worker.js",
          files: [
            {
              path: "yurucommu-worker.js",
              url: "https://yurucommu.com/artifacts/edge-v2/v2.5.5/yurucommu-worker.js",
              sha256: resultDigest(newWorker),
              moduleType: "esm",
            },
          ],
        }) + "\n",
      );
      const newSchemaManifest = Buffer.from(
        JSON.stringify({ files: [] }) + "\n",
      );
      await writeFile(
        join(repo, "package.json"),
        JSON.stringify({ version: "2.5.5" }),
      );
      await mkdir(join(repo, "deploy", "takoform-edge-v2"), {
        recursive: true,
      });
      await writeFile(
        join(repo, "deploy", "takoform-edge-v2", "variables.tf"),
        `variable "worker_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v2/v2.5.5/worker-manifest.json"\n}\nvariable "worker_manifest_sha256" {\n  default = "${resultDigest(newWorkerManifest)}"\n}\nvariable "schema_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v2/v2.5.5/schema-manifest.json"\n}\nvariable "schema_manifest_sha256" {\n  default = "${resultDigest(newSchemaManifest)}"\n}\n`,
      );

      // Default historicalManifestPins carries real v2.5.4 SHA-256 digests, so
      // a synthetic archive with mismatched digests must fail BEFORE upload.
      let blockedUploads = 0;
      const tamperFailure = await deployYurucommuSite({
        repo,
        environment: "integration",
        includeEdgeV2Artifacts: true,
        preservedEdgeV2ArtifactsDir: archiveRoot,
        git: async (args) => (args[0] === "branch" ? "feature/edge" : commit),
        provider: {
          check: async () => {},
          upload: async () => {
            blockedUploads += 1;
            return { url: immutableUrl };
          },
        },
      }).catch((error) => error);
      expect(failureOf(tamperFailure).phase).toBe("PRE_UPLOAD_FAILURE");
      expect(tamperFailure.message).toContain(
        "does not match pinned historical digest",
      );
      expect(blockedUploads).toBe(0);

      const served = new Map<string, Buffer>([
        ["/", index],
        ["/artifacts/edge-v2/v2.5.5/worker-manifest.json", newWorkerManifest],
        ["/artifacts/edge-v2/v2.5.5/schema-manifest.json", newSchemaManifest],
        ["/artifacts/edge-v2/v2.5.5/yurucommu-worker.js", newWorker],
        ["/artifacts/edge-v2/v2.5.4/worker-manifest.json", oldWorkerManifest],
        ["/artifacts/edge-v2/v2.5.4/schema-manifest.json", oldSchemaManifest],
        ["/artifacts/edge-v2/v2.5.4/yurucommu-worker.js", oldWorker],
      ]);

      const result = await deployYurucommuSite({
        repo,
        environment: "integration",
        includeEdgeV2Artifacts: true,
        preservedEdgeV2ArtifactsDir: archiveRoot,
        historicalManifestPins: {
          "2.5.4": {
            workerManifestSha256: resultDigest(oldWorkerManifest),
            schemaManifestSha256: resultDigest(oldSchemaManifest),
          },
        },
        git: async (args) => (args[0] === "branch" ? "feature/edge" : commit),
        provider: {
          check: async () => {},
          stageEdgeV2Artifacts: async ({ outputDir }) => {
            await mkdir(outputDir, { recursive: true });
            await writeFile(
              join(outputDir, "worker-manifest.json"),
              newWorkerManifest,
            );
            await writeFile(
              join(outputDir, "schema-manifest.json"),
              newSchemaManifest,
            );
            await writeFile(join(outputDir, "yurucommu-worker.js"), newWorker);
          },
          upload: async ({ siteRoot }) => {
            expect(
              await Bun.file(
                join(
                  siteRoot,
                  "artifacts",
                  "edge-v2",
                  "v2.5.4",
                  "worker-manifest.json",
                ),
              ).exists(),
            ).toBe(true);
            expect(
              await Bun.file(
                join(
                  siteRoot,
                  "artifacts",
                  "edge-v2",
                  "v2.5.5",
                  "worker-manifest.json",
                ),
              ).exists(),
            ).toBe(true);
            return { url: immutableUrl };
          },
        },
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          const body = served.get(url.pathname);
          return new Response(body ? new Uint8Array(body) : "not found", {
            status: body ? 200 : 404,
          });
        },
      });
      expect(result.status).toBe("PUBLISHED");
      expect(result.edgeV2Artifacts?.version).toBe("2.5.5");
      expect(result.edgeV2Artifacts?.preservedTags).toEqual(["v2.5.4"]);
      expect(
        result.edgeV2Artifacts?.immutableReadbacks?.map((r) => r.path),
      ).toEqual([
        "/artifacts/edge-v2/v2.5.5/worker-manifest.json",
        "/artifacts/edge-v2/v2.5.5/schema-manifest.json",
        "/artifacts/edge-v2/v2.5.5/yurucommu-worker.js",
        "/artifacts/edge-v2/v2.5.4/worker-manifest.json",
        "/artifacts/edge-v2/v2.5.4/schema-manifest.json",
        "/artifacts/edge-v2/v2.5.4/yurucommu-worker.js",
      ]);
    }));

  test("enforces release.lock.json append-only immutability (refuses overwrites, dropped v2.5.4/v2.5.5 on v2.5.6, or baseline deletion)", () =>
    cleanFixture(async ({ repo }) => {
      const sha254w =
        "ae3fc5b736a8349b1713c4d787c1efdb0ff1c051128cc535b0db07f85803316f";
      const sha254s =
        "0b5f38b8674b44b042c68258c4a95a922a555e4bd5ee7b5e952b1b0f4bbe8a9c";
      const sha255w = "3".repeat(64);
      const sha255s = "4".repeat(64);

      await mkdir(join(repo, "deploy", "takoform-edge-v2"), {
        recursive: true,
      });

      // 1. Deleting locked v2.5.4 from release.lock.json must fail closed.
      await writeFile(
        join(repo, "release.lock.json"),
        JSON.stringify({ releases: {}, edgeV2Artifacts: {} }),
      );
      expect(() => readLockedEdgeV2Artifacts(repo)).toThrow(
        "dropped locked historical version v2.5.4",
      );

      // 2. Lock BOTH v2.5.4 and v2.5.5 in release.lock.json.
      await writeFile(
        join(repo, "release.lock.json"),
        JSON.stringify({
          releases: {},
          edgeV2Artifacts: {
            "v2.5.4": {
              baseUrl: "https://yurucommu.com/artifacts/edge-v2/v2.5.4/",
              workerManifest: {
                url: "https://yurucommu.com/artifacts/edge-v2/v2.5.4/worker-manifest.json",
                sha256: sha254w,
              },
              schemaManifest: {
                url: "https://yurucommu.com/artifacts/edge-v2/v2.5.4/schema-manifest.json",
                sha256: sha254s,
              },
            },
            "v2.5.5": {
              baseUrl: "https://yurucommu.com/artifacts/edge-v2/v2.5.5/",
              workerManifest: {
                url: "https://yurucommu.com/artifacts/edge-v2/v2.5.5/worker-manifest.json",
                sha256: sha255w,
              },
              schemaManifest: {
                url: "https://yurucommu.com/artifacts/edge-v2/v2.5.5/schema-manifest.json",
                sha256: sha255s,
              },
            },
          },
        }),
      );

      // 3. Mutating locked v2.5.4 digests in variables.tf is refused BEFORE staging or upload.
      await writeFile(
        join(repo, "deploy", "takoform-edge-v2", "variables.tf"),
        `variable "worker_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v2/v2.5.4/worker-manifest.json"\n}\nvariable "worker_manifest_sha256" {\n  default = "${"f".repeat(64)}"\n}\nvariable "schema_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v2/v2.5.4/schema-manifest.json"\n}\nvariable "schema_manifest_sha256" {\n  default = "${sha254s}"\n}\n`,
      );
      let uploads = 0;
      const overwriteErr = await deployYurucommuSite({
        repo,
        environment: "integration",
        includeEdgeV2Artifacts: true,
        git: async (args) => (args[0] === "branch" ? "feature/edge" : commit),
        provider: {
          check: async () => {},
          upload: async () => {
            uploads += 1;
            return { url: immutableUrl };
          },
        },
      }).catch((error) => error);
      expect(failureOf(overwriteErr).phase).toBe("PRE_UPLOAD_FAILURE");
      expect(overwriteErr.message).toContain(
        "refusing to overwrite locked immutable Edge v2 artifact v2.5.4",
      );
      expect(uploads).toBe(0);

      // 4. Deploying v2.5.6 without preserving BOTH v2.5.4 and v2.5.5 is refused before upload.
      await writeFile(
        join(repo, "deploy", "takoform-edge-v2", "variables.tf"),
        `variable "worker_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v2/v2.5.6/worker-manifest.json"\n}\nvariable "worker_manifest_sha256" {\n  default = "${"5".repeat(64)}"\n}\nvariable "schema_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v2/v2.5.6/schema-manifest.json"\n}\nvariable "schema_manifest_sha256" {\n  default = "${"6".repeat(64)}"\n}\n`,
      );
      const dropErr = await deployYurucommuSite({
        repo,
        environment: "integration",
        includeEdgeV2Artifacts: true,
        preservedEdgeV2ArtifactsDir: "",
        hydrateHistoricalFromOrigin: false,
        git: async (args) => (args[0] === "branch" ? "feature/edge" : commit),
        provider: {
          check: async () => {},
          upload: async () => {
            uploads += 1;
            return { url: immutableUrl };
          },
        },
      }).catch((error) => error);
      expect(failureOf(dropErr).phase).toBe("PRE_UPLOAD_FAILURE");
      expect(dropErr.message).toContain("v2.5.4");
      expect(dropErr.message).toContain("v2.5.5");
      expect(uploads).toBe(0);
    }));

  test("hydrates locked historical versions from origin with digest pinning and refuses tampered origin bytes", () =>
    cleanFixture(async ({ repo, index }) => {
      const oldWorker = Buffer.from(
        "export default { fetch() { return new Response('2.5.4'); } };\n",
      );
      const oldMigration = Buffer.from("CREATE TABLE legacy (id TEXT);\n");
      const oldWorkerManifest = Buffer.from(
        JSON.stringify({
          entrypoint: "yurucommu-worker.js",
          files: [
            {
              path: "yurucommu-worker.js",
              url: "https://yurucommu.com/artifacts/edge-v2/v2.5.4/yurucommu-worker.js",
              sha256: resultDigest(oldWorker),
              moduleType: "esm",
            },
          ],
        }) + "\n",
      );
      const oldSchemaManifest = Buffer.from(
        JSON.stringify({
          files: [
            {
              path: "migrations/0001_init.sql",
              url: "https://yurucommu.com/artifacts/edge-v2/v2.5.4/migrations/0001_init.sql",
              sha256: resultDigest(oldMigration),
            },
          ],
        }) + "\n",
      );

      const newWorker = Buffer.from(
        "export default { fetch() { return new Response('2.5.5'); } };\n",
      );
      const newWorkerManifest = Buffer.from(
        JSON.stringify({
          entrypoint: "yurucommu-worker.js",
          files: [
            {
              path: "yurucommu-worker.js",
              url: "https://yurucommu.com/artifacts/edge-v2/v2.5.5/yurucommu-worker.js",
              sha256: resultDigest(newWorker),
              moduleType: "esm",
            },
          ],
        }) + "\n",
      );
      const newSchemaManifest = Buffer.from(
        JSON.stringify({ files: [] }) + "\n",
      );

      await mkdir(join(repo, "deploy", "takoform-edge-v2"), {
        recursive: true,
      });
      await writeFile(
        join(repo, "deploy", "takoform-edge-v2", "variables.tf"),
        `variable "worker_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v2/v2.5.5/worker-manifest.json"\n}\nvariable "worker_manifest_sha256" {\n  default = "${resultDigest(newWorkerManifest)}"\n}\nvariable "schema_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v2/v2.5.5/schema-manifest.json"\n}\nvariable "schema_manifest_sha256" {\n  default = "${resultDigest(newSchemaManifest)}"\n}\n`,
      );

      const pins = {
        "2.5.4": {
          workerManifestSha256: resultDigest(oldWorkerManifest),
          schemaManifestSha256: resultDigest(oldSchemaManifest),
        },
      };

      // Tampered origin bytes must fail BEFORE upload.
      let uploads = 0;
      const tamperErr = await deployYurucommuSite({
        repo,
        environment: "integration",
        includeEdgeV2Artifacts: true,
        hydrateHistoricalFromOrigin: true,
        historicalManifestPins: pins,
        git: async (args) => (args[0] === "branch" ? "feature/edge" : commit),
        provider: {
          check: async () => {},
          upload: async () => {
            uploads += 1;
            return { url: immutableUrl };
          },
        },
        fetchImpl: async () => new Response("tampered\n", { status: 200 }),
      }).catch((error) => error);
      expect(failureOf(tamperErr).phase).toBe("PRE_UPLOAD_FAILURE");
      expect(tamperErr.message).toContain("does not match locked digest");
      expect(uploads).toBe(0);

      // Authentic origin bytes hydrate v2.5.4 cleanly alongside v2.5.5 and pass readback.
      const served = new Map<string, Buffer>([
        ["/", index],
        ["/artifacts/edge-v2/v2.5.4/worker-manifest.json", oldWorkerManifest],
        ["/artifacts/edge-v2/v2.5.4/schema-manifest.json", oldSchemaManifest],
        ["/artifacts/edge-v2/v2.5.4/yurucommu-worker.js", oldWorker],
        ["/artifacts/edge-v2/v2.5.4/migrations/0001_init.sql", oldMigration],
        ["/artifacts/edge-v2/v2.5.5/worker-manifest.json", newWorkerManifest],
        ["/artifacts/edge-v2/v2.5.5/schema-manifest.json", newSchemaManifest],
        ["/artifacts/edge-v2/v2.5.5/yurucommu-worker.js", newWorker],
      ]);
      const result = await deployYurucommuSite({
        repo,
        environment: "integration",
        includeEdgeV2Artifacts: true,
        hydrateHistoricalFromOrigin: true,
        historicalManifestPins: pins,
        git: async (args) => (args[0] === "branch" ? "feature/edge" : commit),
        provider: {
          check: async () => {},
          stageEdgeV2Artifacts: async ({ outputDir }) => {
            await mkdir(outputDir, { recursive: true });
            await writeFile(
              join(outputDir, "worker-manifest.json"),
              newWorkerManifest,
            );
            await writeFile(
              join(outputDir, "schema-manifest.json"),
              newSchemaManifest,
            );
            await writeFile(join(outputDir, "yurucommu-worker.js"), newWorker);
          },
          upload: async ({ siteRoot }) => {
            expect(
              await Bun.file(
                join(
                  siteRoot,
                  "artifacts",
                  "edge-v2",
                  "v2.5.4",
                  "migrations",
                  "0001_init.sql",
                ),
              ).exists(),
            ).toBe(true);
            return { url: immutableUrl };
          },
        },
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          const body = served.get(url.pathname);
          return new Response(body ? new Uint8Array(body) : "not found", {
            status: body ? 200 : 404,
          });
        },
      });
      expect(result.status).toBe("PUBLISHED");
      expect(result.edgeV2Artifacts?.preservedTags).toEqual(["v2.5.4"]);
    }));

  test("mirrors staged artifacts to an append-only R2 bucket (payloads before manifests, idempotent skip, refuses overwrite)", () =>
    cleanFixture(async ({ repo }) => {
      const stagingRoot = join(repo, ".stage-r2-test");
      const tagDir = join(stagingRoot, "artifacts", "edge-v2", "v2.5.4");
      const workerBytes = Buffer.from("export default { fetch() {} };\n");
      const sqlBytes = Buffer.from("CREATE TABLE t (id TEXT);\n");
      const workerManifest = Buffer.from(
        JSON.stringify({
          entrypoint: "yurucommu-worker.js",
          files: [
            {
              path: "yurucommu-worker.js",
              url: "https://yurucommu.com/artifacts/edge-v2/v2.5.4/yurucommu-worker.js",
              sha256: resultDigest(workerBytes),
              moduleType: "esm",
            },
          ],
        }) + "\n",
      );
      const schemaManifest = Buffer.from(
        JSON.stringify({
          files: [
            {
              path: "migrations/0001_init.sql",
              url: "https://yurucommu.com/artifacts/edge-v2/v2.5.4/migrations/0001_init.sql",
              sha256: resultDigest(sqlBytes),
            },
          ],
        }) + "\n",
      );
      await mkdir(join(tagDir, "migrations"), { recursive: true });
      await writeFile(join(tagDir, "yurucommu-worker.js"), workerBytes);
      await writeFile(join(tagDir, "migrations", "0001_init.sql"), sqlBytes);
      await writeFile(join(tagDir, "worker-manifest.json"), workerManifest);
      await writeFile(join(tagDir, "schema-manifest.json"), schemaManifest);

      // Simulate an append-only R2 bucket using the real wrangler command path.
      const r2Store = new Map<string, Buffer>();
      const putOrder: string[] = [];
      const fakeCommand = async (_cmd: string, args: string[]) => {
        if (args[0] === "r2" && args[1] === "object" && args[2] === "get") {
          const target = args[3]!;
          const outFile = args[args.indexOf("--file") + 1]!;
          const existing = r2Store.get(target);
          if (!existing) {
            return {
              status: 1,
              stdout: "",
              stderr: "The specified key does not exist.",
            };
          }
          await writeFile(outFile, existing);
          return { status: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "r2" && args[1] === "object" && args[2] === "put") {
          const target = args[3]!;
          const inFile = args[args.indexOf("--file") + 1]!;
          putOrder.push(target);
          r2Store.set(
            target,
            Buffer.from(await Bun.file(inFile).arrayBuffer()),
          );
          return { status: 0, stdout: "", stderr: "" };
        }
        throw new Error(`unexpected command: ${args.join(" ")}`);
      };

      // First run uploads payloads before manifests.
      const first = await mirrorEdgeV2ArtifactsToR2({
        repo,
        stagingRoot,
        tags: ["v2.5.4"],
        bucket: "yurucommu-artifacts",
        command: fakeCommand,
      });
      expect(first).toEqual({
        bucket: "yurucommu-artifacts",
        tags: ["v2.5.4"],
        uploaded: 4,
        skippedIdentical: 0,
      });
      expect(putOrder).toEqual([
        "yurucommu-artifacts/artifacts/edge-v2/v2.5.4/yurucommu-worker.js",
        "yurucommu-artifacts/artifacts/edge-v2/v2.5.4/migrations/0001_init.sql",
        "yurucommu-artifacts/artifacts/edge-v2/v2.5.4/worker-manifest.json",
        "yurucommu-artifacts/artifacts/edge-v2/v2.5.4/schema-manifest.json",
      ]);

      // Second run skips identical immutable objects without re-uploading.
      const second = await mirrorEdgeV2ArtifactsToR2({
        repo,
        stagingRoot,
        tags: ["v2.5.4"],
        bucket: "yurucommu-artifacts",
        command: fakeCommand,
      });
      expect(second).toEqual({
        bucket: "yurucommu-artifacts",
        tags: ["v2.5.4"],
        uploaded: 0,
        skippedIdentical: 4,
      });

      // Conflicting remote bytes under an existing immutable key MUST refuse overwrite.
      r2Store.set(
        "yurucommu-artifacts/artifacts/edge-v2/v2.5.4/yurucommu-worker.js",
        Buffer.from("different bytes\n"),
      );
      await expect(
        mirrorEdgeV2ArtifactsToR2({
          repo,
          stagingRoot,
          tags: ["v2.5.4"],
          bucket: "yurucommu-artifacts",
          command: fakeCommand,
        }),
      ).rejects.toThrow("refusing to overwrite existing immutable R2 object");

      // Two-phase guarantee: conflict on a LATER key (schema-manifest.json) must
      // refuse BEFORE ANY put is executed (zero partial writes).
      r2Store.clear();
      r2Store.set(
        "yurucommu-artifacts/artifacts/edge-v2/v2.5.4/schema-manifest.json",
        Buffer.from("conflicting schema\n"),
      );
      let putsOnConflict = 0;
      let firstWriteFired = false;
      await expect(
        mirrorEdgeV2ArtifactsToR2({
          repo,
          stagingRoot,
          tags: ["v2.5.4"],
          bucket: "yurucommu-artifacts",
          onFirstWrite: () => {
            firstWriteFired = true;
          },
          command: async (cmd, args) => {
            if (args[2] === "put") putsOnConflict += 1;
            return await fakeCommand(cmd, args);
          },
        }),
      ).rejects.toThrow("refusing to overwrite existing immutable R2 object");
      expect(putsOnConflict).toBe(0);
      expect(firstWriteFired).toBe(false);
    }));

  test("fails closed when release.lock.json omits edgeV2Artifacts, blocks unlocked production tags, marks mid-R2 failures indeterminate, and rejects unsafe manifest paths", () =>
    cleanFixture(async ({ repo }) => {
      // 1. release.lock.json without edgeV2Artifacts fails closed.
      await writeFile(
        join(repo, "release.lock.json"),
        JSON.stringify({ releases: {} }),
      );
      expect(() => readLockedEdgeV2Artifacts(repo)).toThrow(
        "missing edgeV2Artifacts append-only ledger",
      );

      // 2. Deploying an unlocked artifact tag to production fails BEFORE upload.
      const sha254w =
        "ae3fc5b736a8349b1713c4d787c1efdb0ff1c051128cc535b0db07f85803316f";
      const sha254s =
        "0b5f38b8674b44b042c68258c4a95a922a555e4bd5ee7b5e952b1b0f4bbe8a9c";
      await writeFile(
        join(repo, "release.lock.json"),
        JSON.stringify({
          releases: {},
          edgeV2Artifacts: {
            "v2.5.4": {
              baseUrl: "https://yurucommu.com/artifacts/edge-v2/v2.5.4/",
              workerManifest: {
                url: "https://yurucommu.com/artifacts/edge-v2/v2.5.4/worker-manifest.json",
                sha256: sha254w,
              },
              schemaManifest: {
                url: "https://yurucommu.com/artifacts/edge-v2/v2.5.4/schema-manifest.json",
                sha256: sha254s,
              },
            },
          },
        }),
      );
      await writeFile(
        join(repo, "package.json"),
        JSON.stringify({ version: "2.5.6" }),
      );
      await mkdir(join(repo, "deploy", "takoform-edge-v2"), {
        recursive: true,
      });
      const descriptorBase =
        "https://raw.githubusercontent.com/takos-inc/yurucommu/371722f3e8459761b80256f7c8a11a22d1b0180f/deploy/takoform-edge-v2/artifacts/";
      await writeFile(
        join(repo, "deploy", "takoform-edge-v2", "variables.tf"),
        `variable "worker_manifest_url" {\n  default = "${descriptorBase}worker-manifest.json"\n}\nvariable "worker_manifest_sha256" {\n  default = "${"7".repeat(64)}"\n}\nvariable "schema_manifest_url" {\n  default = "${descriptorBase}schema-manifest.json"\n}\nvariable "schema_manifest_sha256" {\n  default = "${"8".repeat(64)}"\n}\n`,
      );
      const unlockedProd = await deployYurucommuSite({
        repo,
        environment: "production",
        includeEdgeV2Artifacts: true,
        git: async (args) => {
          if (args[0] === "status") return "";
          if (args[0] === "branch") return "main";
          if (args[0] === "fetch") return "";
          return commit;
        },
        provider: { check: async () => {} },
      }).catch((error) => error);
      expect(failureOf(unlockedProd).phase).toBe("PRE_UPLOAD_FAILURE");
      expect(unlockedProd.message).toContain(
        "refusing to deploy unlocked Edge v2 artifact v2.5.6 to production",
      );

      // 3. Mid-R2 write failure classifies as POST_UPLOAD_INDETERMINATE with r2Mirror evidence.
      const workerBytes = Buffer.from("export default { fetch() {} };\n");
      const workerManifest = Buffer.from(
        JSON.stringify({
          entrypoint: "yurucommu-worker.js",
          files: [
            {
              path: "yurucommu-worker.js",
              url: "https://yurucommu.com/artifacts/edge-v2/v2.5.4/yurucommu-worker.js",
              sha256: resultDigest(workerBytes),
              moduleType: "esm",
            },
          ],
        }) + "\n",
      );
      const schemaManifest = Buffer.from(JSON.stringify({ files: [] }) + "\n");
      await writeFile(
        join(repo, "release.lock.json"),
        JSON.stringify({
          releases: {},
          edgeV2Artifacts: {
            "v2.5.4": {
              baseUrl: "https://yurucommu.com/artifacts/edge-v2/v2.5.4/",
              workerManifest: {
                url: "https://yurucommu.com/artifacts/edge-v2/v2.5.4/worker-manifest.json",
                sha256: resultDigest(workerManifest),
              },
              schemaManifest: {
                url: "https://yurucommu.com/artifacts/edge-v2/v2.5.4/schema-manifest.json",
                sha256: resultDigest(schemaManifest),
              },
            },
          },
        }),
      );
      await writeFile(
        join(repo, "deploy", "takoform-edge-v2", "variables.tf"),
        `variable "worker_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v2/v2.5.4/worker-manifest.json"\n}\nvariable "worker_manifest_sha256" {\n  default = "${resultDigest(workerManifest)}"\n}\nvariable "schema_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v2/v2.5.4/schema-manifest.json"\n}\nvariable "schema_manifest_sha256" {\n  default = "${resultDigest(schemaManifest)}"\n}\n`,
      );
      const midR2Failure = await deployYurucommuSite({
        repo,
        environment: "integration",
        includeEdgeV2Artifacts: true,
        r2MirrorBucket: "yurucommu-artifacts",
        historicalManifestPins: {
          "2.5.4": {
            workerManifestSha256: resultDigest(workerManifest),
            schemaManifestSha256: resultDigest(schemaManifest),
          },
        },
        git: async (args) => (args[0] === "branch" ? "feature/edge" : commit),
        provider: {
          check: async () => {},
          stageEdgeV2Artifacts: async ({ outputDir }) => {
            await mkdir(outputDir, { recursive: true });
            await writeFile(
              join(outputDir, "worker-manifest.json"),
              workerManifest,
            );
            await writeFile(
              join(outputDir, "schema-manifest.json"),
              schemaManifest,
            );
            await writeFile(
              join(outputDir, "yurucommu-worker.js"),
              workerBytes,
            );
          },
          mirrorToR2: async ({ onFirstWrite }) => {
            onFirstWrite?.();
            throw new Error("R2 transient write error");
          },
        },
      }).catch((error) => error);
      expect(failureOf(midR2Failure).phase).toBe("POST_UPLOAD_INDETERMINATE");
      expect(
        (
          midR2Failure.evidence?.edgeV2Artifacts as {
            r2Mirror?: {
              bucket: string;
              tags?: string[];
              indeterminate?: boolean;
            };
          }
        )?.r2Mirror,
      ).toEqual({
        bucket: "yurucommu-artifacts",
        tags: ["v2.5.4"],
        indeterminate: true,
      });

      // 4. Backslash / query / off-origin path in staged manifest fails closed.
      await rm(join(repo, "release.lock.json"), { force: true });
      const unsafeManifest = Buffer.from(
        JSON.stringify({
          entrypoint: "yurucommu-worker.js",
          files: [
            {
              path: "sub\\..\\escape.js",
              url: "https://yurucommu.com/artifacts/edge-v2/v2.5.4/sub\\..\\escape.js",
              sha256: resultDigest(workerBytes),
            },
          ],
        }) + "\n",
      );
      await writeFile(
        join(repo, "deploy", "takoform-edge-v2", "variables.tf"),
        `variable "worker_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v2/v2.5.5/worker-manifest.json"\n}\nvariable "worker_manifest_sha256" {\n  default = "${resultDigest(unsafeManifest)}"\n}\nvariable "schema_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v2/v2.5.5/schema-manifest.json"\n}\nvariable "schema_manifest_sha256" {\n  default = "${resultDigest(schemaManifest)}"\n}\n`,
      );
      const unsafePathFailure = await deployYurucommuSite({
        repo,
        environment: "integration",
        includeEdgeV2Artifacts: true,
        historicalManifestPins: {},
        git: async (args) => (args[0] === "branch" ? "feature/edge" : commit),
        provider: {
          check: async () => {},
          stageEdgeV2Artifacts: async ({ outputDir }) => {
            await mkdir(outputDir, { recursive: true });
            await writeFile(
              join(outputDir, "worker-manifest.json"),
              unsafeManifest,
            );
            await writeFile(
              join(outputDir, "schema-manifest.json"),
              schemaManifest,
            );
            await writeFile(
              join(outputDir, "yurucommu-worker.js"),
              workerBytes,
            );
          },
        },
      }).catch((error) => error);
      expect(failureOf(unsafePathFailure).phase).toBe("PRE_UPLOAD_FAILURE");
      expect(unsafePathFailure.message).toContain("unsafe path");

      // 5. Off-origin entry.url in staged manifest fails closed.
      const offOriginManifest = Buffer.from(
        JSON.stringify({
          entrypoint: "yurucommu-worker.js",
          files: [
            {
              path: "yurucommu-worker.js",
              url: "https://evil.example/artifacts/edge-v2/v2.5.5/yurucommu-worker.js",
              sha256: resultDigest(workerBytes),
            },
          ],
        }) + "\n",
      );
      await writeFile(
        join(repo, "deploy", "takoform-edge-v2", "variables.tf"),
        `variable "worker_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v2/v2.5.5/worker-manifest.json"\n}\nvariable "worker_manifest_sha256" {\n  default = "${resultDigest(offOriginManifest)}"\n}\nvariable "schema_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v2/v2.5.5/schema-manifest.json"\n}\nvariable "schema_manifest_sha256" {\n  default = "${resultDigest(schemaManifest)}"\n}\n`,
      );
      const offOriginFailure = await deployYurucommuSite({
        repo,
        environment: "integration",
        includeEdgeV2Artifacts: true,
        historicalManifestPins: {},
        git: async (args) => (args[0] === "branch" ? "feature/edge" : commit),
        provider: {
          check: async () => {},
          stageEdgeV2Artifacts: async ({ outputDir }) => {
            await mkdir(outputDir, { recursive: true });
            await writeFile(
              join(outputDir, "worker-manifest.json"),
              offOriginManifest,
            );
            await writeFile(
              join(outputDir, "schema-manifest.json"),
              schemaManifest,
            );
            await writeFile(
              join(outputDir, "yurucommu-worker.js"),
              workerBytes,
            );
          },
        },
      }).catch((error) => error);
      expect(failureOf(offOriginFailure).phase).toBe("PRE_UPLOAD_FAILURE");
      expect(offOriginFailure.message).toContain("does not match");

      // 6. Oversized (>1 MiB) historical manifest fails closed during origin hydration.
      const oversizedBytes = new Uint8Array(1024 * 1024 + 64);
      const oversizedFailure = await deployYurucommuSite({
        repo,
        environment: "integration",
        includeEdgeV2Artifacts: true,
        hydrateHistoricalFromOrigin: true,
        historicalManifestPins: {
          "2.5.1": {
            workerManifestSha256: resultDigest(oversizedBytes),
            schemaManifestSha256: resultDigest(schemaManifest),
          },
        },
        fetchImpl: async (input) => {
          const href = String(input);
          if (href.endsWith("/v2.5.1/worker-manifest.json")) {
            return new Response(oversizedBytes, { status: 200 });
          }
          return new Response(schemaManifest, { status: 200 });
        },
        git: async (args) => (args[0] === "branch" ? "feature/edge" : commit),
        provider: {
          check: async () => {},
          stageEdgeV2Artifacts: async ({ outputDir }) => {
            await mkdir(outputDir, { recursive: true });
            await writeFile(
              join(outputDir, "worker-manifest.json"),
              offOriginManifest,
            );
            await writeFile(
              join(outputDir, "schema-manifest.json"),
              schemaManifest,
            );
            await writeFile(
              join(outputDir, "yurucommu-worker.js"),
              workerBytes,
            );
          },
        },
      }).catch((error) => error);
      expect(failureOf(oversizedFailure).phase).toBe("PRE_UPLOAD_FAILURE");
      expect(oversizedFailure.message).toContain("exceeds");
    }));

  test("stages only verified manifest-listed regular files from historical archives and rejects symlinks or unlisted staged files", () =>
    cleanFixture(async ({ repo, index }) => {
      const oldWorker = Buffer.from(
        "export default { fetch() { return new Response('2.5.4'); } };\n",
      );
      const oldWorkerManifest = Buffer.from(
        JSON.stringify({
          entrypoint: "yurucommu-worker.js",
          files: [
            {
              path: "yurucommu-worker.js",
              url: "https://yurucommu.com/artifacts/edge-v2/v2.5.4/yurucommu-worker.js",
              sha256: resultDigest(oldWorker),
              moduleType: "esm",
            },
          ],
        }) + "\n",
      );
      const oldSchemaManifest = Buffer.from(
        JSON.stringify({ files: [] }) + "\n",
      );

      const newWorker = Buffer.from(
        "export default { fetch() { return new Response('2.5.5'); } };\n",
      );
      const newWorkerManifest = Buffer.from(
        JSON.stringify({
          entrypoint: "yurucommu-worker.js",
          files: [
            {
              path: "yurucommu-worker.js",
              url: "https://yurucommu.com/artifacts/edge-v2/v2.5.5/yurucommu-worker.js",
              sha256: resultDigest(newWorker),
              moduleType: "esm",
            },
          ],
        }) + "\n",
      );
      const newSchemaManifest = Buffer.from(
        JSON.stringify({ files: [] }) + "\n",
      );

      await mkdir(join(repo, "deploy", "takoform-edge-v2"), {
        recursive: true,
      });
      await writeFile(
        join(repo, "deploy", "takoform-edge-v2", "variables.tf"),
        `variable "worker_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v2/v2.5.5/worker-manifest.json"\n}\nvariable "worker_manifest_sha256" {\n  default = "${resultDigest(newWorkerManifest)}"\n}\nvariable "schema_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v2/v2.5.5/schema-manifest.json"\n}\nvariable "schema_manifest_sha256" {\n  default = "${resultDigest(newSchemaManifest)}"\n}\n`,
      );

      const pins = {
        "2.5.4": {
          workerManifestSha256: resultDigest(oldWorkerManifest),
          schemaManifestSha256: resultDigest(oldSchemaManifest),
        },
      };

      const outsideSecret = join(repo, "outside-secret.txt");
      await writeFile(outsideSecret, "secret-data\n");

      // 1. Archive containing unlisted files and an unlisted symlink must stage
      //    ONLY the exact verified manifest-listed files into the Pages upload.
      const pollutedArchive = join(repo, ".archive-polluted");
      await mkdir(join(pollutedArchive, "v2.5.4", "sneaky"), {
        recursive: true,
      });
      await writeFile(
        join(pollutedArchive, "v2.5.4", "yurucommu-worker.js"),
        oldWorker,
      );
      await writeFile(
        join(pollutedArchive, "v2.5.4", "worker-manifest.json"),
        oldWorkerManifest,
      );
      await writeFile(
        join(pollutedArchive, "v2.5.4", "schema-manifest.json"),
        oldSchemaManifest,
      );
      await writeFile(
        join(pollutedArchive, "v2.5.4", "evil.html"),
        "<script>alert(1)</script>\n",
      );
      await writeFile(
        join(pollutedArchive, "v2.5.4", "sneaky", "pwn.js"),
        "alert(1);\n",
      );
      await symlink(outsideSecret, join(pollutedArchive, "v2.5.4", "leak.txt"));

      const served = new Map<string, Buffer>([
        ["/", index],
        ["/artifacts/edge-v2/v2.5.5/worker-manifest.json", newWorkerManifest],
        ["/artifacts/edge-v2/v2.5.5/schema-manifest.json", newSchemaManifest],
        ["/artifacts/edge-v2/v2.5.5/yurucommu-worker.js", newWorker],
        ["/artifacts/edge-v2/v2.5.4/worker-manifest.json", oldWorkerManifest],
        ["/artifacts/edge-v2/v2.5.4/schema-manifest.json", oldSchemaManifest],
        ["/artifacts/edge-v2/v2.5.4/yurucommu-worker.js", oldWorker],
      ]);

      let stagedPriorEntries: string[] = [];
      const cleanResult = await deployYurucommuSite({
        repo,
        environment: "integration",
        includeEdgeV2Artifacts: true,
        preservedEdgeV2ArtifactsDir: pollutedArchive,
        historicalManifestPins: pins,
        git: async (args) => (args[0] === "branch" ? "feature/edge" : commit),
        provider: {
          check: async () => {},
          stageEdgeV2Artifacts: async ({ outputDir }) => {
            await mkdir(outputDir, { recursive: true });
            await writeFile(
              join(outputDir, "worker-manifest.json"),
              newWorkerManifest,
            );
            await writeFile(
              join(outputDir, "schema-manifest.json"),
              newSchemaManifest,
            );
            await writeFile(join(outputDir, "yurucommu-worker.js"), newWorker);
          },
          upload: async ({ siteRoot }) => {
            stagedPriorEntries = (
              await readdir(join(siteRoot, "artifacts", "edge-v2", "v2.5.4"))
            ).sort();
            return { url: immutableUrl };
          },
        },
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          const body = served.get(url.pathname);
          return new Response(body ? new Uint8Array(body) : "not found", {
            status: body ? 200 : 404,
          });
        },
      });
      expect(cleanResult.status).toBe("PUBLISHED");
      expect(stagedPriorEntries).toEqual([
        "schema-manifest.json",
        "worker-manifest.json",
        "yurucommu-worker.js",
      ]);

      // 2. Archive whose manifest-listed file is a symlink fails closed BEFORE upload.
      const symlinkFileArchive = join(repo, ".archive-symlink-file");
      const externalWorker = join(repo, "external-worker.js");
      await writeFile(externalWorker, oldWorker);
      await mkdir(join(symlinkFileArchive, "v2.5.4"), { recursive: true });
      await symlink(
        externalWorker,
        join(symlinkFileArchive, "v2.5.4", "yurucommu-worker.js"),
      );
      await writeFile(
        join(symlinkFileArchive, "v2.5.4", "worker-manifest.json"),
        oldWorkerManifest,
      );
      await writeFile(
        join(symlinkFileArchive, "v2.5.4", "schema-manifest.json"),
        oldSchemaManifest,
      );

      let symlinkUploads = 0;
      const symlinkFileFailure = await deployYurucommuSite({
        repo,
        environment: "integration",
        includeEdgeV2Artifacts: true,
        preservedEdgeV2ArtifactsDir: symlinkFileArchive,
        historicalManifestPins: pins,
        git: async (args) => (args[0] === "branch" ? "feature/edge" : commit),
        provider: {
          check: async () => {},
          upload: async () => {
            symlinkUploads += 1;
            return { url: immutableUrl };
          },
        },
      }).catch((error) => error);
      expect(failureOf(symlinkFileFailure).phase).toBe("PRE_UPLOAD_FAILURE");
      expect(symlinkFileFailure.message).toContain("symlink");
      expect(symlinkUploads).toBe(0);

      // 3. Archive whose v<version> directory itself is a symlink fails closed BEFORE upload.
      const symlinkDirArchive = join(repo, ".archive-symlink-dir");
      await mkdir(symlinkDirArchive, { recursive: true });
      await symlink(
        join(pollutedArchive, "v2.5.4"),
        join(symlinkDirArchive, "v2.5.4"),
      );
      const symlinkDirFailure = await deployYurucommuSite({
        repo,
        environment: "integration",
        includeEdgeV2Artifacts: true,
        preservedEdgeV2ArtifactsDir: symlinkDirArchive,
        historicalManifestPins: pins,
        git: async (args) => (args[0] === "branch" ? "feature/edge" : commit),
        provider: {
          check: async () => {},
          upload: async () => {
            symlinkUploads += 1;
            return { url: immutableUrl };
          },
        },
      }).catch((error) => error);
      expect(failureOf(symlinkDirFailure).phase).toBe("PRE_UPLOAD_FAILURE");
      expect(symlinkDirFailure.message).toContain("symlink");
      expect(symlinkUploads).toBe(0);

      // 4. Unlisted extra file dropped into active staged outputDir fails closed BEFORE upload.
      const extraStagedFailure = await deployYurucommuSite({
        repo,
        environment: "integration",
        includeEdgeV2Artifacts: true,
        preservedEdgeV2ArtifactsDir: pollutedArchive,
        historicalManifestPins: pins,
        git: async (args) => (args[0] === "branch" ? "feature/edge" : commit),
        provider: {
          check: async () => {},
          stageEdgeV2Artifacts: async ({ outputDir }) => {
            await mkdir(outputDir, { recursive: true });
            await writeFile(
              join(outputDir, "worker-manifest.json"),
              newWorkerManifest,
            );
            await writeFile(
              join(outputDir, "schema-manifest.json"),
              newSchemaManifest,
            );
            await writeFile(join(outputDir, "yurucommu-worker.js"), newWorker);
            await writeFile(join(outputDir, "smuggled.html"), "<script/>");
          },
          upload: async () => {
            symlinkUploads += 1;
            return { url: immutableUrl };
          },
        },
      }).catch((error) => error);
      expect(failureOf(extraStagedFailure).phase).toBe("PRE_UPLOAD_FAILURE");
      expect(extraStagedFailure.message).toContain("not listed");
      expect(symlinkUploads).toBe(0);
    }));
});

function resultDigest(bytes: Uint8Array) {
  const hash = new Bun.CryptoHasher("sha256");
  hash.update(bytes);
  return hash.digest("hex");
}
