import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { DataSource } from "../contract";
import { LOCALE_STORAGE_KEY } from "@/i18n/config";
import { displayKey } from "@/lib/display";
import { FakeHost, FakeStore, type Call } from "./fake/store";

const SENDING = "evermind:sending:";
const DRAFT = "evermind:draft:";

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 10, 12, 10) });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.doUnmock("@/data/edition");
});

/** A window on this server, with its own modules, and the calls it makes. Several are opened one
 *  after the other, never together. */
async function windowOn(store: FakeStore, locale?: string) {
  vi.resetModules();
  const page = await import("./host");
  const { data } = await import("./index");
  const host = new FakeHost(store, { locale });
  page.useHost(host);
  const calls: { call: Call; key: string }[] = [];
  host.beforeCall = (call, key) => void calls.push({ call, key });
  return { device: (data as DataSource).device, host, calls };
}

/** What the server keeps in the device's root, as a plain object of values. */
async function kept(store: FakeStore): Promise<Record<string, string>> {
  const { value } = await new FakeHost(store).storage.get({ key: "dev/all" });
  const root = value as Record<string, { v: string }>;
  return Object.fromEntries(Object.entries(root).filter(([name]) => name !== "_ops").map(([name, e]) => [name, e.v]));
}

const rootWrites = (calls: { call: Call; key: string }[]) =>
  calls.filter((c) => c.call === "set" && c.key === "dev/all");

const later = (ms: number) => vi.advanceTimersByTimeAsync(ms);

test("a message on its way is written at once", async () => {
  const store = new FakeStore();
  const { device } = await windowOn(store);
  await device.ready;
  device.set(`${SENDING}c1`, "hello");
  await later(0);
  expect(await kept(store)).toEqual({ [`${SENDING}c1`]: "hello" });
});

test("a message on its way written then removed at once leaves nothing behind", async () => {
  const store = new FakeStore();
  const { device } = await windowOn(store);
  await device.ready;
  device.set(`${SENDING}c1`, "hello");
  device.remove(`${SENDING}c1`);
  await later(5_000);
  expect(await kept(store)).toEqual({});
  expect(device.get(`${SENDING}c1`)).toBeNull();
});

/** A window that writes messages, and what the root holds after each of its writes. */
async function writerOn(store: FakeStore) {
  vi.doMock("@/data/edition", () => import("./index"));
  const { device, host } = await windowOn(store);
  await device.ready;
  const drafts = await import("@/lib/drafts");
  const held: Record<string, string>[] = [];
  host.afterCall = async (call, key) => {
    if (call === "set" && key === "dev/all") held.push(await kept(store));
  };
  return { device, drafts, held };
}

/** A box as the page has one. */
function boxOf(typed: string) {
  const box = { shown: typed, read: () => box.shown, write: (text: string) => void (box.shown = text) };
  return box;
}

// Written apart, the draft's own write would leave 800 ms after the other: a page reloaded in between would find in its
// box a message its story holds already, with nothing left to tell that it was sent.
test.each([
  ["in the box open on it", "Hello.", true, null],
  ["with more typed under it", "Hello.\nAnd then?", true, "And then?"],
  ["with no box open", "Hello.", false, null],
  ["with more in the draft and no box open", "Hello.\nAnd then?", false, "And then?"],
] as const)("a message that arrived leaves the root with its draft, in one write: %s", async (_how, typed, open, rest) => {
  const store = new FakeStore();
  const { device, drafts, held } = await writerOn(store);
  drafts.saveDraft("c1", "Hello.");
  await later(1_000);
  const id = drafts.beginSending("c1", "Hello.", "say");
  await later(0);
  expect(await kept(store)).toMatchObject({ [`${DRAFT}c1`]: "Hello.", [`${SENDING}c1`]: expect.any(String) });
  const box = boxOf(typed);
  if (open) drafts.openBox("c1", box);
  if (typed !== "Hello.") drafts.saveDraft("c1", typed);
  held.length = 0;
  expect(drafts.arrived("c1", id)).toBe(true);
  await later(0);
  const left = rest === null ? {} : { [`${DRAFT}c1`]: rest };
  expect(held).toEqual([left]);
  await later(5_000);
  expect(await kept(store)).toEqual(left);
  expect(device.get(`${DRAFT}c1`)).toBe(rest);
  if (open) expect(box.shown).toBe(rest ?? "");
});

