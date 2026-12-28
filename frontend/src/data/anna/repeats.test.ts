import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { cutBeforeRepeat, cutRepeat, joinContinuation, REPEAT_CHECK_CHARS } from "@/engine";
import type { TurnEvent } from "@/types";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import type { Script } from "./fake/model";
import { openWindow } from "./fake/window";
import { DEFAULT_MODEL } from "./model";

// A reply that starts repeating itself is stopped as soon as it is seen to, in the page that writes
// it and at the host, and what came before the repeat is kept, with its first time. The version says
// so (`meta.repeated`), with what a model is sent of it; no window goes on showing the loop, and the
// model is asked once, even when the page dies right after it stopped the reply.

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const START = "*Elle pose la lettre sur la table et regarde un long moment la pluie contre la vitre.* "
  + "Vous voulez savoir ce qui s'est passé cette nuit-là ? Je vais vous le dire, mais pas tout, "
  + "pas encore. Asseyez-vous d'abord.";
const SAID = "Elle nous a appelés. Elle nous a aidés.";
const times = (text: string, n: number) => Array.from({ length: n }, () => text).join(" ");
const LOOPING = `${START} ${times(SAID, 50)}`;
/** What is kept of it: the start, and the first time of the repeat as the engine places it. */
const KEPT = `${START} Elle nous a appelés.`;
/** What a model is then sent of it: the repeat left out whole, back to the sentence before it. */
const SENT = START;
const MARK = { model_id: DEFAULT_MODEL, sent: SENT };
const KNOCKS = times("Elle frappe,", 150);

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 15, 10) });
});
afterEach(() => vi.useRealTimers());

type Hook = (call: Call, key: string) => void | Promise<void>;

async function windowOn(store: FakeStore, options: { window?: string } = {}) {
  const { host, data } = await openWindow(store, options);
  const story = await import("./story");
  const clock = await import("./clock");
  const calls: { call: Call; key: string }[] = [];
  const w = { host, data, story, clock, calls, before: null as Hook | null };
  host.beforeCall = async (call, key) => {
    calls.push({ call, key });
    await w.before?.(call, key);
  };
  return w;
}
type Win = Awaited<ReturnType<typeof windowOn>>;

const server = (store: FakeStore) => new FakeHost(store).storage;
type Root = { turn: { partial: string } | null; last: { kind: string; mode: string } | null };
const rootOf = async (store: FakeStore, id: string) => (await server(store).get({ key: `t/${id}` })).value as Root;
const ended = async (store: FakeStore, id: string) => (await rootOf(store, id)).turn === null;
const has = async (store: FakeStore, key: string) => (await server(store).get({ key })).exists;

async function until(done: () => boolean | Promise<boolean>, most = 10 * MINUTE): Promise<void> {
  for (let ms = 0; ms < most; ms += 100) {
    if (await done()) return;
    await vi.advanceTimersByTimeAsync(100);
  }
  throw new Error("It never came.");
}

const messagesOf = async (w: Win, id: string) => (await w.story.read(id))!.messages;
const lastOf = async (w: Win, id: string) => (await messagesOf(w, id)).at(-1)!;

/** The text one word a piece, as a model writes it, up to its ceiling, as one that loops does. */
const writes = (text: string, over: Partial<Script> = {}): Script =>
  ({ pieces: text.split(" ").map((word) => `${word} `), every: 50, stop: "maxTokens", usage: { prompt: 1200, completion: 900 }, ...over });

async function scene() {
  const store = new FakeStore();
  const a = await windowOn(store);
  const card = await a.data.characters.create({ name: "Ana", description: "A baker.", greeting: "Welcome." } as never);
  const { id } = await a.data.conversations.create({ character_id: card.id, persona_id: null, model_id: null });
  return { store, a, id };
}

const send = (w: Win, id: string, content = "Go on.") => w.data.turns.start({ conversation_id: id, mode: "send", content });
const regenerate = (w: Win, id: string) => w.data.turns.start({ conversation_id: id, mode: "regenerate" });
const more = (w: Win, id: string) => w.data.turns.start({ conversation_id: id, mode: "continue" });

