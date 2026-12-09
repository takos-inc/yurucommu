import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  deployYurucommuSite,
  parsePagesDeploymentUrl,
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

  test("stages Edge 1.0.0 artifacts into a clean temp dir and verifies zero-redirect identity readback", () =>
    cleanFixture(async ({ repo, index }) => {
      const workerBytes = Buffer.from("export default { fetch() {} };\n");
      const migrationBytes = Buffer.from("CREATE TABLE items (id TEXT);\n");
      const workerManifest = Buffer.from(
        JSON.stringify({
          entrypoint: "yurucommu-worker.js",
          files: [
            {
              path: "yurucommu-worker.js",
              url: "https://yurucommu.com/artifacts/edge-v1/v2.5.2/yurucommu-worker.js",
              sha256: resultDigest(workerBytes),
              mediaType: "application/javascript+module",
            },
          ],
        }) + "\n",
      );
      const schemaManifest = Buffer.from(
        JSON.stringify({
          files: [
            {
              path: "migrations/0000_init.sql",
              url: "https://yurucommu.com/artifacts/edge-v1/v2.5.2/migrations/0000_init.sql",
              sha256: resultDigest(migrationBytes),
              mediaType: "application/sql",
            },
          ],
        }) + "\n",
      );
      const workerManifestSha = resultDigest(workerManifest);
      const schemaManifestSha = resultDigest(schemaManifest);

      await writeFile(
        join(repo, "package.json"),
        JSON.stringify({ version: "2.5.2" }),
      );
      await mkdir(join(repo, "deploy", "takoform-edge-v1"), {
        recursive: true,
      });
      await writeFile(
        join(repo, "deploy", "takoform-edge-v1", "variables.tf"),
        `variable "worker_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v1/v2.5.2/worker-manifest.json"\n}\nvariable "worker_manifest_sha256" {\n  default = "${workerManifestSha}"\n}\nvariable "schema_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v1/v2.5.2/schema-manifest.json"\n}\nvariable "schema_manifest_sha256" {\n  default = "${schemaManifestSha}"\n}\n`,
      );

      let uploadedDir = "";
      const artifactRequests: Array<{ url: string; init?: RequestInit }> = [];
      const served = new Map<string, Buffer>([
        ["/", index],
        ["/artifacts/edge-v1/v2.5.2/worker-manifest.json", workerManifest],
        ["/artifacts/edge-v1/v2.5.2/schema-manifest.json", schemaManifest],
        ["/artifacts/edge-v1/v2.5.2/yurucommu-worker.js", workerBytes],
        ["/artifacts/edge-v1/v2.5.2/migrations/0000_init.sql", migrationBytes],
      ]);

      const result = await deployYurucommuSite({
        repo,
        environment: "production",
        includeEdgeV1Artifacts: true,
        git: async (args) => {
          if (args[0] === "status") return "";
          if (args[0] === "branch") return "main";
          if (args[0] === "fetch") return "";
          return commit;
        },
        provider: {
          check: async () => {},
          stageEdgeV1Artifacts: async ({ outputDir }) => {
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
                  "edge-v1",
                  "v2.5.2",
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
      expect(result.edgeV1Artifacts?.version).toBe("2.5.2");
      expect(result.edgeV1Artifacts?.immutableReadbacks).toHaveLength(4);
      expect(result.edgeV1Artifacts?.publicReadbacks).toHaveLength(4);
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

  test("blocks Edge 1.0.0 staging before upload when digest drifts from variables.tf", () =>
    cleanFixture(async ({ repo }) => {
      await writeFile(
        join(repo, "package.json"),
        JSON.stringify({ version: "2.5.2" }),
      );
      await mkdir(join(repo, "deploy", "takoform-edge-v1"), {
        recursive: true,
      });
      await writeFile(
        join(repo, "deploy", "takoform-edge-v1", "variables.tf"),
        `variable "worker_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v1/v2.5.2/worker-manifest.json"\n}\nvariable "worker_manifest_sha256" {\n  default = "${"a".repeat(64)}"\n}\nvariable "schema_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v1/v2.5.2/schema-manifest.json"\n}\nvariable "schema_manifest_sha256" {\n  default = "${"b".repeat(64)}"\n}\n`,
      );

      let uploads = 0;
      const failure = await deployYurucommuSite({
        repo,
        environment: "integration",
        includeEdgeV1Artifacts: true,
        git: async (args) => (args[0] === "branch" ? "feature/edge" : commit),
        provider: {
          check: async () => {},
          stageEdgeV1Artifacts: async ({ outputDir }) => {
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

  test("refuses a newer Edge 1.0.0 release before upload if historical v2.5.2 artifacts would be wiped", () =>
    cleanFixture(async ({ repo }) => {
      const workerManifest = Buffer.from(
        JSON.stringify({ entrypoint: "yurucommu-worker.js", files: [] }) + "\n",
      );
      const schemaManifest = Buffer.from(JSON.stringify({ files: [] }) + "\n");
      await writeFile(
        join(repo, "package.json"),
        JSON.stringify({ version: "2.5.3" }),
      );
      await mkdir(join(repo, "deploy", "takoform-edge-v1"), {
        recursive: true,
      });
      await writeFile(
        join(repo, "deploy", "takoform-edge-v1", "variables.tf"),
        `variable "worker_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v1/v2.5.3/worker-manifest.json"\n}\nvariable "worker_manifest_sha256" {\n  default = "${resultDigest(workerManifest)}"\n}\nvariable "schema_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v1/v2.5.3/schema-manifest.json"\n}\nvariable "schema_manifest_sha256" {\n  default = "${resultDigest(schemaManifest)}"\n}\n`,
      );

      let uploads = 0;
      const failure = await deployYurucommuSite({
        repo,
        environment: "integration",
        includeEdgeV1Artifacts: true,
        preservedEdgeV1ArtifactsDir: "",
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
      expect(failure.message).toContain("refusing to wipe historical Edge v1");
      expect(failure.message).toContain("v2.5.2");
      expect(uploads).toBe(0);
    }));

  test("preserves archived historical Edge 1.0.0 artifact versions alongside a newer release and verifies pinned digests + readbacks", () =>
    cleanFixture(async ({ repo, index }) => {
      const oldWorker = Buffer.from(
        "export default { fetch() { return new Response('2.5.2'); } };\n",
      );
      const oldWorkerManifest = Buffer.from(
        JSON.stringify({
          entrypoint: "yurucommu-worker.js",
          files: [
            {
              path: "yurucommu-worker.js",
              url: "https://yurucommu.com/artifacts/edge-v1/v2.5.2/yurucommu-worker.js",
              sha256: resultDigest(oldWorker),
              mediaType: "application/javascript+module",
            },
          ],
        }) + "\n",
      );
      const oldSchemaManifest = Buffer.from(
        JSON.stringify({ files: [] }) + "\n",
      );

      const archiveRoot = join(repo, ".edge-v1-archive");
      await mkdir(join(archiveRoot, "v2.5.2"), { recursive: true });
      await writeFile(
        join(archiveRoot, "v2.5.2", "yurucommu-worker.js"),
        oldWorker,
      );
      await writeFile(
        join(archiveRoot, "v2.5.2", "worker-manifest.json"),
        oldWorkerManifest,
      );
      await writeFile(
        join(archiveRoot, "v2.5.2", "schema-manifest.json"),
        oldSchemaManifest,
      );

      const newWorker = Buffer.from(
        "export default { fetch() { return new Response('2.5.3'); } };\n",
      );
      const newWorkerManifest = Buffer.from(
        JSON.stringify({
          entrypoint: "yurucommu-worker.js",
          files: [
            {
              path: "yurucommu-worker.js",
              url: "https://yurucommu.com/artifacts/edge-v1/v2.5.3/yurucommu-worker.js",
              sha256: resultDigest(newWorker),
              mediaType: "application/javascript+module",
            },
          ],
        }) + "\n",
      );
      const newSchemaManifest = Buffer.from(
        JSON.stringify({ files: [] }) + "\n",
      );
      await writeFile(
        join(repo, "package.json"),
        JSON.stringify({ version: "2.5.3" }),
      );
      await mkdir(join(repo, "deploy", "takoform-edge-v1"), {
        recursive: true,
      });
      await writeFile(
        join(repo, "deploy", "takoform-edge-v1", "variables.tf"),
        `variable "worker_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v1/v2.5.3/worker-manifest.json"\n}\nvariable "worker_manifest_sha256" {\n  default = "${resultDigest(newWorkerManifest)}"\n}\nvariable "schema_manifest_url" {\n  default = "https://yurucommu.com/artifacts/edge-v1/v2.5.3/schema-manifest.json"\n}\nvariable "schema_manifest_sha256" {\n  default = "${resultDigest(newSchemaManifest)}"\n}\n`,
      );

      // Default historicalManifestPins carries real v2.5.2 SHA-256 digests, so
      // a synthetic archive with mismatched digests must fail BEFORE upload.
      let blockedUploads = 0;
      const tamperFailure = await deployYurucommuSite({
        repo,
        environment: "integration",
        includeEdgeV1Artifacts: true,
        preservedEdgeV1ArtifactsDir: archiveRoot,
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
        ["/artifacts/edge-v1/v2.5.3/worker-manifest.json", newWorkerManifest],
        ["/artifacts/edge-v1/v2.5.3/schema-manifest.json", newSchemaManifest],
        ["/artifacts/edge-v1/v2.5.3/yurucommu-worker.js", newWorker],
        ["/artifacts/edge-v1/v2.5.2/worker-manifest.json", oldWorkerManifest],
        ["/artifacts/edge-v1/v2.5.2/schema-manifest.json", oldSchemaManifest],
      ]);

      const result = await deployYurucommuSite({
        repo,
        environment: "integration",
        includeEdgeV1Artifacts: true,
        preservedEdgeV1ArtifactsDir: archiveRoot,
        historicalManifestPins: {
          "2.5.2": {
            workerManifestSha256: resultDigest(oldWorkerManifest),
            schemaManifestSha256: resultDigest(oldSchemaManifest),
          },
        },
        git: async (args) => (args[0] === "branch" ? "feature/edge" : commit),
        provider: {
          check: async () => {},
          stageEdgeV1Artifacts: async ({ outputDir }) => {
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
                  "edge-v1",
                  "v2.5.2",
                  "worker-manifest.json",
                ),
              ).exists(),
            ).toBe(true);
            expect(
              await Bun.file(
                join(
                  siteRoot,
                  "artifacts",
                  "edge-v1",
                  "v2.5.3",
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
      expect(result.edgeV1Artifacts?.version).toBe("2.5.3");
      expect(result.edgeV1Artifacts?.preservedTags).toEqual(["v2.5.2"]);
      expect(
        result.edgeV1Artifacts?.immutableReadbacks?.map((r) => r.path),
      ).toEqual([
        "/artifacts/edge-v1/v2.5.3/worker-manifest.json",
        "/artifacts/edge-v1/v2.5.3/schema-manifest.json",
        "/artifacts/edge-v1/v2.5.3/yurucommu-worker.js",
        "/artifacts/edge-v1/v2.5.2/worker-manifest.json",
        "/artifacts/edge-v1/v2.5.2/schema-manifest.json",
      ]);
    }));
});

function resultDigest(bytes: Uint8Array) {
  const hash = new Bun.CryptoHasher("sha256");
  hash.update(bytes);
  return hash.digest("hex");
}
