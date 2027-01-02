import {
  createYurucommuBackendApp,
  handleYurucommuQueueBatch,
  runYurucommuRetention,
  wrapRuntimeMessageBatch,
} from "@takosjp/yurucommu-core/server";
import type {
  DeliveryDlqMessageV1,
  DeliveryQueueMessageV1,
  EdgeQueueBatch,
  Env,
} from "@takosjp/yurucommu-core/server";
import {
  resolveYurucommuRuntimeLane,
  wrapYurucommuWorkerBindings,
} from "../src/worker/runtime-bindings.ts";
import type {
  YurucommuRuntimeEnv,
  YurucommuWorkerBindings,
} from "../src/worker/runtime-bindings.ts";
import { PRODUCT_WIRE_IDENTITY } from "../src/product-identity.ts";
import {
  BundledMigrationError,
  type BundledD1Migration,
} from "../src/worker/d1-migrations.ts";
import {
  createEmbeddedAssetsFetcher,
  type EmbeddedAssets,
} from "../src/worker/embedded-assets.ts";
import { createWorkerSchemaPolicy } from "../src/worker/schema.ts";
import { prepareYurucommuDeliveryEnv } from "../src/worker/delivery.ts";
import type {
  MessageBatch,
  ScheduledController,
} from "@cloudflare/workers-types";

type RuntimeEnv = YurucommuRuntimeEnv;
type DeliveryMessage = DeliveryQueueMessageV1 | DeliveryDlqMessageV1;
// Whichever shape the lane's host hands the queue handler: Cloudflare's
// MessageBatch (ack/ackAll) or the edge.queue facade batch (acknowledgeAll).
type DeliveryEvent = MessageBatch<DeliveryMessage> | EdgeQueueBatch;

const PRODUCT_BROWSER_MEDIA_PERMISSIONS_POLICY =
  "camera=(self), microphone=(), geolocation=()";
