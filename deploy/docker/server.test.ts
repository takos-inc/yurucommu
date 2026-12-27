import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getDbSQLite, type Env } from "@takosjp/yurucommu-core/server";
import { PRODUCT_WIRE_IDENTITY } from "../../src/product-identity.ts";
import {
  MEMORY_KV_MAX_ENTRIES,
  MEMORY_KV_MAX_ENTRY_BYTES,
  MEMORY_KV_MAX_TOTAL_BYTES,
  buildLocalRuntimeEnvPassthrough,
  createMemoryKvStore,
  createSafeLocalStorage,
  createSafeStaticAssets,
  createYurucommuDockerApp,
  DEV_SESSION_HASH_SALT,
  type DockerExecutionContext,
  runMigrations,
  validateDockerStartupConfig,
} from "./server.ts";

const VALID_HEX_64 = "a".repeat(64);
const VALID_SALT = "b".repeat(64);

describe("buildLocalRuntimeEnvPassthrough", () => {
  test("carries the explicit export byte cap from the operator environment", () => {
    expect(
      buildLocalRuntimeEnvPassthrough({ YURUCOMMU_EXPORT_MAX_BYTES: "4096" })
        .YURUCOMMU_EXPORT_MAX_BYTES,
    ).toBe("4096");
  });
});

