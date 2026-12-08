#!/usr/bin/env bun

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { SCHEMA_BUNDLE_RELATIVE_PATH } from "./bundled-d1-migrations.ts";
import { buildPortableWorker } from "./build-yurucommu-worker.ts";
import { takoformV2Migrations } from "./prepare-takoform-v2-artifacts.ts";
import {
  TAKOFORM_EDGE_V1_WORKER_PATH,
  TAKOFORM_V2_WORKER_ENTRYPOINT as ENTRYPOINT,
} from "./yurucommu-worker-output.ts";

export { TAKOFORM_EDGE_V1_WORKER_PATH };

const SCHEMA_PATH = new URL(
  "../" + SCHEMA_BUNDLE_RELATIVE_PATH,
  import.meta.url,
);

const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_AGGREGATE_BYTES = 128 * 1024 * 1024;
const MAX_FILE_COUNT = 512;
const MAX_URL_BYTES = 8192;

const RESERVED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".lan",
  ".home.arpa",
  ".test",
  ".invalid",
  ".example",
] as const;

export const EDGE_V1_ARTIFACT_FORM_URLS = {
  worker: "https://edge.forms.takoform.com/forms/WorkerBundle/1.0.0/",
  schema: "https://edge.forms.takoform.com/forms/SQLiteMigrationSet/1.0.0/",
} as const;

export const EDGE_V1_DEFAULT_ARTIFACT_BASE_URL =
  "https://yurucommu.com/artifacts/edge-v1/v2.5.2/";

const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });

function sha256(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function assertStrictUtf8WithoutBom(bytes: Uint8Array, label: string): string {
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    throw new Error(`${label} must not start with a UTF-8 BOM`);
  }
  try {
    return UTF8_FATAL_DECODER.decode(bytes);
  } catch {
    throw new Error(`${label} must be valid UTF-8`);
  }
}

