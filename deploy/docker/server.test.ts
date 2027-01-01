import { Database as BunSqliteDatabase } from "bun:sqlite";
import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  getDbSQLite,
  YurucommuRetentionError,
  type Env,
} from "@takosjp/yurucommu-core/server";
import { PRODUCT_WIRE_IDENTITY } from "../../src/product-identity.ts";
import {
  applyYurucommuResponsePolicy,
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
  normalizeValidIp,
  runMigrations,
  sanitizeProxyClientIpRequest,
  startRetentionSchedule,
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
    ).rejects.toThrow("KV value exceeds the value size limit");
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

  test("lists the stored keys below a prefix and nothing else", async () => {
    const root = await makeTempDir("yurucommu-storage-list-");
    const storageDir = path.join(root, "storage");
    const outsideDir = path.join(root, "outside");
    const storage = await createSafeLocalStorage(storageDir);
    const put = (key: string, contentType?: string) =>
      storage.put(key, key, { contentType });
    const list = (prefix: string, limit = 100) => storage.list!(prefix, limit);

    await put("hosted/a/demo/index.html", "text/html");
    await put("hosted/a/demo/assets/app.js", "text/javascript");
    await put("hosted/a/demo/plain");
    await put("hosted/a/other.meta.json/index.html", "text/html");
    await put("hosted/ab/demo/index.html", "text/html");
    await put("hosted/note.txt", "text/plain");
    await put("uploads/hosted/a/photo.png", "image/png");
    const ofA = [
      "hosted/a/demo/assets/app.js",
      "hosted/a/demo/index.html",
      "hosted/a/demo/plain",
      "hosted/a/other.meta.json/index.html",
    ];
    const all = [
      ...ofA,
      "hosted/ab/demo/index.html",
      "hosted/note.txt",
      "uploads/hosted/a/photo.png",
    ];

    // Links and other entries that are not files of this storage.
    await mkdir(outsideDir, { recursive: true });
    await writeFile(path.join(outsideDir, "secret.txt"), "nope");
    await symlink(outsideDir, path.join(storageDir, "hosted/a/linked"));
    await symlink(
      path.join(outsideDir, "secret.txt"),
      path.join(storageDir, "hosted/a/demo/linked.txt"),
    );
    await symlink(storageDir, path.join(storageDir, "hosted/a/loop"));
    await writeFile(path.join(storageDir, "hosted/a/demo/back\\slash"), "x");

    expect(await list("hosted/a/")).toEqual({ keys: ofA, complete: true });
    expect(await list("hosted/a/other.meta.json/")).toEqual({
      keys: ofA.slice(3),
      complete: true,
    });
    // A prefix is a plain string: it may end in the middle of a name.
    expect((await list("hosted/a")).keys).toEqual(all.slice(0, 5));
    expect((await list("")).keys).toEqual(all);

    expect(await list("hosted/a/", 4)).toEqual({ keys: ofA, complete: true });
    expect(await list("hosted/a/", 3)).toEqual({
      keys: ofA.slice(0, 3),
      complete: false,
    });
    for (const nothing of ["hosted/b/", "missing/x/", "hosted/a/demo/zz"]) {
      expect(await list(nothing)).toEqual({ keys: [], complete: true });
    }

    // A prefix cannot lead out of the storage.
    for (const invalid of [
      "/",
      "../outside/",
      "hosted/../../outside/",
      "hosted/./a/",
      "hosted//a/",
      "hosted\\a/",
      "hosted/a/linked/",
      "hosted/a/loop/hosted/",
    ]) {
      await expect(list(invalid), invalid).rejects.toThrow();
    }
  });

  test("everything that list returns can be deleted, page by page", async () => {
    const root = await makeTempDir("yurucommu-storage-purge-");
    const storageDir = path.join(root, "storage");
    const storage = await createSafeLocalStorage(storageDir);
    for (let i = 0; i < 5; i += 1) {
      await storage.put(`hosted/a/demo/${i}.html`, "x", {
        contentType: "text/html",
      });
    }
    await storage.put("hosted/ab/demo/index.html", "kept", {
      contentType: "text/html",
    });
    // What a put leaves behind when the process stops in the middle of it.
    for (const name of ["index.html", "index.html.meta.json"]) {
      const copy = `hosted/a/demo/${name}.${crypto.randomUUID()}.tmp`;
      await writeFile(path.join(storageDir, copy), "private text");
    }

    const sizes: number[] = [];
    for (let complete = false; !complete;) {
      const page = await storage.list!("hosted/a/", 4);
      sizes.push(page.keys.length);
      await storage.delete(page.keys);
      complete = page.complete;
    }
    expect(sizes).toEqual([4, 3]);
    expect(await readdir(path.join(storageDir, "hosted/a/demo"))).toEqual([]);
    const kept = await storage.get("hosted/ab/demo/index.html");
    expect(kept?.contentType).toBe("text/html");
    expect(await new Response(kept?.body).text()).toBe("kept");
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

describe("createMemoryKvStore (bounded LRU, byte cap, and active expiry sweep)", () => {
  test("reclaims expired entries on write-time sweep without reading them and preserves live entries", async () => {
    let clockMs = 1_000_000;
    const kv = createMemoryKvStore({
      maxEntries: 5,
      maxTotalBytes: 4096,
      sweepIntervalMs: 0,
      nowMs: () => clockMs,
    });

    await kv.put("expired-1", "v1", { expirationTtl: 10 });
    await kv.put("expired-2", "v2", { expirationTtl: 10 });
    await kv.put("live-1", "v3", { expirationTtl: 300 });

    // Advance past short TTL without ever calling get() on expired keys.
    clockMs += 20_000;

    await kv.put("live-2", "v4", { expirationTtl: 300 });
    await kv.put("live-3", "v5", { expirationTtl: 300 });
    await kv.put("live-4", "v6", { expirationTtl: 300 });
    await kv.put("live-5", "v7", { expirationTtl: 300 });

    // Expired entries were swept so all 5 live entries fit within maxEntries=5.
    const listed = await kv.list();
    expect(listed.keys.map((entry) => entry.name)).toEqual([
      "live-1",
      "live-2",
      "live-3",
      "live-4",
      "live-5",
    ]);
    expect(await kv.get("live-1")).toBe("v3");
    expect(await kv.get("expired-1")).toBeNull();
  });

  test("reclaims expired entries via periodic timer sweep without further reads or writes", async () => {
    let clockMs = 1_000_000;
    const kv = createMemoryKvStore({
      maxEntries: 10,
      sweepIntervalMs: 15,
      nowMs: () => clockMs,
    });

    await kv.put("ephemeral", "payload", { expirationTtl: 1 });
    clockMs += 5_000;
    await Bun.sleep(45);

    expect(await kv.get("ephemeral")).toBeNull();
    expect((await kv.list()).keys).toEqual([]);
  });

  test("enforces maxEntries with LRU eviction and refreshes recency on get()", async () => {
    const kv = createMemoryKvStore({
      maxEntries: 3,
      maxTotalBytes: 10_000,
      sweepIntervalMs: 0,
      evictLiveOnLimit: true,
    });

    await kv.put("k1", "1");
    await kv.put("k2", "2");
    await kv.put("k3", "3");
    // Touch k1 so k2 becomes the least-recently-used key.
    expect(await kv.get("k1")).toBe("1");
    await kv.put("k4", "4");

    expect(await kv.get("k2")).toBeNull();
    expect(await kv.get("k1")).toBe("1");
    expect(await kv.get("k3")).toBe("3");
    expect(await kv.get("k4")).toBe("4");
  });

  test("enforces maxTotalBytes and rejects oversized keys, values, and streams", async () => {
    const kv = createMemoryKvStore({
      maxEntries: 100,
      maxTotalBytes: 64,
      maxKeyBytes: 16,
      maxValueBytes: 32,
      sweepIntervalMs: 0,
      evictLiveOnLimit: true,
    });

    await kv.put("a", "x".repeat(25)); // 26 bytes
    await kv.put("b", "y".repeat(25)); // 52 bytes total
    await kv.put("c", "z".repeat(25)); // exceeds 64 -> evicts "a"

    expect(await kv.get("a")).toBeNull();
    expect(await kv.get("b")).toBe("y".repeat(25));
    expect(await kv.get("c")).toBe("z".repeat(25));

    await expect(kv.put("k".repeat(17), "ok")).rejects.toThrow(/KV key/);
    await expect(kv.put("ok", "v".repeat(33))).rejects.toThrow(/KV value/);
    const oversizedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(20));
        controller.enqueue(new Uint8Array(20));
        controller.close();
      },
    });
    await expect(kv.put("stream", oversizedStream)).rejects.toThrow(/KV value/);
  });
});