describe("createMemoryKvStore", () => {
  test("preserves ordinary text, JSON, arrayBuffer, metadata, and TTL use", async () => {
    let now = 1_800_000_000_000;
    const kv = createMemoryKvStore(() => now);
    await kv.put("text", "value", { expirationTtl: 60 });
    await kv.put("json", JSON.stringify({ ok: true }), {
      expiration: Math.floor(now / 1000) + 120,
      metadata: { kind: "test" },
    });
    await kv.put("buffer", new TextEncoder().encode("bytes").buffer);

    expect(await kv.get("text")).toBe("value");
    expect(await kv.get<{ ok: boolean }>("json", { type: "json" })).toEqual({
      ok: true,
    });
    const buffer = await kv.get("buffer", { type: "arrayBuffer" });
    if (!buffer) throw new Error("missing in-memory KV arrayBuffer value");
    expect(new TextDecoder().decode(buffer)).toBe("bytes");
    const listed = await kv.list({ prefix: "json" });
    expect(listed.keys).toEqual([
      {
        name: "json",
        expiration: Math.floor(now / 1000) + 120,
        metadata: { kind: "test" },
      },
    ]);

    now += 61_000;
    expect(await kv.get("text")).toBeNull();
    expect(await kv.get<{ ok: boolean }>("json", { type: "json" })).toEqual({
      ok: true,
    });
    await kv.delete("json");
    expect(await kv.get("json")).toBeNull();
  });

  test("reclaims expired keys during writes even when callers never read or list them", async () => {
    let now = 1_800_000_000_000;
    const kv = createMemoryKvStore(() => now);
    for (let index = 0; index < MEMORY_KV_MAX_ENTRIES; index += 1) {
      await kv.put(`expired-${index}`, "x", { expirationTtl: 1 });
    }

    now += 1_000;
    for (let index = 0; index < 160; index += 1) {
      await kv.put(`live-${index}`, "ok", { expirationTtl: 60 });
    }

    expect(await kv.get("expired-0")).toBeNull();
    expect(await kv.get("expired-9999")).toBeNull();
    const live = await kv.list({ prefix: "live-", limit: 200 });
    expect(live.keys).toHaveLength(160);
    expect(live.list_complete).toBe(true);
  });

  test("updates and deletes keep the expiration index consistent", async () => {
    let now = 1_800_000_000_000;
    const kv = createMemoryKvStore(() => now);
    await kv.put("renewed", "old", { expirationTtl: 2 });
    await kv.put("deleted", "value", { expirationTtl: 20 });
    await kv.put("renewed", "fresh", { expirationTtl: 10 });
    await kv.delete("deleted");

    now += 3_000;
    expect(await kv.get("renewed")).toBe("fresh");
    expect(await kv.get("deleted")).toBeNull();

    now += 7_000;
    expect(await kv.get("renewed")).toBeNull();
  });

  test("keeps a hard entry and byte limit without evicting live entries", async () => {
    const kv = createMemoryKvStore();
    for (let index = 0; index < MEMORY_KV_MAX_ENTRIES; index += 1) {
      await kv.put(`live-${index}`, "value");
    }
    await expect(kv.put("overflow", "value")).rejects.toThrow(
      "in-memory KV entry capacity reached",
    );
    expect(await kv.get("live-0")).toBe("value");

    const overEntryLimit = createMemoryKvStore();
    await expect(
      overEntryLimit.put("large", "x".repeat(MEMORY_KV_MAX_ENTRY_BYTES + 1)),
    ).rejects.toThrow("in-memory KV entry exceeds the value size limit");
    expect(await overEntryLimit.get("large")).toBeNull();

    const overTotalLimit = createMemoryKvStore();
    const chunk = "x".repeat(800_000);
    let stored = 0;
    for (let index = 0; index < 32; index += 1) {
      try {
        await overTotalLimit.put(`chunk-${index}`, chunk);
        stored += 1;
      } catch {
        break;
      }
    }
    expect(stored).toBeGreaterThan(0);
    expect(stored * 800_000).toBeLessThanOrEqual(MEMORY_KV_MAX_TOTAL_BYTES);
    expect(stored * 800_000 + 800_000).toBeGreaterThan(
      MEMORY_KV_MAX_TOTAL_BYTES,
    );
  });
});

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("validateDockerStartupConfig (fail-closed)", () => {
  const validBase = {
    ENCRYPTION_KEY: VALID_HEX_64,
    YURUCOMMU_SESSION_HASH_SALT: VALID_SALT,
    AUTH_PASSWORD_HASH: "bootstrap-secret-value",
    APP_URL: "https://social.example.test/",
    PORT: "3000",
  };

  test("accepts valid secrets, password auth, and normalizes APP_URL", () => {
    const config = validateDockerStartupConfig(validBase);
    expect(config.port).toBe(3000);
    expect(config.appUrl).toBe("https://social.example.test");
    expect(config.encryptionKey).toBe(VALID_HEX_64);
    expect(config.sessionHashSalt).toBe(VALID_SALT);
  });

  test("accepts OIDC auth without AUTH_PASSWORD_HASH", () => {
    const config = validateDockerStartupConfig({
      ENCRYPTION_KEY: VALID_HEX_64,
      YURUCOMMU_SESSION_HASH_SALT: VALID_SALT,
      OIDC_ISSUER_URL: "https://accounts.example.test",
      OIDC_CLIENT_ID: "client-123",
    });
    expect(config.port).toBe(3000);
  });

  test("rejects missing or malformed ENCRYPTION_KEY", () => {
    expect(() =>
      validateDockerStartupConfig({ ...validBase, ENCRYPTION_KEY: "" }),
    ).toThrow(/ENCRYPTION_KEY/);
    expect(() =>
      validateDockerStartupConfig({
        ...validBase,
        ENCRYPTION_KEY: "replace-with-64-char-lowercase-hex",
      }),
    ).toThrow(/ENCRYPTION_KEY/);
    expect(() =>
      validateDockerStartupConfig({
        ...validBase,
        ENCRYPTION_KEY: "z".repeat(64),
      }),
    ).toThrow(/ENCRYPTION_KEY/);
  });

  test("rejects missing or development YURUCOMMU_SESSION_HASH_SALT", () => {
    expect(() =>
      validateDockerStartupConfig({
        ...validBase,
        YURUCOMMU_SESSION_HASH_SALT: "",
      }),
    ).toThrow(/YURUCOMMU_SESSION_HASH_SALT/);
    expect(() =>
      validateDockerStartupConfig({
        ...validBase,
        YURUCOMMU_SESSION_HASH_SALT: DEV_SESSION_HASH_SALT,
      }),
    ).toThrow(/YURUCOMMU_SESSION_HASH_SALT/);
  });

  test("rejects startup when no auth method is configured", () => {
    expect(() =>
      validateDockerStartupConfig({
        ENCRYPTION_KEY: VALID_HEX_64,
        YURUCOMMU_SESSION_HASH_SALT: VALID_SALT,
      }),
    ).toThrow(/authentication method/);
    expect(() =>
      validateDockerStartupConfig({
        ENCRYPTION_KEY: VALID_HEX_64,
        YURUCOMMU_SESSION_HASH_SALT: VALID_SALT,
        AUTH_PASSWORD_HASH: "   ",
      }),
    ).toThrow(/authentication method/);
  });

  test("rejects invalid PORT and APP_URL", () => {
    expect(() =>
      validateDockerStartupConfig({ ...validBase, PORT: "99999" }),
    ).toThrow(/PORT/);
    expect(() =>
      validateDockerStartupConfig({
        ...validBase,
        APP_URL: "ftp://example.test",
      }),
    ).toThrow(/APP_URL/);
  });
});

