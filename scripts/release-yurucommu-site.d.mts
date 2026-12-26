export type SiteEnvironment = "integration" | "production";

export type SiteReadback = {
  origin: string;
  path: string;
  status: number;
  bytes: number;
  sha256: string;
};

export function readEdgeV2ArtifactSource(
  repo?: string,
  descriptorCommit?: string | null,
): {
  sourceCommit: string;
  descriptorCommit: string | null;
  baseUrl: string;
};

export const EDGE_V2_HISTORICAL_MANIFEST_PINS: Readonly<
  Record<
    string,
    Readonly<{
      workerManifestSha256: string;
      schemaManifestSha256: string;
    }>
  >
>;
export const EDGE_V2_PUBLISHED_ARTIFACT_VERSIONS: readonly string[];

export type EdgeV2R2MirrorEvidence = {
  bucket: string;
  tags: string[];
  uploaded: number;
  skippedIdentical: number;
};

export type EdgeV2R2MirrorObject = {
  tag: string;
  relPath: string;
  key: string;
  filePath: string;
  bytes: number;
  sha256: string;
  contentType: string;
  cacheControl: string;
};

export type EdgeV2SiteArtifactsEvidence = {
  version: string;
  prefix: string;
  preservedTags?: string[];
  r2Mirror?: EdgeV2R2MirrorEvidence;
  immutableReadbacks?: SiteReadback[];
  publicReadbacks?: SiteReadback[];
};

export type SiteReleaseResult = {
  kind: "takos.deploy-result@v1";
  surface: "yurucommu-site";
  target: "cloudflare-pages:yurucommu-website";
  environment: SiteEnvironment;
  branch: string;
  commit?: string;
  site: "site";
  siteSha256: string;
  deploymentUrl: string;
  immutableReadback: SiteReadback;
  publicReadback?: SiteReadback;
  edgeV2Artifacts?: EdgeV2SiteArtifactsEvidence;
  status: "PUBLISHED";
};

export type SiteReleaseFailurePhase =
  "PRE_UPLOAD_FAILURE" | "POST_UPLOAD_INDETERMINATE";

export class YurucommuSiteReleaseFailure extends Error {
  readonly phase: SiteReleaseFailurePhase;
  readonly evidence: Record<string, unknown>;
  readonly provider: { stdout: string; stderr: string } | null;
}

export type SiteCommandResult =
  | string
  | Uint8Array
  | {
      stdout?: string | Uint8Array;
      stderr?: string | Uint8Array;
      status?: number;
      exitCode?: number;
      url?: string;
    };

export type SiteCommand = (
  command: string,
  args: string[],
  options?: { cwd?: string; env?: NodeJS.ProcessEnv },
) => SiteCommandResult | Promise<SiteCommandResult>;

export type SiteFetch = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export type SiteProvider = {
  run?: SiteCommand;
  check?: (input: {
    repo: string;
    environment: SiteEnvironment;
    siteRoot: string;
  }) => void | Promise<void>;
  stageEdgeV2Artifacts?: (input: {
    repo: string;
    outputDir: string;
    baseUrl: string;
    pinned: {
      version: string;
      tag: string;
      prefix: string;
      baseUrl: string;
      workerManifestUrl: string;
      workerManifestSha256: string;
      schemaManifestUrl: string;
      schemaManifestSha256: string;
    };
  }) => void | Promise<void>;
  upload?: (input: {
    repo: string;
    environment: SiteEnvironment;
    siteRoot: string;
    branch: string;
    commit: string | null;
  }) => SiteCommandResult | Promise<SiteCommandResult>;
  readback?: (input: {
    origin: string;
    path: "/";
    expected: { bytes: number; sha256: string };
  }) => SiteReadback | Promise<SiteReadback>;
  readbackArtifact?: (input: {
    origin: string;
    path: string;
    expected: { bytes: number; sha256: string };
  }) => SiteReadback | Promise<SiteReadback>;
  mirrorToR2?: (input: {
    bucket: string;
    tags: string[];
    objects: EdgeV2R2MirrorObject[];
    onFirstWrite?: () => void;
  }) =>
    | void
    | { uploaded: number; skippedIdentical: number }
    | Promise<void | { uploaded: number; skippedIdentical: number }>;
};

export function readLockedEdgeV2Artifacts(
  repo: string,
  baselinePins?: Readonly<
    Record<
      string,
      Readonly<{
        workerManifestSha256: string;
        schemaManifestSha256: string;
      }>
    >
  >,
): Record<
  string,
  { workerManifestSha256: string; schemaManifestSha256: string }
>;

export function mirrorEdgeV2ArtifactsToR2(options: {
  repo?: string;
  stagingRoot: string;
  tags: readonly string[];
  bucket: string;
  command?: SiteCommand;
  mirrorHook?: SiteProvider["mirrorToR2"];
  onFirstWrite?: () => void;
}): Promise<EdgeV2R2MirrorEvidence>;

export function parsePagesDeploymentUrl(result: SiteCommandResult): string;

export function deployYurucommuSite(options: {
  repo?: string;
  environment: SiteEnvironment;
  includeEdgeV2Artifacts?: boolean;
  preservedEdgeV2ArtifactsDir?: string;
  hydrateHistoricalFromOrigin?: boolean;
  r2MirrorBucket?: string;
  historicalManifestPins?: Readonly<
    Record<
      string,
      Readonly<{
        workerManifestSha256: string;
        schemaManifestSha256: string;
      }>
    >
  >;
  run?: SiteCommand;
  git?: (args: string[]) => SiteCommandResult | Promise<SiteCommandResult>;
  fetchImpl?: SiteFetch;
  provider?: SiteProvider;
}): Promise<SiteReleaseResult>;

export function reportYurucommuSiteReleaseFailure(error: unknown): void;