/** A conversation whose last reply is `reply`. */
async function answered(reply: string, over: Partial<Script> = {}) {
  const s = await scene();
  s.store.model.queue("run", { pieces: [reply], ...over });
  await send(s.a, s.id, "Hello.");
  await until(() => ended(s.store, s.id));
  return s;
}

/** Every text window `w` is shown of the turn, from what it follows. */
function shownTo(w: Win, id: string) {
  const seen = { texts: [] as string[], over: false };
  void w.data.turns.follow(id, (e: TurnEvent) => {
    if ("text" in e) seen.texts.push(e.text);
    else if ("delta" in e) seen.texts.push((seen.texts.at(-1) ?? "") + e.delta);
    else if ("end" in e) seen.over = true;
  });
  return seen;
}

/** Whether a text says the loop more than once, as a screen showing it would. */
const loops = (text: string) => text.split(SAID).length > 2;

/** The shortest start of LOOPING that is told a loop. */
function plainAt(): number {
  let low = START.length;
  let high = LOOPING.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (cutRepeat(LOOPING.slice(0, mid)) !== null) high = mid;
    else low = mid + 1;
  }
  return low;
}

/** LOOPING in two pieces, the second less than a look's worth: plain only once it all came. */
function plainAtItsEnd(): string[] {
  const at = plainAt();
  const pieces = [LOOPING.slice(0, at - 60), LOOPING.slice(at - 60, at + 60)];
  expect(pieces[1].length).toBeLessThan(REPEAT_CHECK_CHARS);
  return pieces;
}

test("the engine keeps and sends what these tests say", () => {
  expect([cutRepeat(LOOPING), cutBeforeRepeat(LOOPING)]).toEqual([KEPT, SENT]);
});