const HOSTED_APP_PERMISSIONS_POLICY = [
  "camera=()",
  "microphone=()",
  "geolocation=()",
  "payment=()",
  "usb=()",
  "serial=()",
  "display-capture=()",
].join(", ");
const HOSTED_APP_FALLBACK_CSP = [
  "sandbox",
  "default-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

function isHostedAppRequest(request: Request): boolean {
  try {
    const rawPath = new URL(request.url).pathname;
    let decodedPath = rawPath;
    try {
      decodedPath = decodeURIComponent(rawPath);
    } catch {
      // A router can still decode valid escapes in another segment when one
      // escape is malformed. Decode ASCII escapes independently so that an
      // encoded /hosted prefix cannot evade the response policy.
      decodedPath = rawPath.replace(/%([0-7][0-9a-f])/giu, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      );
    }
    const normalized = decodedPath.replace(/^\/+/u, "/");
    return normalized === "/hosted" || normalized.startsWith("/hosted/");
  } catch {
    return false;
  }
}

function hasSafeHostedSandboxCsp(csp: string | null): boolean {
  if (!csp) return false;
  let hasSandboxDirective = false;
  for (const policy of csp.split(",")) {
    for (const rawDirective of policy.split(";")) {
      const directive = rawDirective.trim();
      if (!directive) continue;
      const tokens = directive.toLowerCase().split(/\s+/u);
      if (tokens[0] === "sandbox") {
        if (tokens.includes("allow-same-origin")) {
          return false;
        }
        hasSandboxDirective = true;
      }
    }
  }
  return hasSandboxDirective;
}

// Called once at module initialization by either generated profile. The build
// serializes only assets and migrations; runtime policy lives in this module.
export function createYurucommuWorkerEntry<
  WorkerBindings extends YurucommuWorkerBindings = YurucommuWorkerBindings,
>(assets: EmbeddedAssets, migrations: readonly BundledD1Migration[]) {
  const backendApp = createYurucommuBackendApp({
    singleOwner: true,
    discovery: PRODUCT_WIRE_IDENTITY,
    // The QR scanner is a product surface. There is no microphone/RTC UI.
    browserMedia: { camera: true, microphone: false },
  });
  const embeddedAssetsFetcher = createEmbeddedAssetsFetcher(assets);

  // Inert unless the deployment opts in on the cloudflare lane. Portable
  // Hosts apply their schema themselves.
  const bundledSchema = createWorkerSchemaPolicy(migrations);

  async function runRetention(runtimeEnv: RuntimeEnv): Promise<void> {
    // The core retention implementation consumes DB/MEDIA/queue only. APP_URL
    // is intentionally not invented for this native scheduled invocation.
    await runYurucommuRetention(runtimeEnv as Env);
  }

  function applyProductBrowserMediaPolicy(
    response: Response,
    request: Request,
  ): Response {
    if (response.status === 101) return response;
    const headers = new Headers(response.headers);
    if (isHostedAppRequest(request)) {
      // Preserve/enforce hosted-app isolation: never widen camera or drop
      // explicit denials, and ensure every /hosted/* response carries a
      // sandboxed CSP without allow-same-origin regardless of Content-Type.
      headers.set("Permissions-Policy", HOSTED_APP_PERMISSIONS_POLICY);
      if (!hasSafeHostedSandboxCsp(headers.get("Content-Security-Policy"))) {
        headers.set("Content-Security-Policy", HOSTED_APP_FALLBACK_CSP);
      }
      if (!headers.has("X-Content-Type-Options")) {
        headers.set("X-Content-Type-Options", "nosniff");
      }
    } else if (!headers.has("Permissions-Policy")) {
      headers.set(
        "Permissions-Policy",
        PRODUCT_BROWSER_MEDIA_PERMISSIONS_POLICY,
      );
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  return {
    async fetch(
      request: Request,
      env: WorkerBindings,
      ctx: ExecutionContext,
    ): Promise<Response> {
      // No origin handling here. `createYurucommuBackendApp` registers the
      // core's public-origin middleware before every route, so on either lane
      // this instance establishes its origin from the request and pins it unless
      // an explicit `APP_URL` was set — one rule, owned by the package that
      // mints the actor ids from it.
      const bindings = wrapYurucommuWorkerBindings(env);
      const schemaReady = bundledSchema.ensure(env);
      // Other requests wait for the same preparation. The runtime drops the
      // work of a client that disconnects, and it would never settle then.
      ctx.waitUntil(
        schemaReady.then(
          () => {},
          () => {},
        ),
      );
      try {
        await schemaReady;
      } catch (error) {
        if (!(error instanceof BundledMigrationError)) throw error;
        return bundledSchema.unavailableResponse();
      }
      const runtimeEnv = bindings.ASSETS
        ? bindings
        : { ...bindings, ASSETS: embeddedAssetsFetcher };
      return applyProductBrowserMediaPolicy(
        await backendApp.fetch(request, runtimeEnv as Env, ctx),
        request,
      );
    },

    async queue(
      batch: DeliveryEvent,
      env: WorkerBindings,
      ctx: ExecutionContext,
    ): Promise<void> {
      // The lane decides the batch's shape as much as the bindings', so both are
      // adapted from the one declaration. A batch whose shape contradicts it
      // (a facade batch on the cloudflare lane, or the reverse) is refused.
      const lane = resolveYurucommuRuntimeLane(env);
      const queueBatch = wrapRuntimeMessageBatch<DeliveryMessage>(batch, lane);
      // Federation delivery signs from this instance's own actor ids and there is
      // no request to read the origin off. `APP_URL`, then the pinned origin,
      // then a `PublicOriginError` — the batch is retried once traffic has
      // established one, rather than delivered under `undefined/ap/users/...`.
      const bindings = wrapYurucommuWorkerBindings(env);
      // A batch never runs against a schema older than this code. While the
      // schema cannot be brought up to date, hand the whole batch back with a
      // growing delay instead of throwing: an immediate retry would spend every
      // message's max_retries in seconds and dead-letter (then drop) it.
      try {
        await bundledSchema.ensure(env);
      } catch (error) {
        if (!(error instanceof BundledMigrationError)) throw error;
        queueBatch.retryAll({
          delaySeconds: bundledSchema.retryDelaySeconds(queueBatch),
        });
        return;
      }
      const runtimeEnv = await prepareYurucommuDeliveryEnv(
        queueBatch,
        bindings,
      );
      void ctx;
      return handleYurucommuQueueBatch(queueBatch, runtimeEnv);
    },

    // Cron-triggered retention (delivery/session/call-session purge, media-orphan
    // GC, story expiry, tombstone reap). This entry builds its own default object
    // instead of re-exporting the core one, so a cron trigger alone would fire at
    // a module that exports no `scheduled` and nothing would ever be purged —
    // the handler has to be forwarded here. The runtime-neutral core entrypoint
    // receives the already adapted Env from whichever lane this deployment
    // declared; an older core fails loudly rather than silently sweeping nothing.
    async scheduled(
      controller: ScheduledController,
      env: WorkerBindings,
      ctx: ExecutionContext,
    ): Promise<void> {
      void controller;
      void ctx;
      const runtimeEnv = wrapYurucommuWorkerBindings(env);
      await bundledSchema.ensure(env);
      await runRetention(runtimeEnv);
    },
  };
}
