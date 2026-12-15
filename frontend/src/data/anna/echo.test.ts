import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { joinContinuation } from "@/engine";
import type { TurnEvent } from "@/types";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import { openWindow } from "./fake/window";

// A model asked to go on with its reply often first says the reply's end again: what it says again
// is left out of the reply as it is kept, and of the reply as every window shows it while it comes.

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const REPLY = "Il fait tinter les pièces dans sa paume, comme un homme qui compte";

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 15, 10) });
});
afterEach(() => vi.useRealTimers());

async function windowOn(store: FakeStore, options: { window?: string } = {}) {
  const { host, data } = await openWindow(store, options);
  const story = await import("./story");
  const w = { host, data, story, before: null as ((call: Call, key: string) => void | Promise<void>) | null };
  host.beforeCall = async (call, key) => {
    await w.before?.(call, key);
  };
  return w;
}
type Win = Awaited<ReturnType<typeof windowOn>>;

type Root = { turn: { partial: string } | null; last: { kind: string; mode: string } | null };
const rootOf = async (store: FakeStore, id: string) => (await new FakeHost(store).storage.get({ key: `t/${id}` })).value as Root;
const ended = async (store: FakeStore, id: string) => (await rootOf(store, id)).turn === null;

async function until(done: () => boolean | Promise<boolean>, most = 10 * MINUTE): Promise<void> {
  for (let ms = 0; ms < most; ms += 100) {
    if (await done()) return;
    await vi.advanceTimersByTimeAsync(100);
  }
  throw new Error("It never came.");
}

const lastOf = async (w: Win, id: string) => (await w.story.read(id))!.messages.at(-1)!;

/** A conversation whose last reply is REPLY. */
async function answered() {
  const store = new FakeStore();
  const a = await windowOn(store);
  const card = await a.data.characters.create({ name: "Ana", description: "A baker.", greeting: "Welcome." } as never);
  const { id } = await a.data.conversations.create({ character_id: card.id, persona_id: null, model_id: null });
  store.model.queue("run", { pieces: [REPLY] });
  await a.data.turns.start({ conversation_id: id, mode: "send", content: "Hello." });
  await until(() => ended(store, id));
  expect((await lastOf(a, id)).content).toBe(REPLY);
  return { store, a, id };
}

/** Every text window `w` is shown of the turn, from what it follows, and how many times it was told
 *  that the model thinks. */
function shownTo(w: Win, id: string) {
  const seen = { texts: [] as string[], thinking: 0, over: false };
  void w.data.turns.follow(id, (e: TurnEvent) => {
    if ("text" in e) seen.texts.push(e.text);
    else if ("delta" in e) seen.texts.push((seen.texts.at(-1) ?? "") + e.delta);
    else if ("thinking" in e) seen.thinking++;
    else seen.over = true;
  });
  return seen;
}

const more = (w: Win, id: string) => w.data.turns.start({ conversation_id: id, mode: "continue" });
const textOf = async (w: Win, id: string) => {
  const now = await w.data.turns.state(id);
  return now.running ? now.text : null;
};

/** Each text is the start of the one kept, and none is shorter than the one before it. */
function grows(texts: string[], kept: string): void {
  texts.forEach((text, i) => {
    expect(kept.startsWith(text), text).toBe(true);
    expect(text.length).toBeGreaterThanOrEqual(texts[Math.max(i - 1, 0)].length);
  });
}