describe("a reply that starts repeating itself", () => {
  test("it is stopped at the host with what came before, marked, and has no count, no ceiling and no lesson", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", writes(LOOPING));
    await send(a, id);
    await until(() => ended(store, id));
    const reply = await lastOf(a, id);
    expect(reply.content).toBe(KEPT);
    expect(reply.meta.repeated).toEqual({ "0": MARK });
    // Neither cut short by anyone nor cut by its ceiling: it ended as a whole reply ends.
    for (const name of ["interrupted", "ceiling", "cut", "usage", "truncated"]) expect(reply.meta).not.toHaveProperty(name);
    expect(reply.meta).toMatchObject({ perf: expect.any(Object), context: expect.any(Object) });
    expect((await rootOf(store, id)).last).toBeNull();
    // Stopped long before the loop reached its ceiling: the loop is not paid for.
    const [run] = store.model.runs;
    expect(run.cancelledAt).not.toBeNull();
    expect(run.written.length).toBeLessThan(LOOPING.length - 300);
    expect(store.model.runs).toHaveLength(1);
    // It teaches nothing: it has no length of its own, and the host never counted what is kept.
    expect(await has(store, `hm/${DEFAULT_MODEL}`)).toBe(false);
    // The person's message has its reply.
    expect((await messagesOf(a, id)).at(-2)!.meta).not.toHaveProperty("unanswered");
  });

  test("a version written again that repeats itself is stopped and marked alone", async () => {
    const { store, a, id } = await answered("*She nods.* Fine.");
    store.model.queue("run", writes(LOOPING));
    await regenerate(a, id);
    await until(() => ended(store, id));
    const reply = await lastOf(a, id);
    expect(reply.variants).toEqual(["*She nods.* Fine.", KEPT]);
    expect(reply.meta.repeated).toEqual({ "1": MARK });
    expect(store.model.runs[1].cancelledAt).not.toBeNull();
  });

  test("a continuation that starts repeating itself is stopped and its reply marked", async () => {
    const { store, a, id } = await answered("She opens the door", { stop: "maxTokens" });
    expect((await lastOf(a, id)).meta.ceiling).toBeTruthy();
    store.model.queue("run", writes(LOOPING));
    await more(a, id);
    await until(() => ended(store, id));
    const full = joinContinuation("She opens the door", LOOPING);
    const reply = await lastOf(a, id);
    expect(reply.variants).toEqual([cutRepeat(full)]);
    expect(reply.meta.repeated).toEqual({ "0": { model_id: DEFAULT_MODEL, sent: cutBeforeRepeat(full) } });
    // The ceiling it was cut at is no longer what ended it.
    for (const name of ["interrupted", "ceiling", "cut"]) expect(reply.meta).not.toHaveProperty(name);
    expect(store.model.runs[1].cancelledAt).not.toBeNull();
  });

  test("a page following the turn is shown what is kept, in place of the loop that was on screen", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", writes(LOOPING));
    await send(a, id);
    const seen = shownTo(a, id);
    // The end is slow to write: what is kept is shown meanwhile.
    a.before = async (call, key) => {
      if (call === "set" && key === `c/${id}`) await new Promise((resolve) => setTimeout(resolve, 5 * SECOND));
    };
    await until(() => store.model.runs[0]?.cancelledAt != null);
    expect(seen.texts.at(-1)).toBe(KEPT);
    expect(await a.data.turns.state(id)).toMatchObject({ running: true, text: KEPT });
    await until(() => seen.over);
    expect(seen.texts.at(-1)).toBe(KEPT);
    expect((await lastOf(a, id)).content).toBe(KEPT);
    expect(seen.texts.some(loops)).toBe(true);
  });

  test("a long healthy reply is never stopped", async () => {
    const recorded = JSON.parse(readFileSync(new URL("../../../../backend/tests/cases/repeats.json", import.meta.url), "utf8")) as {
      cases: { name: string; input: { text: string } }[];
    };
    const healthy = recorded.cases.find((c) => c.name === "a long healthy reply")!.input.text;
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: healthy.match(/[\s\S]{1,40}/g)!, every: 20 });
    await send(a, id);
    await until(() => ended(store, id));
    const reply = await lastOf(a, id);
    expect(reply.content).toBe(healthy.trim());
    expect(reply.meta).not.toHaveProperty("repeated");
    expect(store.model.runs[0].cancelledAt).toBeNull();
  });

  test("a reply the person stops while it repeats, before it is seen to, is cut short by them", async () => {
    const { store, a, id } = await scene();
    const arrived = `${START} ${times(SAID, 6)}`;
    store.model.queue("run", { pieces: [...writes(arrived).pieces, "Later."], every: 200 });
    await send(a, id);
    const seen = shownTo(a, id);
    await until(() => (seen.texts.at(-1) ?? "").split(SAID).length === 7);
    void a.data.turns.stop(id);
    await until(() => ended(store, id));
    const reply = await lastOf(a, id);
    expect(reply.content).toBe(arrived);
    expect(reply.meta.interrupted).toEqual([0]);
    expect(reply.meta).not.toHaveProperty("repeated");
  });

  test("a reply the person stops as its loop becomes plain, before it is looked at, keeps every word shown, cut short by them", async () => {
    const { store, a, id } = await scene();
    const at = plainAt();
    // The last piece is enough for a look, and makes the loop plain: the stop comes as it is shown.
    const pieces = [LOOPING.slice(0, at - 60), LOOPING.slice(at - 60, at + REPEAT_CHECK_CHARS)];
    store.model.queue("run", { pieces: [...pieces, "Later."], every: 500 });
    await send(a, id);
    const arrived = pieces.join("");
    let shown = "";
    void a.data.turns.follow(id, (e: TurnEvent) => {
      shown = "text" in e ? e.text : "delta" in e ? shown + e.delta : shown;
      if (shown === arrived) void a.data.turns.stop(id);
    });
    await until(() => ended(store, id));
    const reply = await lastOf(a, id);
    expect(reply.content).toBe(arrived.trim());
    expect(reply.meta.interrupted).toEqual([0]);
    expect(reply.meta).not.toHaveProperty("repeated");
  });

  test("a stop that lands once the repeat was seen changes nothing, and is asked of nobody", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", writes(LOOPING));
    await send(a, id);
    let asked = false;
    let stopped = false;
    // The end is on its way to the story: its repeat was seen.
    a.before = (call, key) => {
      if (asked || call !== "set" || key !== `c/${id}`) return;
      asked = true;
      void a.data.turns.stop(id).then(() => (stopped = true));
    };
    await until(() => ended(store, id));
    expect(asked).toBe(true);
    await until(() => stopped);
    const reply = await lastOf(a, id);
    expect(reply.content).toBe(KEPT);
    expect(reply.meta.repeated).toEqual({ "0": MARK });
    expect(reply.meta).not.toHaveProperty("interrupted");
    expect(await has(store, `t/${id}/stop`)).toBe(false);
  });

  test("a reply whose repeat begins after two words keeps them and is answered", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", writes(KNOCKS));
    await send(a, id);
    await until(() => ended(store, id));
    const [asked, reply] = (await messagesOf(a, id)).slice(-2);
    expect(reply.content).toBe("Elle frappe");
    expect(reply.meta.repeated).toEqual({ "0": { model_id: DEFAULT_MODEL, sent: "Elle frappe" } });
    expect(asked.meta).not.toHaveProperty("unanswered");
  });

  test.each([
    ["inside the version, which the continuation only says again", "Elle frappe, elle frappe"],
    ["with the continuation, of which nothing is kept", "*Elle frappe à la porte.*"],
  ])("a continuation whose repeat begins %s leaves its reply as it was, and says it added nothing", async (_, existing) => {
    const { store, a, id } = await answered(existing, { stop: "maxTokens" });
    const before = await lastOf(a, id);
    store.model.queue("run", writes(KNOCKS));
    await more(a, id);
    const seen = shownTo(a, id);
    // A stop that lands once the repeat was seen: the person is told the same as without it.
    a.before = (call) => {
      if (call === "cancel") void a.data.turns.stop(id);
    };
    await until(() => ended(store, id));
    expect((await rootOf(store, id)).last).toMatchObject({ kind: "nothing_added", mode: "continue" });
    expect(await lastOf(a, id)).toEqual(before);
    expect(seen.texts.at(-1)).toBe(existing);
    expect(store.model.runs[1].cancelledAt).not.toBeNull();
  });

  test.each(["maxTokens", "endTurn", "contentFilter"] as const)(
    "a repeat seen only once the stream ended is stopped all the same, whatever end the host says (%s)", async (stop) => {
      const { store, a, id } = await scene();
      store.model.queue("run", { pieces: plainAtItsEnd(), every: 500, stop, usage: { prompt: 1200, completion: 900 } });
      await send(a, id);
      await until(() => ended(store, id));
      const reply = await lastOf(a, id);
      expect(reply.content).toBe(KEPT);
      expect(reply.meta.repeated).toEqual({ "0": MARK });
      for (const name of ["interrupted", "ceiling", "cut", "usage", "truncated"]) expect(reply.meta).not.toHaveProperty(name);
      expect((await rootOf(store, id)).last).toBeNull();
      expect(await has(store, `hm/${DEFAULT_MODEL}`)).toBe(false);
    });

  test("a reply a failure cuts before its repeat was seen is cut short by the failure", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: plainAtItsEnd(), every: 500, fail: { code: "APP_PROVIDER_ERROR", after: 2 } });
    await send(a, id);
    await until(() => ended(store, id));
    const reply = await lastOf(a, id);
    expect(reply.meta.interrupted).toEqual([0]);
    expect(reply.meta).not.toHaveProperty("repeated");
    expect((await rootOf(store, id)).last).toMatchObject({ kind: "model_error" });
  });

  test("more of a reply rewritten by hand meanwhile, stopped for its repeat, keeps the rewrite, and its mark says nothing of the words before it", async () => {
    const { store, a, id } = await answered("She opens the door");
    store.model.queue("run", writes(LOOPING));
    await more(a, id);
    const b = await windowOn(store);
    const reply = await lastOf(b, id);
    await b.data.messages.update(reply.id, { content: "He closes the door" });
    await until(() => ended(store, id));
    const kept = await lastOf(a, id);
    expect(kept.content.startsWith("He closes the door *Elle pose")).toBe(true);
    expect(loops(kept.content)).toBe(false);
    // A model would be sent the words before the rewrite: it is sent the text itself.
    expect(kept.meta.repeated).toEqual({ "0": { model_id: DEFAULT_MODEL, sent: "" } });
  });

  test("the reply after it is sent it cut, and more of it is refused", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", writes(LOOPING));
    await send(a, id);
    await until(() => ended(store, id));
    await expect(more(a, id)).rejects.toMatchObject({ kind: "reply_repeats", status: 400 });
    await until(() => ended(store, id));
    await send(a, id, "And then?");
    await until(() => ended(store, id));
    expect(store.model.runs).toHaveLength(2);
    const sent = `${store.model.runs[1].system}\n${store.model.runs[1].content}`;
    expect(sent).toContain(SENT);
    expect(sent).not.toContain("Elle nous a appelés");
    expect((await lastOf(a, id)).meta).not.toHaveProperty("repeated");
  });
});

