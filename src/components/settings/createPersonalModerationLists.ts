import { createSignal } from "solid-js";
import {
  fetchBlockedUsers,
  fetchMutedUsers,
  unblockUser,
  unmuteUser,
} from "../../lib/api.ts";
import type { Actor } from "../../types/index.ts";

export interface PersonalModerationListOptions {
  fetchUsers: () => Promise<Actor[]>;
  removeUser: (userApId: string) => Promise<unknown>;
  loadError: string;
  removeError: string;
}

interface PersonalModerationFailureHandlers {
  onLoadFailure: () => void;
  onRemoveFailure: () => void;
}

export function createPersonalModerationList({
  fetchUsers,
  removeUser,
  loadError,
  removeError,
  onLoadFailure,
  onRemoveFailure,
}: PersonalModerationListOptions & PersonalModerationFailureHandlers) {
  const [users, setUsers] = createSignal<Actor[]>([]);
  const [loading, setLoading] = createSignal(false);
  const [loadFailed, setLoadFailed] = createSignal(false);
  const [pendingIds, setPendingIds] = createSignal<ReadonlySet<string>>(
    new Set(),
  );
  let refreshSeq = 0;

  const refresh = () => {
    const seq = ++refreshSeq;
    setLoadFailed(false);
    if (users().length === 0) setLoading(true);
    return fetchUsers()
      .then((nextUsers) => {
        if (seq !== refreshSeq) return;
        setUsers(nextUsers);
        setLoadFailed(false);
      })
      .catch((error) => {
        if (seq !== refreshSeq) return;
        console.error(loadError, error);
        setLoadFailed(true);
        onLoadFailure();
      })
      .finally(() => {
        if (seq === refreshSeq) setLoading(false);
      });
  };

  const remove = async (userApId: string) => {
    if (pendingIds().has(userApId)) return;
    setPendingIds((previous) => new Set(previous).add(userApId));
    try {
      await removeUser(userApId);
      // Invalidate any in-flight refresh that started before this removal so it
      // cannot reintroduce the removed user.
      refreshSeq += 1;
      setUsers((previous) => previous.filter((u) => u.ap_id !== userApId));
    } catch (error) {
      console.error(removeError, error);
      onRemoveFailure();
    } finally {
      setPendingIds((previous) => {
        const next = new Set(previous);
        next.delete(userApId);
        return next;
      });
    }
  };

  return { users, loading, loadFailed, pendingIds, refresh, remove };
}

export function createPersonalModerationLists({
  onLoadFailure,
  onRemoveFailure,
}: PersonalModerationFailureHandlers) {
  // Each list retains its own rows and loading flag across section changes.
  return {
    blocked: createPersonalModerationList({
      fetchUsers: fetchBlockedUsers,
      removeUser: unblockUser,
      loadError: "Failed to load blocked users:",
      removeError: "Failed to unblock:",
      onLoadFailure,
      onRemoveFailure,
    }),
    muted: createPersonalModerationList({
      fetchUsers: fetchMutedUsers,
      removeUser: unmuteUser,
      loadError: "Failed to load muted users:",
      removeError: "Failed to unmute:",
      onLoadFailure,
      onRemoveFailure,
    }),
  };
}