test("a message that arrives while it is still being written down leaves with its draft, in the write after", async () => {
  const store = new FakeStore();
  const { drafts, held } = await writerOn(store);
  drafts.saveDraft("c1", "Hello.");
  const id = drafts.beginSending("c1", "Hello.", "say");
  expect(drafts.arrived("c1", id)).toBe(true);
  await later(0);
  expect(held).toEqual([{ [`${DRAFT}c1`]: "Hello.", [`${SENDING}c1`]: expect.any(String) }, {}]);
});

test("a page gone before its message's arrival is written finds both again, and both go once the story is read", async () => {
  const store = new FakeStore();
  const first = await writerOn(store);
  first.drafts.saveDraft("c1", "Hello.");
  const id = first.drafts.beginSending("c1", "Hello.", "say");
  await later(1_000);

  const next = await writerOn(store);
  expect(next.drafts.loadDraft("c1")).toBe("Hello.");
  expect(next.drafts.settleSending("c1", [{ meta: { client_id: id } }])).toBe(true);
  await later(0);
  expect(next.held).toEqual([{}]);
});

test("a draft typed is read back at once, and written once the typing stops", async () => {
  const store = new FakeStore();
  const { device, calls } = await windowOn(store);
  await device.ready;
  // The opening created the root: only what the device writes is counted.
  calls.length = 0;
  device.set(`${DRAFT}c1`, "Once upon");
  expect(device.get(`${DRAFT}c1`)).toBe("Once upon");
  expect(device.keys(DRAFT)).toEqual([`${DRAFT}c1`]);
  await later(799);
  expect(rootWrites(calls)).toHaveLength(0);
  expect(await kept(store)).toEqual({});
  await later(1);
  expect(await kept(store)).toEqual({ [`${DRAFT}c1`]: "Once upon" });
});

test("ten changes in a second make one write", async () => {
  const store = new FakeStore();
  const { device, calls } = await windowOn(store);
  await device.ready;
  // The opening created the root: only what the device writes is counted.
  calls.length = 0;
  for (let i = 1; i <= 10; i++) {
    device.set(`${DRAFT}c1`, "x".repeat(i));
    await later(100);
  }
  await later(2_000);
  expect(rootWrites(calls)).toHaveLength(1);
  expect(await kept(store)).toEqual({ [`${DRAFT}c1`]: "x".repeat(10) });
});

test("hiding the page writes what was waiting", async () => {
  const store = new FakeStore();
  const { device } = await windowOn(store);
  await device.ready;
  const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("document", page);
  device.set(`${DRAFT}c1`, "unfinished");
  await later(100);
  expect(await kept(store)).toEqual({});
  page.visibilityState = "hidden";
  page.dispatchEvent(new Event("visibilitychange"));
  await later(0);
  expect(await kept(store)).toEqual({ [`${DRAFT}c1`]: "unfinished" });
});

test("two windows writing two drafts keep both", async () => {
  const store = new FakeStore();
  const first = await windowOn(store);
  await first.device.ready;
  const heard = vi.fn();
  first.device.onChange(heard);
  const second = await windowOn(store);
  await second.device.ready;
  first.device.set(`${DRAFT}a`, "from the first");
  second.device.set(`${DRAFT}b`, "from the second");
  await later(2_000);
  expect(await kept(store)).toEqual({ [`${DRAFT}a`]: "from the first", [`${DRAFT}b`]: "from the second" });
  expect(heard).not.toHaveBeenCalled();
  // A window opened afterwards finds both.
  const third = await windowOn(store);
  await third.device.ready;
  expect(third.device.keys(DRAFT).sort()).toEqual([`${DRAFT}a`, `${DRAFT}b`]);
});