describe("createSafeStaticAssets", () => {
  test("serves files with nosniff, blocks traversal/symlink escapes, and avoids EISDIR", async () => {
    const root = await makeTempDir("yurucommu-assets-");
    const distDir = path.join(root, "dist");
    const outsideFile = path.join(root, "secret.txt");
    await mkdir(path.join(distDir, "assets"), { recursive: true });
    await writeFile(
      path.join(distDir, "index.html"),
      "<!doctype html><html></html>",
    );
    await writeFile(path.join(distDir, "assets", "app.js"), "console.log(1);");
    await writeFile(outsideFile, "top-secret");
    await symlink(outsideFile, path.join(distDir, "escaped.txt"));

    const assets = createSafeStaticAssets(distDir);

    const rootRes = await assets.fetch(new Request("http://localhost/"));
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get("content-type")).toBe(
      "text/html; charset=utf-8",
    );
    expect(rootRes.headers.get("cache-control")).toBe("no-cache");
    expect(rootRes.headers.get("x-content-type-options")).toBe("nosniff");

    const jsRes = await assets.fetch(
      new Request("http://localhost/assets/app.js"),
    );
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(jsRes.headers.get("x-content-type-options")).toBe("nosniff");

    const dirRes = await assets.fetch(
      new Request("http://localhost/assets", {
        headers: { accept: "*/*" },
      }),
    );
    expect(dirRes.status).toBe(404);
    expect(dirRes.headers.get("x-content-type-options")).toBe("nosniff");

    const symlinkRes = await assets.fetch(
      new Request("http://localhost/escaped.txt"),
    );
    expect(symlinkRes.status).toBe(404);

    const encodedTraversalRes = await assets.fetch(
      new Request("http://localhost/%2e%2e/secret.txt"),
    );
    expect(encodedTraversalRes.status).toBe(404);

    const spaRes = await assets.fetch(
      new Request("http://localhost/timeline", {
        headers: { accept: "text/html" },
      }),
    );
    expect(spaRes.status).toBe(200);
    expect(await spaRes.text()).toContain("<!doctype html>");

    const postRes = await assets.fetch(
      new Request("http://localhost/", { method: "POST" }),
    );
    expect(postRes.status).toBe(405);
  });
});

