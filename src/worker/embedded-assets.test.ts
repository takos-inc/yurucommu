import { describe, expect, test } from "bun:test";
import {
  createEmbeddedAssetsFetcher,
  encodeEmbeddedAsset,
} from "./embedded-assets.ts";

const enc = new TextEncoder();

describe("createEmbeddedAssetsFetcher", () => {
  const fetcher = createEmbeddedAssetsFetcher({
    "index.html": encodeEmbeddedAsset(
      "index.html",
      enc.encode("<!doctype html><title>app</title>"),
    ),
    "assets/app-123.js": encodeEmbeddedAsset(
      "assets/app-123.js",
      enc.encode("console.log('ok');"),
    ),
  });

  test("serves embedded assets for GET and HEAD with expected cache headers", async () => {
    const getIndex = await fetcher.fetch("https://app.example/");
    expect(getIndex.status).toBe(200);
    expect(getIndex.headers.get("cache-control")).toBe("no-cache");
    expect(await getIndex.text()).toContain("<title>app</title>");

    const headAsset = await fetcher.fetch(
      "https://app.example/assets/app-123.js",
      { method: "HEAD" },
    );
    expect(headAsset.status).toBe(200);
    expect(headAsset.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(await headAsset.text()).toBe("");
  });

  test("returns 405 Method Not Allowed for non-GET/HEAD methods", async () => {
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const res = await fetcher.fetch("https://app.example/index.html", {
        method,
      });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, HEAD");
    }
  });

  test("returns 400 Bad Request for malformed percent-encoding instead of throwing", async () => {
    const res = await fetcher.fetch("https://app.example/%E0%A4%A");
    expect(res.status).toBe(400);
  });

  test("returns 404 for missing file extensions and Object.prototype keys", async () => {
    const missingJs = await fetcher.fetch(
      "https://app.example/assets/missing.js",
      { headers: { accept: "text/html" } },
    );
    expect(missingJs.status).toBe(404);

    const proto = await fetcher.fetch("https://app.example/constructor");
    expect(proto.status).toBe(404);
  });

  test("falls back to index.html only for extensionless HTML navigation", async () => {
    const nav = await fetcher.fetch("https://app.example/notifications", {
      headers: { accept: "text/html" },
    });
    expect(nav.status).toBe(200);
    expect(await nav.text()).toContain("<title>app</title>");

    const nonHtml = await fetcher.fetch("https://app.example/notifications", {
      headers: { accept: "application/json" },
    });
    expect(nonHtml.status).toBe(404);
  });
});