test("two windows writing their first draft on a fresh store keep both", async () => {
  const store = new FakeStore();
  // Nothing is awaited before the changes: each window opens the store as it writes.
  const first = await windowOn(store);
  first.device.set(`${DRAFT}a`, "from the first");
  const second = await windowOn(store);
  second.device.set(`${DRAFT}b`, "from the second");
  await later(3_000);
  expect(await kept(store)).toEqual({ [`${DRAFT}a`]: "from the first", [`${DRAFT}b`]: "from the second" });
  expect(first.device.get(`${DRAFT}a`)).toBe("from the first");
  expect(second.device.get(`${DRAFT}b`)).toBe("from the second");
});

test("a write that fails is tried again with the next change, and loses nothing in memory", async () => {
  const store = new FakeStore();
  const { device, host } = await windowOn(store);
  await device.ready;
  host.failNext("set", "quota_exceeded");
  device.set(`${DRAFT}a`, "first");
  await later(2_000);
  expect(await kept(store)).toEqual({});
  expect(device.get(`${DRAFT}a`)).toBe("first");
  device.set(`${DRAFT}b`, "second");
  await later(2_000);
  expect(await kept(store)).toEqual({ [`${DRAFT}a`]: "first", [`${DRAFT}b`]: "second" });
});

test("a message set during a write that fails is written without any further change", async () => {
  const store = new FakeStore();
  const { device, host } = await windowOn(store);
  await device.ready;
  host.failNext("set", "quota_exceeded");
  let sent = false;
  host.beforeCall = (call, key) => {
    if (call !== "set" || key !== "dev/all" || sent) return;
    sent = true;
    device.set(`${SENDING}c1`, "hello");
  };
  device.set(`${DRAFT}a`, "first");
  await later(10_000);
  expect(await kept(store)).toEqual({ [`${DRAFT}a`]: "first", [`${SENDING}c1`]: "hello" });
});

test("a window removing a message on its way leaves the newer one another window wrote", async () => {
  const store = new FakeStore();
  const a = await windowOn(store);
  await a.device.ready;
  a.device.set(`${SENDING}c1`, "X");
  await later(0);
  const b = await windowOn(store);
  await b.device.ready;
  expect(b.device.get(`${SENDING}c1`)).toBe("X");
  a.device.remove(`${SENDING}c1`);
  await later(0);
  a.device.set(`${SENDING}c1`, "Y");
  await later(0);
  b.device.remove(`${SENDING}c1`);
  await later(2_000);
  expect(await kept(store)).toEqual({ [`${SENDING}c1`]: "Y" });
});

/** Fills the storage to the byte with a value of another kind; what it gives back makes room. */
async function fill(store: FakeStore): Promise<() => Promise<unknown>> {
  const other = new FakeHost(store);
  await other.storage.set({ key: "x/ballast", value: "b".repeat(5_000) });
  const { items } = await other.storage.list({ prefix: "", limit: 500 });
  store.quota = items.reduce((sum, item) => sum + item.size_bytes, 0);
  return () => other.storage.delete({ key: "x/ballast" });
}

test("a draft the full storage refused is written once room is made, and a reload finds it", async () => {
  const store = new FakeStore();
  const { device } = await windowOn(store);
  await device.ready;
  const makeRoom = await fill(store);
  device.set(`${DRAFT}c1`, "Once upon a time");
  // The send is refused as well: the message is no longer on its way, the draft keeps the words.
  device.set(`${SENDING}c1`, "Once upon a time");
  await later(0);
  device.remove(`${SENDING}c1`);
  await later(2_000);
  expect(await kept(store)).toEqual({});
  // The person deletes something elsewhere, and types nothing more before reloading.
  await makeRoom();
  await later(60_000);
  const reloaded = await windowOn(store);
  await reloaded.device.ready;
  expect(reloaded.device.get(`${DRAFT}c1`)).toBe("Once upon a time");
  expect(reloaded.device.get(`${SENDING}c1`)).toBeNull();
});