describe("createSafeLocalStorage", () => {
  test("round-trips objects atomically and blocks traversal, symlinks, and directory targets", async () => {
    const root = await makeTempDir("yurucommu-storage-");
    const storageDir = path.join(root, "storage");
    const outsideDir = path.join(root, "outside");
    await mkdir(storageDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(path.join(outsideDir, "secret.txt"), "nope");
    await symlink(outsideDir, path.join(storageDir, "escape"));

    const storage = await createSafeLocalStorage(storageDir);
    await storage.put("media/hello.txt", "hello world", {
      contentType: "text/plain",
    });

    const obj = await storage.get("media/hello.txt");
    expect(obj).not.toBeNull();
    expect(obj?.contentType).toBe("text/plain");
    expect(obj?.byteLength).toBe(11);
    expect(obj?.httpEtag).toMatch(/^"[0-9a-f]{64}"$/);
    expect(await new Response(obj?.body).text()).toBe("hello world");

    // Directory target returns null rather than throwing EISDIR.
    expect(await storage.get("media")).toBeNull();

    // Traversal and symlink escapes are rejected.
    await expect(storage.get("../outside/secret.txt")).rejects.toThrow();
    await expect(storage.put("../outside/pwn.txt", "x")).rejects.toThrow();
    await expect(storage.get("escape/secret.txt")).rejects.toThrow();
    await expect(storage.put("escape/pwn.txt", "x")).rejects.toThrow();

    await storage.delete("media/hello.txt");
    expect(await storage.get("media/hello.txt")).toBeNull();
  });
});

describe("Yurucommu Docker app policy, identity, and migrations", () => {
  test("serves canonical Yurucommu wire identity, Permissions-Policy, nosniff, and /readyz", async () => {
    const root = await makeTempDir("yurucommu-app-");
    const distDir = path.join(root, "dist");
    const storageDir = path.join(root, "storage");
    const dbPath = path.join(root, "test.db");
    const migrationsDir = path.resolve(
      import.meta.dir,
      "../../node_modules/@takosjp/yurucommu-core/migrations",
    );
    await mkdir(distDir, { recursive: true });
    await writeFile(
      path.join(distDir, "index.html"),
      "<!doctype html><html><body>yurucommu</body></html>",
    );

    const appliedFirst = await runMigrations(dbPath, migrationsDir);
    expect(appliedFirst.length).toBeGreaterThan(0);
    const appliedSecond = await runMigrations(dbPath, migrationsDir);
    expect(appliedSecond).toEqual([]);

    const app = createYurucommuDockerApp();
    const env = {
      DB_INSTANCE: await getDbSQLite(dbPath),
      MEDIA: await createSafeLocalStorage(storageDir),
      KV: createMemoryKvStore(),
      ASSETS: createSafeStaticAssets(distDir),
      APP_URL: "https://social.example.test",
      ENCRYPTION_KEY: VALID_HEX_64,
      YURUCOMMU_SESSION_HASH_SALT: VALID_SALT,
      AUTH_PASSWORD_HASH: "bootstrap-secret-value",
    } as Env;

    const ctx: DockerExecutionContext = {
      waitUntil() {},
      passThroughOnException() {},
      props: {},
    };

    const readyRes = await app.fetch(
      new Request("https://social.example.test/readyz"),
      env,
      ctx,
    );
    expect(readyRes.status).toBe(200);
    expect(await readyRes.json()).toMatchObject({ status: "ok" });

    for (const wellKnownPath of [
      "/.well-known/yurucommu",
      "/.well-known/social-server",
    ]) {
      const discoveryRes = await app.fetch(
        new Request(`https://social.example.test${wellKnownPath}`),
        env,
        ctx,
      );
      expect(discoveryRes.status).toBe(200);
      const discovery = (await discoveryRes.json()) as {
        product: string;
        name: string;
        server: { id: string; name: string };
        clients: Array<{ id: string }>;
      };
      expect(discovery.product).toBe(PRODUCT_WIRE_IDENTITY.product);
      expect(discovery.name).toBe(PRODUCT_WIRE_IDENTITY.name);
      expect(discovery.server.id).toBe(PRODUCT_WIRE_IDENTITY.serverId);
      expect(discovery.clients.map((client) => client.id)).toContain(
        "yurucommu",
      );
    }

    const htmlRes = await app.fetch(
      new Request("https://social.example.test/", {
        headers: { accept: "text/html" },
      }),
      env,
      ctx,
    );
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("permissions-policy")).toBe(
      "camera=(self), microphone=(), geolocation=()",
    );
    expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");
  });

  test("subprocess refuses to start without required secrets and auth", async () => {
    const proc = Bun.spawn(
      ["bun", path.resolve(import.meta.dir, "server.ts")],
      {
        env: { PATH: process.env.PATH ?? "" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const exitCode = await proc.exited;
    const stderr = await new Response(proc.stderr).text();
    expect(exitCode).toBe(1);
    expect(stderr).toContain("ENCRYPTION_KEY");
    expect(stderr).toContain("YURUCOMMU_SESSION_HASH_SALT");
    expect(stderr).toContain("authentication method");
  });
});