describe("Docker reverse-proxy IP sanitization and /hosted/* security policy", () => {
  test("sanitizeProxyClientIpRequest strips spoofed leftmost XFF and enforces proxy trust modes", () => {
    expect(normalizeValidIp("::ffff:203.0.113.5")).toBe("203.0.113.5");
    expect(normalizeValidIp("2001:DB8::1")).toBe("2001:db8::1");
    expect(normalizeValidIp("a:".repeat(100))).toBeNull();

    // Direct mode (TAKOS_TRUST_PROXY=false): strip all proxy IP headers.
    const directReq = sanitizeProxyClientIpRequest(
      new Request("https://social.example.test/api/auth/login", {
        headers: {
          "x-forwarded-for": "198.51.100.1, 203.0.113.5",
          "x-real-ip": "198.51.100.2",
          "cf-connecting-ip": "198.51.100.3",
        },
      }),
      "false",
    );
    expect(directReq.headers.get("x-forwarded-for")).toBeNull();
    expect(directReq.headers.get("x-real-ip")).toBeNull();
    expect(directReq.headers.get("cf-connecting-ip")).toBeNull();

    // Single-hop proxy mode (true/generic/xff): extract rightmost hop only.
    for (const mode of ["true", "1", "generic", "xff"]) {
      const proxied = sanitizeProxyClientIpRequest(
        new Request("https://social.example.test/api/auth/login", {
          headers: {
            "x-forwarded-for": "198.51.100.9, 10.0.0.1, 203.0.113.42",
            "x-real-ip": "198.51.100.88",
            "cf-connecting-ip": "198.51.100.99",
          },
        }),
        mode,
      );
      expect(proxied.headers.get("x-forwarded-for"), mode).toBe("203.0.113.42");
      expect(proxied.headers.get("x-real-ip"), mode).toBeNull();
      expect(proxied.headers.get("cf-connecting-ip"), mode).toBeNull();
    }

    // Malformed rightmost XFF fails closed instead of falling back to spoofed leftmost IP.
    const badRightmost = sanitizeProxyClientIpRequest(
      new Request("https://social.example.test/api/auth/login", {
        headers: {
          "x-forwarded-for": `198.51.100.9, ${"a:".repeat(80)}`,
        },
      }),
      "true",
    );
    expect(badRightmost.headers.get("x-forwarded-for")).toBeNull();

    // Absent XFF falls back to validated X-Real-IP.
    const realIpOnly = sanitizeProxyClientIpRequest(
      new Request("https://social.example.test/api/auth/login", {
        headers: { "x-real-ip": "::ffff:203.0.113.77" },
      }),
      "true",
    );
    expect(realIpOnly.headers.get("x-forwarded-for")).toBe("203.0.113.77");

    // Cloudflare mode trusts ONLY CF-Connecting-IP and strips XFF/X-Real-IP.
    const cfReq = sanitizeProxyClientIpRequest(
      new Request("https://social.example.test/api/auth/login", {
        headers: {
          "cf-connecting-ip": "203.0.113.55",
          "x-forwarded-for": "198.51.100.1, 10.0.0.2",
          "x-real-ip": "198.51.100.2",
        },
      }),
      "cf",
    );
    expect(cfReq.headers.get("cf-connecting-ip")).toBe("203.0.113.55");
    expect(cfReq.headers.get("x-forwarded-for")).toBeNull();
    expect(cfReq.headers.get("x-real-ip")).toBeNull();

    const cfMissing = sanitizeProxyClientIpRequest(
      new Request("https://social.example.test/api/auth/login", {
        headers: { "x-forwarded-for": "198.51.100.1" },
      }),
      "cf",
    );
    expect(cfMissing.headers.get("cf-connecting-ip")).toBeNull();
    expect(cfMissing.headers.get("x-forwarded-for")).toBeNull();
  });

  test("blocks leftmost XFF login lockout bypass and enforces /hosted/* CSP and Permissions-Policy end-to-end", async () => {
    const root = await makeTempDir("yurucommu-sec-app-");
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
    await runMigrations(dbPath, migrationsDir);

    const media = await createSafeLocalStorage(storageDir);
    await media.put(
      "hosted/sub1/demo/index.html",
      "<!doctype html><html><body>hosted</body></html>",
      { contentType: "text/html; charset=utf-8" },
    );
    await media.put(
      "hosted/sub1/demo/exploit.xml",
      '<?xml version="1.0"?><x xmlns="http://www.w3.org/1999/xhtml"><script src="app.js"/></x>',
      { contentType: "application/xml" },
    );
    await media.put("hosted/sub1/demo/feed.xml", "<feed/>", {
      contentType: "text/xml; charset=utf-8",
    });
    await media.put("hosted/sub1/demo/app.js", "console.log(1);", {
      contentType: "application/javascript; charset=utf-8",
    });

    const app = createYurucommuDockerApp();
    const env = {
      DB_INSTANCE: await getDbSQLite(dbPath),
      MEDIA: media,
      KV: createMemoryKvStore({ sweepIntervalMs: 0 }),
      ASSETS: createSafeStaticAssets(distDir),
      APP_URL: "https://social.example.test",
      ENCRYPTION_KEY: VALID_HEX_64,
      YURUCOMMU_SESSION_HASH_SALT: VALID_SALT,
      AUTH_PASSWORD_HASH: "bootstrap-secret-value",
      TAKOS_TRUST_PROXY: "true",
    } as Env;

    const ctx: DockerExecutionContext = {
      waitUntil() {},
      passThroughOnException() {},
      props: { socketIp: "::ffff:127.0.0.1" },
    };

    // 1. Hosted responses preserve restrictive Permissions-Policy and ALWAYS
    //    enforce a sandboxed CSP without allow-same-origin, including XML.
    const expectedHostedPermissions =
      "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), display-capture=()";

    const hostedHtml = await app.fetch(
      new Request("https://social.example.test/hosted/sub1/demo/index.html"),
      env,
      ctx,
    );
    expect(hostedHtml.status).toBe(200);
    expect(hostedHtml.headers.get("permissions-policy")).toBe(
      expectedHostedPermissions,
    );
    const hostedHtmlCsp =
      hostedHtml.headers.get("content-security-policy") ?? "";
    expect(hostedHtmlCsp).toContain("sandbox allow-scripts allow-downloads");
    expect(hostedHtmlCsp).not.toContain("allow-same-origin");

    for (const hostedPath of [
      "/hosted/sub1/demo/exploit.xml",
      "/hosted/sub1/demo/feed.xml",
      "/hosted/sub1/demo/app.js",
    ]) {
      const res = await app.fetch(
        new Request(`https://social.example.test${hostedPath}`),
        env,
        ctx,
      );
      expect(res.status, hostedPath).toBe(200);
      expect(res.headers.get("permissions-policy"), hostedPath).toBe(
        expectedHostedPermissions,
      );
      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp, hostedPath).toMatch(/(?:^|;\s*)sandbox(?:\s|;|$)/iu);
      expect(csp, hostedPath).not.toContain("allow-same-origin");
      expect(csp, hostedPath).not.toContain("cloudflareinsights.com");
      expect(res.headers.get("x-content-type-options"), hostedPath).toBe(
        "nosniff",
      );
    }

    // 2. Direct helper call with an already-restrictive Permissions-Policy does
    //    not widen it even without a Request argument.
    const preserved = applyYurucommuResponsePolicy(
      new Response("ok", {
        headers: { "Permissions-Policy": expectedHostedPermissions },
      }),
    );
    expect(preserved.headers.get("permissions-policy")).toBe(
      expectedHostedPermissions,
    );

    // 3. Rotating client-spoofed leftmost X-Forwarded-For behind an appending
    //    proxy cannot defeat password login lockout on the real client IP.
    //    LOGIN_LOCKOUT_CONFIG locks on the 5th failed attempt.
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const res = await app.fetch(
        new Request("https://social.example.test/api/auth/mobile/login", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": `198.51.100.${attempt}, 203.0.113.42`,
            "x-real-ip": `198.51.100.${attempt + 50}`,
          },
          body: JSON.stringify({ password: "wrong-password" }),
        }),
        env,
        ctx,
      );
      expect(res.status, `attempt ${attempt}`).toBe(401);
    }

    for (const attempt of [5, 6]) {
      const lockedRes = await app.fetch(
        new Request("https://social.example.test/api/auth/mobile/login", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": `198.51.100.${attempt + 90}, 203.0.113.42`,
          },
          body: JSON.stringify({ password: "wrong-password" }),
        }),
        env,
        ctx,
      );
      expect(lockedRes.status, `locked attempt ${attempt}`).toBe(429);
    }

    // Positive control: a different real client IP is NOT locked out.
    const otherClientRes = await app.fetch(
      new Request("https://social.example.test/api/auth/mobile/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "198.51.100.1, 203.0.113.99",
        },
        body: JSON.stringify({ password: "wrong-password" }),
      }),
      env,
      ctx,
    );
    expect(otherClientRes.status).toBe(401);
  });
});