test("while the storage stays full a write is tried after 10 s, 30 s, then each minute, and not while the page is hidden", async () => {
  const store = new FakeStore();
  const { device, calls } = await windowOn(store);
  await device.ready;
  const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("document", page);
  const show = (state: "visible" | "hidden") => {
    page.visibilityState = state;
    page.dispatchEvent(new Event("visibilitychange"));
  };
  device.set(`${DRAFT}old`, "an old draft");
  await later(1_000);
  expect(await kept(store)).toEqual({ [`${DRAFT}old`]: "an old draft" });
  const makeRoom = await fill(store);
  calls.length = 0;
  const tries = () => rootWrites(calls).length;

  device.set(`${DRAFT}c1`, "a draft that does not fit");
  await later(800);
  expect(tries()).toBe(1);
  await later(9_999);
  expect(tries()).toBe(1);
  await later(1);
  expect(tries()).toBe(2);
  await later(29_999);
  expect(tries()).toBe(2);
  await later(1);
  expect(tries()).toBe(3);
  await later(59_999);
  expect(tries()).toBe(3);
  await later(1);
  expect(tries()).toBe(4);
  await later(60_000);
  expect(tries()).toBe(5);

  // Clearing a draft is a change like any other: it is refused with the rest, and waits with it.
  device.remove(`${DRAFT}old`);
  await later(800);
  expect(tries()).toBe(6);
  // Hidden, the page writes what waits at once, as it always has, and then stops trying.
  show("hidden");
  await later(0);
  expect(tries()).toBe(7);
  await later(10 * 60_000);
  expect(tries()).toBe(7);
  expect(await kept(store)).toEqual({ [`${DRAFT}old`]: "an old draft" });

  // Shown again, it goes on trying, and what waited lands once there is room.
  show("visible");
  await makeRoom();
  await later(60_000);
  expect(await kept(store)).toEqual({ [`${DRAFT}c1`]: "a draft that does not fit" });
  const landed = tries();
  await later(10 * 60_000);
  expect(tries()).toBe(landed);
});

/** Makes the next write of the root end with no answer: the write itself gets none, and neither
 *  does any of the six tries at reading the root back. `landed` says whether the server took it. */
function noAnswer(host: FakeHost, landed: boolean) {
  host.failNext("set", "transport", { applied: landed });
  for (let i = 0; i < 6; i++) host.failNext("get", "transport");
}

test("a message whose write landed with no answer back is taken out once it is removed", async () => {
  const store = new FakeStore();
  const { device, host, calls } = await windowOn(store);
  await device.ready;
  calls.length = 0;
  noAnswer(host, true);
  device.set(`${SENDING}c1`, "X");
  await later(10_000);
  // The write gave up without knowing, and the server has the message all the same.
  expect(calls.map((c) => `${c.call} ${c.key}`)).toEqual(["set dev/all", ...Array<string>(6).fill("get dev/all")]);
  expect(await kept(store)).toEqual({ [`${SENDING}c1`]: "X" });
  // The message arrived: the page takes it out, and no other device finds it still on its way.
  device.remove(`${SENDING}c1`);
  await later(2_000);
  expect(await kept(store)).toEqual({});
});

test("a write with no answer back that never landed leaves the earlier message to be taken out", async () => {
  const store = new FakeStore();
  const { device, host } = await windowOn(store);
  await device.ready;
  device.set(`${SENDING}c1`, "small");
  await later(0);
  noAnswer(host, false);
  device.set(`${SENDING}c1`, "X");
  await later(10_000);
  expect(await kept(store)).toEqual({ [`${SENDING}c1`]: "small" });
  device.remove(`${SENDING}c1`);
  await later(2_000);
  expect(await kept(store)).toEqual({});
});