export function assertPublicHttpsArtifactUrl(value: string): URL {
  if (Buffer.byteLength(value, "utf8") > MAX_URL_BYTES) {
    throw new Error(`artifact URL exceeds ${MAX_URL_BYTES} bytes: ${value}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`invalid artifact URL: ${value}`);
  }
  if (parsed.href !== value) {
    throw new Error(`artifact URL must be canonical: ${value}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`artifact URL must use https://: ${value}`);
  }
  if (parsed.port !== "") {
    throw new Error(`artifact URL must not specify an explicit port: ${value}`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(`artifact URL must not carry credentials: ${value}`);
  }
  if (
    parsed.search !== "" ||
    parsed.hash !== "" ||
    value.includes("?") ||
    value.includes("#")
  ) {
    throw new Error(
      `artifact URL must not include query or fragment: ${value}`,
    );
  }
  const hostname = parsed.hostname.toLowerCase();
  if (
    !hostname ||
    hostname === "localhost" ||
    !hostname.includes(".") ||
    hostname.startsWith("[") ||
    isIP(hostname) !== 0 ||
    RESERVED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  ) {
    throw new Error(
      `artifact URL hostname must be a public DNS name (no IP literals or reserved suffixes): ${value}`,
    );
  }
  return parsed;
}

function artifactRoot(baseUrl: string): URL {
  const normalized = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return assertPublicHttpsArtifactUrl(normalized);
}

function assertPortableWorkerBundle(source: string): void {
  const forbiddenImport =
    /(?:^|[;\n])\s*import(?:\s+[^'"]*?\s+from)?\s*["'](?:node:|cloudflare:)[^"']+["']/mu;
  const match = forbiddenImport.exec(source);
  if (match) {
    throw new Error(
      `Edge 1.0.0 portable worker bundle must not import node:* or cloudflare:* modules (found: ${match[0].trim()})`,
    );
  }
}

export async function prepareTakoformEdgeV1Publication(
  output: string,
  baseUrl: string,
  worker = TAKOFORM_EDGE_V1_WORKER_PATH,
  schema = SCHEMA_PATH,
) {
  const base = artifactRoot(baseUrl);
  const workerBytes = await readFile(worker);
  if (workerBytes.length === 0 || workerBytes.length > MAX_FILE_BYTES) {
    throw new Error(
      "WorkerBundle/1.0.0 entrypoint must be between 1 byte and 16 MiB",
    );
  }
  const workerSource = assertStrictUtf8WithoutBom(workerBytes, ENTRYPOINT);
  assertPortableWorkerBundle(workerSource);

  const migrations = takoformV2Migrations(
    JSON.parse(await readFile(schema, "utf8")),
  );
  if (migrations.length === 0 || migrations.length > MAX_FILE_COUNT) {
    throw new Error(
      `SQLiteMigrationSet/1.0.0 file count must be between 1 and ${MAX_FILE_COUNT}`,
    );
  }

  let aggregateMigrationBytes = 0;
  const migrationSizes: number[] = [];
  for (const { name, sql } of migrations) {
    if (/^\s*pragma\b/imu.test(sql)) {
      throw new Error(`SQLiteMigrationSet/1.0.0 forbids PRAGMA in ${name}`);
    }
    const bytes = Buffer.from(sql, "utf8");
    assertStrictUtf8WithoutBom(bytes, `migrations/${name}`);
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_FILE_BYTES) {
      throw new Error(`migration ${name} exceeds 16 MiB limit`);
    }
    migrationSizes.push(bytes.byteLength);
    aggregateMigrationBytes += bytes.byteLength;
  }
  if (aggregateMigrationBytes > MAX_AGGREGATE_BYTES) {
    throw new Error("SQL files exceed the 128 MiB aggregate limit");
  }

  const url = (path: string) => {
    const absolute = new URL(path, base).href;
    assertPublicHttpsArtifactUrl(absolute);
    return absolute;
  };
  const artifact = (path: string, bytes: string | Uint8Array) => ({
    url: url(path),
    sha256: sha256(bytes),
  });

  const workerManifest = "worker-manifest.json";
  const schemaManifest = "schema-manifest.json";
  const workerFile = {
    path: ENTRYPOINT,
    ...artifact(ENTRYPOINT, workerBytes),
    mediaType: "application/javascript+module",
  };
  const schemaFiles = migrations.map(({ name, sql }) => ({
    path: `migrations/${name}`,
    ...artifact(`migrations/${name}`, sql),
    mediaType: "application/sql",
  }));

  const workerJson =
    JSON.stringify({ entrypoint: ENTRYPOINT, files: [workerFile] }) + "\n";
  const schemaJson = JSON.stringify({ files: schemaFiles }) + "\n";
  if (Buffer.byteLength(workerJson, "utf8") > MAX_MANIFEST_BYTES) {
    throw new Error("WorkerBundle/1.0.0 manifest exceeds 1 MiB");
  }
  if (Buffer.byteLength(schemaJson, "utf8") > MAX_MANIFEST_BYTES) {
    throw new Error("SQLiteMigrationSet/1.0.0 manifest exceeds 1 MiB");
  }

  const artifacts = {
    worker: artifact(workerManifest, workerJson),
    schema: artifact(schemaManifest, schemaJson),
  };
  const tfvars = {
    worker_manifest_url: artifacts.worker.url,
    worker_manifest_sha256: artifacts.worker.sha256,
    schema_manifest_url: artifacts.schema.url,
    schema_manifest_sha256: artifacts.schema.sha256,
  };

  // Publish referenced payload files before descriptor manifests so any reader
  // observing a manifest URL can immediately fetch every referenced file with
  // HTTP 200, zero redirects, and identity encoding.
  const files = [
    { ...workerFile, sizeBytes: workerBytes.byteLength },
    ...schemaFiles.map((file, index) => ({
      ...file,
      sizeBytes: migrationSizes[index]!,
    })),
    {
      path: workerManifest,
      ...artifacts.worker,
      mediaType: "application/json",
      sizeBytes: Buffer.byteLength(workerJson, "utf8"),
    },
    {
      path: schemaManifest,
      ...artifacts.schema,
      mediaType: "application/json",
      sizeBytes: Buffer.byteLength(schemaJson, "utf8"),
    },
  ];

  await mkdir(output);
  await mkdir(join(output, "migrations"));
  await writeFile(join(output, ENTRYPOINT), workerBytes);
  for (const { name, sql } of migrations) {
    await writeFile(join(output, "migrations", name), sql);
  }
  await writeFile(join(output, workerManifest), workerJson);
  await writeFile(join(output, schemaManifest), schemaJson);

  return {
    forms: EDGE_V1_ARTIFACT_FORM_URLS,
    artifacts,
    tfvars,
    files,
  };
}

export async function prepareTakoformEdgeV1Artifacts(
  output: string,
  baseUrl: string,
  worker?: URL,
  schema?: URL,
) {
  const { artifacts, tfvars } = await prepareTakoformEdgeV1Publication(
    output,
    baseUrl,
    worker,
    schema,
  );
  return { artifacts, tfvars };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flags = new Set(args.filter((arg) => arg.startsWith("--")));
  const positional = args.filter((arg) => !arg.startsWith("--"));
  const allowedFlags = new Set([
    "--build",
    "--publication-inventory",
    "--tfvars",
  ]);
  for (const flag of flags) {
    if (!allowedFlags.has(flag)) {
      throw new Error(`unknown option: ${flag}`);
    }
  }
  const [output, baseUrl] = positional;
  if (!output || !baseUrl || positional.length !== 2) {
    throw new Error(
      "usage: bun scripts/prepare-takoform-edge-v1-artifacts.ts <new-output-dir> <https-artifact-base-url> [--build] [--publication-inventory | --tfvars]",
    );
  }
  if (flags.has("--publication-inventory") && flags.has("--tfvars")) {
    throw new Error(
      "--publication-inventory and --tfvars are mutually exclusive",
    );
  }
  if (flags.has("--build")) {
    await buildPortableWorker("edge-v1");
  }
  const result = await prepareTakoformEdgeV1Publication(output, baseUrl);
  const payload = flags.has("--publication-inventory")
    ? result
    : flags.has("--tfvars")
      ? result.tfvars
      : { artifacts: result.artifacts, tfvars: result.tfvars };
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
}