describe("scheduled retention", () => {
  test("runs at start and every hour, one pass at a time, survives a failed step and stops", async () => {
    jest.useFakeTimers({ now: Date.parse("2027-01-01T10:20:00.000Z") });
    const logged = spyOn(console, "error").mockImplementation(() => {});
    const settle = async () => {
      for (let step = 0; step < 10; step += 1) await Promise.resolve();
    };
    const passes: PromiseWithResolvers<void>[] = [];
    let stop = () => {};
    try {
      stop = startRetentionSchedule({} as Env, () => {
        const pass = Promise.withResolvers<void>();
        passes.push(pass);
        return pass.promise;
      });
      expect(passes).toHaveLength(1);

      // 11:00 comes while the first pass still runs.
      jest.advanceTimersByTime(40 * 60_000);
      expect(passes).toHaveLength(1);

      const failure = new YurucommuRetentionError(
        "media_blob_deletion",
        new Error("disk error"),
      );
      passes[0]!.reject(failure);
      await settle();
      expect(logged).toHaveBeenCalledWith(
        "[yurucommu-docker] scheduled retention failed",
        { step: "media_blob_deletion", error: failure },
      );

      jest.advanceTimersByTime(60 * 60_000);
      expect(passes).toHaveLength(2);
      passes[1]!.resolve();
      await settle();

      stop();
      jest.advanceTimersByTime(3 * 60 * 60_000);
      expect(passes).toHaveLength(2);
    } finally {
      stop();
      logged.mockRestore();
      jest.useRealTimers();
    }
  });

  test("the server runs every retention step on its SQLite database and file storage", async () => {
    const root = await makeTempDir("yurucommu-retention-");
    const dbPath = path.join(root, "test.db");
    const storageDir = path.join(root, "storage");
    const distDir = path.join(root, "dist");
    const migrationsDir = path.resolve(
      import.meta.dir,
      "../../node_modules/@takosjp/yurucommu-core/migrations",
    );
    await mkdir(distDir, { recursive: true });
    await mkdir(path.join(storageDir, "uploads"), { recursive: true });
    await runMigrations(dbPath, migrationsDir);

    const origin = "https://social.example.test";
    const owner = `${origin}/ap/users/owner`;
    const old = "2026-01-01T00:00:00.000Z";
    const file = (name: string) => path.join(storageDir, "uploads", name);
    const ids = {
      story: "1".repeat(64),
      staged: "2".repeat(64),
      attempt: "3".repeat(64),
    };
    const db = new BunSqliteDatabase(dbPath);
    db.exec("PRAGMA busy_timeout = 5000");
    const run = (sql: string, ...values: (string | number)[]) =>
      db.prepare(sql).run(...values);
    const addActor = (name: string, deletedAt: string | null = null) => {
      const id = `${origin}/ap/users/${name}`;
      db.prepare(
        `INSERT INTO actors (ap_id, preferred_username, inbox, outbox,
           followers_url, following_url, public_key_pem, private_key_pem,
           deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'private', ?)`,
      ).run(
        id,
        name,
        `${id}/inbox`,
        `${id}/outbox`,
        `${id}/followers`,
        `${id}/following`,
        `${name}-key`,
        deletedAt,
      );
      return id;
    };
    const addAttempt = (id: string) => {
      run(
        "INSERT INTO media_upload_attempts (id, r2_key, uploader_ap_id, public_key_pem, phase) VALUES (?, ?, ?, 'owner-key', 'putting')",
        id,
        `uploads/${id}.jpg`,
        owner,
      );
      run(
        "UPDATE media_upload_attempts SET phase = 'cleanup' WHERE id = ?",
        id,
      );
    };
    const addUpload = (id: string) =>
      run(
        "INSERT INTO media_uploads (id, r2_key, uploader_ap_id, content_type, size) VALUES (?, ?, ?, 'image/jpeg', 1)",
        id,
        `uploads/${id}.jpg`,
        owner,
      );

    for (const id of Object.values(ids))
      await writeFile(file(`${id}.jpg`), "x");
    addActor("owner");

    // An expired story with its picture.
    addUpload(ids.story);
    run(
      "INSERT INTO objects (ap_id, type, attributed_to, attachments_json, end_time) VALUES (?, 'Story', ?, ?, ?)",
      `${origin}/ap/objects/story`,
      owner,
      JSON.stringify({ attachment: { r2_key: `uploads/${ids.story}.jpg` } }),
      old,
    );
    // An upload that no post used within seven days.
    addAttempt(ids.staged);
    addUpload(ids.staged);
    run(
      "INSERT INTO media_upload_lifetimes (r2_key, upload_id, uploader_ap_id, public_key_pem, created_at, expires_at) VALUES (?, ?, ?, 'owner-key', ?, '2026-01-08T00:00:00.000Z')",
      `uploads/${ids.staged}.jpg`,
      ids.staged,
      owner,
      old,
    );
    run("DELETE FROM media_upload_attempts WHERE id = ?", ids.staged);
    // An upload whose request was lost after the file was written.
    addAttempt(ids.attempt);
    // An account that was deleted long ago, and a deletion that was interrupted.
    addActor("former", old);
    const leaving = addActor("leaving");
    run(
      "UPDATE actors SET takos_user_id = 'takos:tsub_leaving' WHERE ap_id = ?",
      leaving,
    );
    const storage = await createSafeLocalStorage(storageDir);
    for (const key of [
      "hosted/tsub_leaving/demo/index.html",
      "hosted/tsub_leaving/demo/assets/app.js",
      "hosted/tsub_leaving2/demo/index.html",
    ]) {
      await storage.put(key, key, { contentType: "text/html" });
    }
    run(
      "INSERT INTO account_deletions (id, root_actor_ap_id, root_public_key_pem, worker_token, lease_expires_at) VALUES ('deletion', ?, 'leaving-key', 'lost', ?)",
      leaving,
      old,
    );
    run(
      "INSERT INTO account_deletion_targets (actor_ap_id, operation_id, public_key_pem, followers_url, delete_activity_ap_id) VALUES (?, 'deletion', 'leaving-key', ?, ?)",
      leaving,
      `${leaving}/followers`,
      `${origin}/ap/activities/delete-leaving`,
    );
    run(
      "INSERT INTO remote_actor_fetch_failures (actor_ap_id, kind, reason, updated_at) VALUES ('https://remote.invalid/users/gone', 'gone', 'fetch_not_ok', ?)",
      old,
    );
    // A private community that still has a follower on another server.
    const group = `${origin}/ap/groups/private`;
    run(
      "INSERT INTO communities (ap_id, preferred_username, name, inbox, outbox, followers_url, visibility, public_key_pem, private_key_pem, created_by) VALUES (?, 'private', 'Private', ?, ?, ?, 'private', 'key', 'key', ?)",
      group,
      `${group}/inbox`,
      `${group}/outbox`,
      `${group}/followers`,
      owner,
    );
    run(
      "INSERT INTO follows (follower_ap_id, following_ap_id, status, activity_ap_id) VALUES ('https://remote.invalid/users/member', ?, 'accepted', 'https://remote.invalid/follows/1')",
      group,
    );
    // Work whose queue message was lost in an earlier process.
    const activity = `${origin}/ap/activities/post`;
    run(
      "INSERT INTO activities (ap_id, type, actor_ap_id, raw_json, direction) VALUES (?, 'Create', ?, '{}', 'outbound')",
      activity,
      owner,
    );
    run(
      "INSERT INTO delivery_fanouts (id, activity_ap_id, kind, target_ap_id, created_at, updated_at) VALUES ('fanout', ?, 'followers', ?, ?, ?)",
      activity,
      owner,
      old,
      old,
    );
    run(
      "INSERT INTO delivery_queue (id, activity_ap_id, inbox_url, next_attempt_at, created_at) VALUES ('endpoint', ?, 'https://remote.invalid/inbox', ?, ?)",
      activity,
      old,
      old,
    );
    run(
      "INSERT INTO delivery_resolutions (id, activity_ap_id, recipient_actor_ap_id, next_attempt_at, created_at, updated_at) VALUES ('resolution', ?, 'https://remote.invalid/users/friend', ?, ?, ?)",
      activity,
      old,
      old,
      old,
    );
    run(
      "INSERT INTO notification_pushers (id, actor_ap_id, product, app_id, pushkey, pushkey_hash, gateway_url) VALUES ('pusher', ?, 'yurucommu', 'app', 'key', 'hash', 'https://push.invalid/')",
      owner,
    );
    run(
      "INSERT INTO inbox (actor_ap_id, activity_ap_id) VALUES (?, ?)",
      owner,
      activity,
    );

    const probe = Bun.serve({ port: 0, fetch: () => new Response() });
    const port = probe.port;
    await probe.stop(true);
    const server = Bun.spawn(
      [process.execPath, path.resolve(import.meta.dir, "server.ts")],
      {
        env: {
          PATH: process.env.PATH ?? "",
          PORT: String(port),
          APP_URL: origin,
          DATABASE_PATH: dbPath,
          STORAGE_PATH: storageDir,
          ASSETS_PATH: distDir,
          MIGRATIONS_PATH: migrationsDir,
          ENCRYPTION_KEY: VALID_HEX_64,
          YURUCOMMU_SESSION_HASH_SALT: VALID_SALT,
          AUTH_PASSWORD_HASH: "bootstrap-secret-value",
          YURUCOMMU_ENABLE_LOCAL_DELIVERY_QUEUE: "true",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const output = Promise.all([
      new Response(server.stdout).text(),
      new Response(server.stderr).text(),
    ]);
    const count = (sql: string) =>
      (db.prepare(`SELECT count(*) AS n FROM ${sql}`).get() as { n: number }).n;
    const leftWork = () =>
      Object.entries({
        interruptedDeletions: count("account_deletions"),
        stories: count("objects"),
        formerAccounts: count("actors WHERE preferred_username = 'former'"),
        fetchFailures: count("remote_actor_fetch_failures"),
        uploadRecords: count("media_uploads"),
        uploadAttempts: count("media_upload_attempts"),
        fileDeletionJobs: count("media_blob_deletion_jobs"),
        privateCommunityFollows: count("follows"),
        unsentFanouts: count("delivery_fanouts WHERE status = 'pending'"),
        unsentDeliveries: count(
          "delivery_queue WHERE id = 'endpoint' AND status = 'pending'",
        ),
        unsentResolutions: count(
          "delivery_resolutions WHERE id = 'resolution' AND status = 'pending'",
        ),
        unsentPushes: count("notification_push_jobs WHERE status = 'pending'"),
      }).filter(([, left]) => left > 0);
    try {
      const deadline = Date.now() + 20_000;
      while (leftWork().length > 0 && Date.now() < deadline) {
        await Bun.sleep(50);
      }
    } finally {
      server.kill("SIGTERM");
    }
    const exitCode = await server.exited;
    const logs = (await output).join("\n");

    expect(leftWork(), logs).toEqual([]);
    expect(count("activities WHERE type = 'Reject'")).toBe(1);
    for (const id of Object.values(ids)) {
      expect(existsSync(file(`${id}.jpg`))).toBe(false);
    }
    // The apps of the deleted account are gone, and nobody else's.
    expect((await storage.list!("hosted/", 10)).keys).toEqual([
      "hosted/tsub_leaving2/demo/index.html",
    ]);
    expect(logs).not.toContain("scheduled retention failed");
    expect(exitCode).toBe(0);
    db.close();
  }, 30_000);
});