test("a window whose write got no answer leaves the newer message another window wrote", async () => {
  const store = new FakeStore();
  const a = await windowOn(store);
  await a.device.ready;
  noAnswer(a.host, true);
  a.device.set(`${SENDING}c1`, "X");
  await later(10_000);
  const b = await windowOn(store);
  await b.device.ready;
  expect(b.device.get(`${SENDING}c1`)).toBe("X");
  b.device.remove(`${SENDING}c1`);
  await later(0);
  b.device.set(`${SENDING}c1`, "Y");
  await later(0);
  a.device.remove(`${SENDING}c1`);
  await later(2_000);
  expect(await kept(store)).toEqual({ [`${SENDING}c1`]: "Y" });
});

test("a message of this window too big to fit leaves what the root held for that name", async () => {
  const store = new FakeStore();
  const { device } = await windowOn(store);
  await device.ready;
  device.set(`${SENDING}c1`, "small");
  await later(0);
  device.set(`${SENDING}c1`, "m".repeat(210_000));
  await later(2_000);
  expect(await kept(store)).toEqual({ [`${SENDING}c1`]: "small" });
  expect(device.get(`${SENDING}c1`)).toBe("m".repeat(210_000));
});

test("the oldest drafts make room when the store is full, never a message on its way", async () => {
  const store = new FakeStore();
  const { device } = await windowOn(store);
  await device.ready;
  for (let i = 1; i <= 4; i++) {
    device.set(`${DRAFT}${i}`, "d".repeat(40_000));
    await later(1_000);
  }
  expect(Object.keys(await kept(store)).sort()).toEqual([1, 2, 3, 4].map((i) => `${DRAFT}${i}`));
  device.set(`${SENDING}c1`, "m".repeat(60_000));
  await later(0);
  const now = await kept(store);
  expect(Object.keys(now).sort()).toEqual([`${DRAFT}2`, `${DRAFT}3`, `${DRAFT}4`, `${SENDING}c1`]);
  // The page still has what it typed.
  expect(device.get(`${DRAFT}1`)).toBe("d".repeat(40_000));
  // A draft goes on being written.
  device.set(`${DRAFT}2`, "again");
  await later(2_000);
  expect((await kept(store))[`${DRAFT}2`]).toBe("again");
  expect((await kept(store))[`${SENDING}c1`]).toBe("m".repeat(60_000));
});

test("a draft that made room is written again only when it changes", async () => {
  const store = new FakeStore();
  const { device } = await windowOn(store);
  await device.ready;
  for (let i = 1; i <= 4; i++) {
    device.set(`${DRAFT}${i}`, "d".repeat(40_000));
    await later(1_000);
  }
  device.set(`${SENDING}c1`, "m".repeat(60_000));
  await later(0);
  expect(Object.keys(await kept(store)).sort()).toEqual([`${DRAFT}2`, `${DRAFT}3`, `${DRAFT}4`, `${SENDING}c1`]);
  // The message leaves, and there is room again: nothing brings the draft back on its own.
  device.remove(`${SENDING}c1`);
  await later(2_000);
  expect(Object.keys(await kept(store)).sort()).toEqual([`${DRAFT}2`, `${DRAFT}3`, `${DRAFT}4`]);
  expect(device.get(`${DRAFT}1`)).toBe("d".repeat(40_000));
  // The page writes it with its next change to it.
  device.set(`${DRAFT}1`, "typed again");
  await later(2_000);
  expect(Object.keys(await kept(store)).sort()).toEqual([1, 2, 3, 4].map((i) => `${DRAFT}${i}`));
  expect((await kept(store))[`${DRAFT}1`]).toBe("typed again");
});

// What this one promises: messages on their way that do not fit together never block the write. The
// biggest waits in memory, where it takes no room, and the drafts are written beside the other.
// Messages that do fit keep their place, even when that leaves no room for a draft: the test after
// this one.
test("two long messages on their way never stop the drafts being written", async () => {
  const store = new FakeStore();
  const { device } = await windowOn(store);
  await device.ready;
  const small = "a".repeat(120_000);
  const big = "b".repeat(125_000);
  device.set(`${SENDING}one`, small);
  await later(0);
  device.set(`${SENDING}two`, big);
  await later(0);
  device.set(`${DRAFT}c1`, "a draft");
  await later(2_000);
  // The biggest stays in memory only; the draft is written all the same.
  expect(await kept(store)).toEqual({ [`${SENDING}one`]: small, [`${DRAFT}c1`]: "a draft" });
  expect(device.get(`${SENDING}two`)).toBe(big);
  // Once the rest holds, it is written too.
  device.remove(`${SENDING}one`);
  await later(2_000);
  expect(await kept(store)).toEqual({ [`${SENDING}two`]: big, [`${DRAFT}c1`]: "a draft" });
});