describe("more of a reply that first says it again", () => {
  test("the reply said again is left out of the reply kept and shown, in the window that writes it and in another", async () => {
    const { store, a, id } = await answered();
    store.model.queue("run", { pieces: ['"comme un ', "homme qui ", "compte ses ", "sous. Puis il ", "les range."], every: 3 * SECOND });
    const b = await windowOn(store);
    await more(a, id);
    const [seenA, seenB] = [shownTo(a, id), shownTo(b, id)];
    // A window that asks how the turn stands is told the same as one that follows it.
    const asked: string[] = [];
    while (!(await ended(store, id))) {
      for (const w of [a, b]) {
        const text = await textOf(w, id);
        if (text !== null) asked.push(text);
      }
      await vi.advanceTimersByTimeAsync(500);
    }
    await until(() => seenA.over && seenB.over);
    const kept = (await lastOf(a, id)).content;
    expect(kept).toBe(`${REPLY} ses sous. Puis il les range.`);
    for (const { texts } of [seenA, seenB]) {
      expect(texts[0]).toBe(REPLY);
      expect(texts.length).toBeGreaterThan(2);
      grows(texts, kept);
    }
    expect(seenA.texts.at(-1)).toBe(kept);
    expect(asked.length).toBeGreaterThan(10);
    for (const text of asked) expect(kept.startsWith(text), text).toBe(true);
  });

  test("a continuation that says nothing again shows as it comes", async () => {
    const { store, a, id } = await answered();
    store.model.queue("run", { pieces: ["Puis il ", "les range ", "un par un."], every: 500 });
    await more(a, id);
    const seen = shownTo(a, id);
    await until(() => seen.over);
    expect(seen.texts).toEqual([REPLY, `${REPLY} Puis il`, `${REPLY} Puis il les range`, `${REPLY} Puis il les range un par un.`]);
    expect((await lastOf(a, id)).content).toBe(seen.texts.at(-1));
  });

  test("the mark that closes a repeat is never shown, nor the space before it", async () => {
    const { store, a, id } = await answered();
    store.model.queue("run", { pieces: ["« comme un homme qui compte ses sous. ", "» Puis il part."], every: 500 });
    await more(a, id);
    const seen = shownTo(a, id);
    await until(() => seen.over);
    const kept = (await lastOf(a, id)).content;
    expect(kept).toBe(`${REPLY} ses sous. Puis il part.`);
    expect(seen.texts.at(-1)).toBe(kept);
    grows(seen.texts, kept);
  });

  test("a continuation that only says the reply again adds nothing, and the reply is as it was", async () => {
    const { store, a, id } = await answered();
    const before = await lastOf(a, id);
    store.model.queue("run", { pieces: ["...comme un homme ", "qui compte"], every: 500 });
    await more(a, id);
    const seen = shownTo(a, id);
    await until(() => ended(store, id));
    expect((await rootOf(store, id)).last).toMatchObject({ kind: "nothing_added", mode: "continue" });
    expect(await lastOf(a, id)).toEqual(before);
    expect(seen.texts).toEqual([REPLY]);
  });

  test("a continuation that ends while its start is held shows it joined, as it is kept", async () => {
    const { store, a, id } = await answered();
    const arrived = '"comme un homme qui';
    store.model.queue("run", { pieces: [arrived], every: 500 });
    await more(a, id);
    const seen = shownTo(a, id);
    await until(() => seen.over);
    const kept = (await lastOf(a, id)).content;
    expect(kept).toBe(joinContinuation(REPLY, arrived));
    expect(seen.texts).toEqual([REPLY, kept]);
  });

  test("a stop while the start is held keeps what arrived joined, and shows it", async () => {
    const { store, a, id } = await answered();
    const arrived = '"comme un homme qui';
    store.model.queue("run", { pieces: [arrived, " compte ses sous."], every: 5 * MINUTE });
    await more(a, id);
    const seen = shownTo(a, id);
    const b = await windowOn(store);
    await until(async () => (await rootOf(store, id)).turn?.partial === arrived);
    expect(seen.texts).toEqual([REPLY]);
    expect(await textOf(b, id)).toBe(REPLY);
    void a.data.turns.stop(id);
    await until(() => seen.over);
    const reply = await lastOf(a, id);
    expect(reply.content).toBe(joinContinuation(REPLY, arrived));
    expect(reply.meta.interrupted).toEqual([0]);
    expect(seen.texts.at(-1)).toBe(reply.content);
  });

  test("a continuation that thinks first never shows its thinking, and says that it thinks, in both windows", async () => {
    const { store, a, id } = await answered();
    store.model.queue("run", { pieces: ["<thi", "nk>Il faut qu'il ", "compte encore.</think>", "Puis il ", "les range."], every: 3 * SECOND });
    const b = await windowOn(store);
    await more(a, id);
    const [seenA, seenB] = [shownTo(a, id), shownTo(b, id)];
    await until(async () => (await rootOf(store, id)).turn?.partial.includes("qu'il ") === true);
    for (const w of [a, b]) expect(await w.data.turns.state(id)).toMatchObject({ running: true, text: REPLY, thinking: true });
    await until(() => seenA.over && seenB.over);
    const kept = (await lastOf(a, id)).content;
    expect(kept).toBe(`${REPLY} Puis il les range.`);
    for (const seen of [seenA, seenB]) {
      grows(seen.texts, kept);
      expect(seen.thinking).toBe(1);
    }
  });

  test("a window that takes the turn over shows nothing of a start still held, then the reply joined", async () => {
    const { store, a, id } = await answered();
    store.model.queue("run", { pieces: ['"comme un ', "homme qui ", "compte ses sous."], every: 50 * SECOND });
    await more(a, id);
    await until(async () => (await rootOf(store, id)).turn?.partial === '"comme un ');
    a.host.halt();
    const b = await windowOn(store, { window: a.host.id });
    expect(await b.data.turns.state(id)).toMatchObject({ running: true, text: REPLY });
    const seen = shownTo(b, id);
    await until(() => seen.over, 5 * MINUTE);
    const kept = (await lastOf(b, id)).content;
    expect(kept).toBe(`${REPLY} ses sous.`);
    grows(seen.texts, kept);
    expect(seen.texts.at(-1)).toBe(kept);
    expect(store.model.runs).toHaveLength(2);
  });

  test("a window that takes the turn over and cannot read what the prompt was made of still joins it to its reply", async () => {
    const { store, a, id } = await answered();
    store.model.queue("run", { pieces: ['"comme un ', "homme qui ", "compte ses sous."], every: 5 * SECOND });
    await more(a, id);
    await until(async () => (await rootOf(store, id)).turn?.partial === '"comme un ');
    a.host.halt();
    const b = await windowOn(store, { window: a.host.id });
    // Neither the card nor the memory can be read; the story can.
    b.before = (call, key) => {
      if (["get", "list"].includes(call) && /^(char|f)\//.test(key)) throw Object.assign(new Error("Refused."), { code: "invalid_path" });
    };
    expect(await textOf(b, id)).toBe(REPLY);
    await until(() => ended(store, id), 5 * MINUTE);
    b.before = null;
    expect((await lastOf(b, id)).content).toBe(`${REPLY} ses sous.`);
  });
});
