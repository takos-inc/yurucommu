import { afterEach, expect, test } from "bun:test";
import { createEffect, createRoot, createSignal } from "solid-js";
import type { DMContact } from "../lib/api.ts";
import { createDMContactSelection } from "./createDMContactSelection.ts";

const originalFetch = globalThis.fetch;
const originalError = console.error;
let dispose = () => {};
afterEach(() => {
  dispose();
  globalThis.fetch = originalFetch;
  console.error = originalError;
});

const contact = (name: string): DMContact => ({
  type: "user",
  ap_id: `https://remote.test/users/${name}`,
  username: `${name}@remote.test`,
  preferred_username: name,
  name,
  icon_url: null,
  last_message: null,
  last_message_at: null,
});

/** Each lookup stays pending until the test answers it. */
function harness(open: DMContact) {
  const lookups: { apId: string; answer: (response: Response) => void }[] = [];
  globalThis.fetch = ((input) => {
    const { pathname } = new URL(String(input), "https://app.test");
    const apId = decodeURIComponent(pathname.split("/").at(-1)!);
    return new Promise<Response>((answer) => lookups.push({ apId, answer }));
  }) as typeof fetch;
  const [id, setId] = createSignal<string | undefined>(open.ap_id);
  const [contacts, setContacts] = createSignal<DMContact[]>([]);
  const activations: (string | null)[] = [];
  const selection = createRoot((release) => {
    dispose = release;
    const owner = createDMContactSelection();
    const route = owner.bindRoute({
      searchParams: {
        get c() {
          return id();
        },
      },
      params: {},
      contacts,
      communities: () => [],
      loading: () => false,
    });
    route.observeRoute();
    // The chat panel reloads its history on every new selection.
    createEffect(() => {
      activations.push(owner.selectedContact()?.ap_id ?? null);
    });
    return { ...owner, ...route };
  });
  const answer = async (index: number, response: Response) => {
    lookups[index].answer(response);
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return {
    selection,
    setId,
    refreshList: (rows: DMContact[] = []) => setContacts([...rows]),
    lookups,
    answer,
    activations,
  };
}

const found = (value: DMContact) => Response.json({ contact: value });

test("a list refresh neither looks up nor reselects the open contact", async () => {
  const alice = contact("alice");
  const h = harness(alice);
  await h.answer(0, found(alice));
  const opened = h.selection.selectedContact();
  expect(opened?.ap_id).toBe(alice.ap_id);
  h.refreshList();
  h.refreshList([contact("someone-else")]);
  expect(h.lookups).toHaveLength(1);
  expect(h.selection.selectedContact()).toBe(opened);
  expect(h.activations).toEqual([null, alice.ap_id]);
});

test("overlapping lookups for one contact select it once", async () => {
  const alice = contact("alice");
  const h = harness(alice);
  h.refreshList();
  expect(h.lookups).toHaveLength(2);
  await h.answer(0, found(alice));
  await h.answer(1, found(alice));
  expect(h.activations).toEqual([null, alice.ap_id]);
});

test("a late failed lookup does not close the conversation another lookup opened", async () => {
  console.error = () => {};
  const alice = contact("alice");
  const h = harness(alice);
  h.refreshList();
  await h.answer(0, found(alice));
  await h.answer(1, Response.json({ error: "down" }, { status: 503 }));
  expect(h.selection.selectedContact()?.ap_id).toBe(alice.ap_id);
  expect(h.selection.showDeepLinkState()).toBe(false);
});

test("a different contact and a return to the open one stay correct", async () => {
  const alice = contact("alice");
  const bob = contact("bob");
  const h = harness(alice);
  await h.answer(0, found(alice));
  h.setId(bob.ap_id);
  h.setId(alice.ap_id);
  await h.answer(1, found(bob));
  expect(h.selection.selectedContact()?.ap_id).toBe(alice.ap_id);
  expect(h.selection.resolving()).toBe(false);
  h.setId(bob.ap_id);
  await h.answer(2, found(bob));
  expect(h.selection.selectedContact()?.ap_id).toBe(bob.ap_id);
});

test("an unknown contact still ends in the not-found state", async () => {
  console.error = () => {};
  const h = harness(contact("nobody"));
  await h.answer(0, Response.json({ error: "not_found" }, { status: 404 }));
  expect(h.selection.selectedContact()).toBeNull();
  expect(h.selection.showDeepLinkState()).toBe(true);
});