test("a message on its way that nearly fills the store holds a draft back for as long as it waits", async () => {
  const store = new FakeStore();
  const { device } = await windowOn(store);
  await device.ready;
  const long = "m".repeat(198_000);
  const draft = "d".repeat(3_000);
  device.set(`${SENDING}one`, long);
  await later(0);
  expect(await kept(store)).toEqual({ [`${SENDING}one`]: long });
  device.set(`${DRAFT}c1`, draft);
  await later(2_000);
  // The message was sent, and is never taken out to make room for a draft.
  expect(await kept(store)).toEqual({ [`${SENDING}one`]: long });
  expect(device.get(`${DRAFT}c1`)).toBe(draft);
  // Typing on changes nothing while the message waits.
  device.set(`${DRAFT}c1`, `${draft} and more`);
  await later(2_000);
  expect(await kept(store)).toEqual({ [`${SENDING}one`]: long });
  expect(device.get(`${DRAFT}c1`)).toBe(`${draft} and more`);
  // The message leaves: the draft is written the next time it changes.
  device.remove(`${SENDING}one`);
  await later(2_000);
  expect(await kept(store)).toEqual({});
  device.set(`${DRAFT}c1`, `${draft} and more still`);
  await later(2_000);
  expect(await kept(store)).toEqual({ [`${DRAFT}c1`]: `${draft} and more still` });
});

test("a card being written on a lorebook of a thousand entries leaves a draft its room, and both are found again", async () => {
  /** A window, and what its card form keeps of a card being written. */
  const editorOn = async (store: FakeStore) => {
    const { device } = await windowOn(store);
    await device.ready;
    return { device, ...(await import("@/lib/assist")) };
  };
  vi.doMock("@/data/edition", () => import("./index"));
  const store = new FakeStore();
  // Keywords that weigh more, together, than one value of the storage may hold.
  const book = Array.from({ length: 1_000 }, (_, n) => ({
    keys: Array.from({ length: 6 }, (_, k) => `the ${k} keyword of the entry ${n}, which is a long one`),
  }));
  expect(JSON.stringify(book).length).toBeGreaterThan(262_144);
  // A brief nearly as long as the model's window holds.
  const job = { id: "j1", brief: "b".repeat(45_000), kind: "character" as const };
  const draft = "d".repeat(100_000);

  const first = await editorOn(store);
  first.device.set(`${DRAFT}c1`, draft);
  first.rememberJob("card", { ...job, told: first.toldOf(book) });
  await later(2_000);

  const second = await editorOn(store);
  expect(second.device.get(`${DRAFT}c1`)).toBe(draft);
  const found = second.rememberedJob("card")!;
  expect(found).toMatchObject(job);
  const typed = { keys: ["mill"] };
  expect(second.addedSince([...book, typed], found.told)).toEqual([typed]);
});

test("the host's language is handed on as it is", async () => {
  const store = new FakeStore();
  const french = await windowOn(store, "fr-CA");
  await french.device.ready;
  expect(french.device.suggestedLocale).toBe("fr-CA");
  const none = await windowOn(store);
  await none.device.ready;
  expect(none.device.suggestedLocale).toBeNull();
});

test("a store that cannot be read breaks ready with its reason", async () => {
  const store = new FakeStore();
  await new FakeHost(store).storage.set({ key: "meta/schema", value: { version: 2 } });
  const { device, calls } = await windowOn(store);
  await expect(device.ready).rejects.toMatchObject({ name: "DataError", kind: "schema" });
  // The device goes on empty, and writes nothing.
  device.set(`${DRAFT}c1`, "kept in memory");
  device.set(`${SENDING}c1`, "also");
  await later(2_000);
  expect(device.get(`${DRAFT}c1`)).toBe("kept in memory");
  expect(calls.filter((c) => c.call === "set" || c.call === "delete")).toEqual([]);
});