describe("a reply that repeats itself, its page gone", () => {
  /** The page goes as it begins to write the end of the turn it has just stopped for its repeat. */
  async function diesOnceStopped(s: Awaited<ReturnType<typeof scene>>): Promise<void> {
    let died = false;
    s.a.before = (call, key) => {
      if (call !== "set" || (key !== `c/${s.id}` && key !== `t/${s.id}`) || s.store.model.runs.at(-1)?.cancelledAt == null) return;
      died = true;
      s.a.host.halt();
    };
    await until(() => died);
    expect(await ended(s.store, s.id)).toBe(false);
  }

  test("a page that dies right after it stopped the reply leaves the next one to find the repeat, and the model is asked once", async () => {
    const s = await scene();
    const { store, a, id } = s;
    store.model.queue("run", writes(LOOPING));
    await send(a, id);
    await diesOnceStopped(s);
    const b = await windowOn(store, { window: a.host.id });
    void b.data.turns.state(id);
    await until(() => ended(store, id), 3 * MINUTE);
    const replies = (await messagesOf(b, id)).filter((m) => m.role === "assistant");
    expect(replies.map((m) => m.content)).toEqual(["Welcome.", KEPT]);
    // Never taken for a reply its host cut: the run was stopped by the page that is gone.
    expect(replies[1].meta.repeated).toEqual({ "0": MARK });
    expect(replies[1].meta).not.toHaveProperty("interrupted");
    expect((await rootOf(store, id)).last).toBeNull();
    expect(store.model.runs).toHaveLength(1);
  });

  test("the next page finds a repeat it reads back only with the last words, before it judges the end the host gives", async () => {
    const { store, a, id } = await scene();
    const pieces = plainAtItsEnd();
    // The page that is gone had it stopped there: the host says it was cancelled.
    store.model.queue("run", { pieces, every: 5 * SECOND, fail: { code: "task_cancelled", after: 2 } });
    await send(a, id);
    await until(async () => (await rootOf(store, id)).turn?.partial === pieces[0]);
    a.host.halt();
    const b = await windowOn(store, { window: a.host.id });
    void b.data.turns.state(id);
    await until(() => ended(store, id), 3 * MINUTE);
    const reply = await lastOf(b, id);
    expect(reply.content).toBe(KEPT);
    expect(reply.meta.repeated).toEqual({ "0": MARK });
    expect((await rootOf(store, id)).last).toBeNull();
  });

  test("a reply stopped in the next page as its loop becomes plain, before it is looked at, keeps every word shown, cut short by them", async () => {
    const { store, a, id } = await scene();
    const pieces = plainAtItsEnd();
    store.model.queue("run", { pieces: [...pieces, "Later."], every: 5 * SECOND });
    await send(a, id);
    await until(async () => (await rootOf(store, id)).turn?.partial === pieces[0]);
    a.host.halt();
    const b = await windowOn(store, { window: a.host.id });
    await b.data.turns.state(id);
    const arrived = pieces.join("");
    let shown = "";
    void b.data.turns.follow(id, (e: TurnEvent) => {
      shown = "text" in e ? e.text : "delta" in e ? shown + e.delta : shown;
      if (shown === arrived) void b.data.turns.stop(id);
    });
    await until(() => ended(store, id), 3 * MINUTE);
    const reply = await lastOf(b, id);
    expect(reply.content).toBe(arrived.trim());
    expect(reply.meta.interrupted).toEqual([0]);
    expect(reply.meta).not.toHaveProperty("repeated");
  });

  test("a reply read back otherwise than it was shown is looked at anew, however little longer it is", async () => {
    const { store, a, id } = await scene();
    // The host's own text of the reply loops; the one its root carried, as long, did not.
    const looping = LOOPING.slice(0, plainAt() + 60);
    store.model.queue("run", { pieces: [looping], firstAfter: 5 * SECOND, every: MINUTE });
    await send(a, id);
    await until(async () => (await rootOf(store, id)).turn !== null && store.model.runs.length === 1);
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    a.host.halt();
    const key = `t/${id}`;
    const root = await rootOf(store, id);
    const line = (await server(store).list({ prefix: key, limit: 1 })).items[0];
    const other = Array.from({ length: looping.length }, (_, i) => `mot${i}`).join(" ").slice(0, looping.length);
    await server(store).set({ key, value: { ...root, turn: { ...root.turn!, partial: other } }, metadata: line.metadata ?? {} });
    const b = await windowOn(store, { window: a.host.id });
    expect(await b.data.turns.state(id)).toMatchObject({ running: true, text: other });
    const seen = shownTo(b, id);
    await until(() => ended(store, id), 3 * MINUTE);
    const reply = await lastOf(b, id);
    expect(reply.content).toBe(KEPT);
    expect(reply.meta.repeated).toEqual({ "0": MARK });
    expect(seen.texts.at(-1)).toBe(KEPT);
  });

  test("a continuation that kept nothing, its page gone before it said so, ends the same from the next one", async () => {
    const s = await answered("*Elle frappe à la porte.*");
    const { store, a, id } = s;
    const before = await lastOf(a, id);
    store.model.queue("run", writes(KNOCKS));
    await more(a, id);
    await diesOnceStopped(s);
    const b = await windowOn(store, { window: a.host.id });
    void b.data.turns.state(id);
    await until(() => ended(store, id), 3 * MINUTE);
    expect((await rootOf(store, id)).last).toMatchObject({ kind: "nothing_added", mode: "continue" });
    expect(await lastOf(b, id)).toEqual(before);
    expect(store.model.runs).toHaveLength(2);
  });

  /** A turn whose page is gone, and whose root holds the loop already. */
  async function loopInItsRoot() {
    const s = await scene();
    s.store.model.queue("run", writes(LOOPING, { firstAfter: 10 * MINUTE }));
    await send(s.a, s.id);
    await until(async () => (await rootOf(s.store, s.id)).turn !== null && s.store.model.runs.length === 1);
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    s.a.host.halt();
    const key = `t/${s.id}`;
    const root = await rootOf(s.store, s.id);
    const line = (await server(s.store).list({ prefix: key, limit: 1 })).items[0];
    await server(s.store).set({ key, value: { ...root, turn: { ...root.turn!, partial: LOOPING } }, metadata: line.metadata ?? {} });
    const b = await windowOn(s.store);
    return { ...s, b };
  }

  test("a loop its root already holds is never shown by another window, nor read back by the one that takes it over", async () => {
    const { store, b, id } = await loopInItsRoot();
    const seen = shownTo(b, id);
    // Shown as it is kept, before anything says that its page is gone.
    expect(await b.data.turns.state(id)).toMatchObject({ running: true, text: KEPT });
    await b.clock.serverTime();
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    void b.data.turns.state(id);
    await until(() => ended(store, id), MINUTE);
    const reply = await lastOf(b, id);
    expect(reply.content).toBe(KEPT);
    expect(reply.meta.repeated).toEqual({ "0": MARK });
    // The frames of its run are looked at for what it took alone, once the reply is over.
    expect(b.calls.filter((c) => ["run", "runStatus", "history"].includes(c.call))).toEqual([]);
    expect(b.calls.map((c) => c.call).lastIndexOf("cancel")).toBeLessThan(b.calls.map((c) => c.call).indexOf("frames"));
    // Its page may have gone before it stopped the run.
    expect(store.model.runs[0].cancelledAt).not.toBeNull();
    expect(new Set(seen.texts)).toEqual(new Set([KEPT]));
  });

  test("a stop asked of a page that is gone, whose root holds the loop, finds the reply stopped for its repeat", async () => {
    const { store, b, id } = await loopInItsRoot();
    await b.clock.serverTime();
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    void b.data.turns.stop(id);
    await until(() => ended(store, id), MINUTE);
    const reply = await lastOf(b, id);
    expect(reply.content).toBe(KEPT);
    expect(reply.meta).not.toHaveProperty("interrupted");
    expect(reply.meta.repeated).toEqual({ "0": MARK });
  });
});
