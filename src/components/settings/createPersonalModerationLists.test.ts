import { describe, expect, test } from "bun:test";
import type { Actor } from "../../types/index.ts";
import { createPersonalModerationList } from "./createPersonalModerationLists.ts";

function makeActor(id: string): Actor {
  return {
    ap_id: `https://example.test/users/${id}`,
    preferred_username: id,
    username: id,
    name: id,
    summary: null,
    icon_url: null,
    header_url: null,
    follower_count: 0,
    following_count: 0,
    post_count: 0,
    is_private: false,
    created_at: "2026-01-01T00:00:00.000Z",
  };
}

describe("createPersonalModerationList", () => {
  test("surfaces loadFailed on fetch error instead of an authoritative empty list, then recovers on retry", async () => {
    let shouldFail = true;
    let loadFailures = 0;
    const alice = makeActor("alice");
    const list = createPersonalModerationList({
      fetchUsers: async () => {
        if (shouldFail) throw new Error("network down");
        return [alice];
      },
      removeUser: async () => undefined,
      loadError: "load failed",
      removeError: "remove failed",
      onLoadFailure: () => {
        loadFailures += 1;
      },
      onRemoveFailure: () => undefined,
    });

    await list.refresh();
    expect(list.loading()).toBe(false);
    expect(list.loadFailed()).toBe(true);
    expect(list.users()).toEqual([]);
    expect(loadFailures).toBe(1);

    shouldFail = false;
    await list.refresh();
    expect(list.loading()).toBe(false);
    expect(list.loadFailed()).toBe(false);
    expect(list.users()).toEqual([alice]);
  });

  test("deduplicates concurrent remove requests and prevents a stale refresh from restoring a removed user", async () => {
    const alice = makeActor("alice");
    const bob = makeActor("bob");
    let resolveStaleRefresh!: (value: Actor[]) => void;
    let resolveRemove!: () => void;
    let removeCalls = 0;
    let fetchCount = 0;

    const list = createPersonalModerationList({
      fetchUsers: () => {
        fetchCount += 1;
        if (fetchCount === 1) return Promise.resolve([alice, bob]);
        return new Promise<Actor[]>((resolve) => {
          resolveStaleRefresh = resolve;
        });
      },
      removeUser: () => {
        removeCalls += 1;
        return new Promise<void>((resolve) => {
          resolveRemove = resolve;
        });
      },
      loadError: "load failed",
      removeError: "remove failed",
      onLoadFailure: () => undefined,
      onRemoveFailure: () => undefined,
    });

    await list.refresh();
    expect(list.users().map((u) => u.ap_id)).toEqual([alice.ap_id, bob.ap_id]);

    const staleRefresh = list.refresh();
    const firstRemove = list.remove(alice.ap_id);
    const duplicateRemove = list.remove(alice.ap_id);
    expect(list.pendingIds().has(alice.ap_id)).toBe(true);
    expect(removeCalls).toBe(1);

    resolveRemove();
    await Promise.all([firstRemove, duplicateRemove]);
    expect(list.pendingIds().has(alice.ap_id)).toBe(false);
    expect(list.users().map((u) => u.ap_id)).toEqual([bob.ap_id]);

    // Resolving the earlier in-flight refresh must not reintroduce alice.
    resolveStaleRefresh([alice, bob]);
    await staleRefresh;
    expect(list.users().map((u) => u.ap_id)).toEqual([bob.ap_id]);
  });
});