test("fifty drafts cost the opening no call of their own", async () => {
  const store = new FakeStore();
  const first = await windowOn(store);
  await first.device.ready;
  for (let i = 0; i < 50; i++) first.device.set(`${DRAFT}${String(i).padStart(2, "0")}`, `draft ${i}`);
  await later(2_000);
  expect(Object.keys(await kept(store))).toHaveLength(50);

  const next = await windowOn(store);
  await next.device.ready;
  expect(next.calls.map((c) => `${c.call} ${c.key}`).sort()).toEqual(["get dev/all", "get meta/schema", "get set/app"]);
  expect(next.device.keys(DRAFT)).toHaveLength(50);
  expect(next.device.get(`${DRAFT}07`)).toBe("draft 7");
});

test("a change made while a write is on its way waits for it, and is in the root after it", async () => {
  const store = new FakeStore();
  const { device, host, calls } = await windowOn(store);
  await device.ready;
  calls.length = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  host.beforeCall = async (call, key) => {
    calls.push({ call, key });
    if (call === "set" && key === "dev/all" && rootWrites(calls).length === 1) await held;
  };
  device.set(`${DRAFT}c1`, "first");
  await later(800);
  expect(rootWrites(calls)).toHaveLength(1);
  // A message on its way asks to be written at once: it still waits for the write in flight.
  device.set(`${SENDING}c1`, "hello");
  await later(5_000);
  expect(rootWrites(calls)).toHaveLength(1);
  release();
  await later(5_000);
  expect(rootWrites(calls)).toHaveLength(2);
  expect(await kept(store)).toEqual({ [`${DRAFT}c1`]: "first", [`${SENDING}c1`]: "hello" });
});

test("a draft typed before the storage was read wins over the one it held", async () => {
  const store = new FakeStore();
  await new FakeHost(store).storage.set({ key: "dev/all", value: { [`${DRAFT}c1`]: { v: "old", t: Date.now() - 60_000 } } });
  const { device } = await windowOn(store);
  device.set(`${DRAFT}c1`, "new");
  await device.ready;
  expect(device.get(`${DRAFT}c1`)).toBe("new");
  await later(2_000);
  expect(device.get(`${DRAFT}c1`)).toBe("new");
  expect(await kept(store)).toEqual({ [`${DRAFT}c1`]: "new" });
});

test("the display keys are kept like the language", async () => {
  const store = new FakeStore();
  const first = await windowOn(store);
  await first.device.ready;
  // One store serves every device of the person: the display is kept per kind of screen.
  expect(first.device.sharedAcrossDevices).toBe(true);
  const touch = displayKey(first.device, true);
  const desk = displayKey(first.device, false);
  expect([touch, desk]).toEqual(["evermind:display:touch", "evermind:display:desk"]);
  first.device.set(LOCALE_STORAGE_KEY, "fr");
  first.device.set(touch, '{"text":1.3}');
  first.device.set(desk, '{"text":0.9}');
  // Drafts that leave no room give way; the language and the display never do.
  for (let i = 0; i < 20; i++) first.device.set(`${DRAFT}${i}`, "d".repeat(12_000));
  await later(2_000);
  const root = await kept(store);
  expect(root).toMatchObject({ [LOCALE_STORAGE_KEY]: "fr", [touch]: '{"text":1.3}', [desk]: '{"text":0.9}' });
  expect(Object.keys(root).filter((name) => name.startsWith(DRAFT)).length).toBeLessThan(20);

  const next = await windowOn(store);
  await next.device.ready;
  expect(next.device.get(LOCALE_STORAGE_KEY)).toBe("fr");
  expect(next.device.get(touch)).toBe('{"text":1.3}');
  expect(next.device.get(desk)).toBe('{"text":0.9}');
});
