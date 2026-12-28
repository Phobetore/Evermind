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
  const calls: Call[] = [];
  const w = { host, data, story, calls, before: null as ((call: Call, key: string) => void | Promise<void>) | null };
  host.beforeCall = async (call, key) => {
    calls.push(call);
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

  /** More of a reply under way whose page is gone, and the next window, which `refuses` the story what
   *  it asks of it from the moment its takeover took place. */
  async function takenOver(refuses: (since: number, call: Call) => unknown) {
    const { store, a, id } = await answered();
    const before = await lastOf(a, id);
    store.model.queue("run", { pieces: ['"comme un ', "homme qui ", "compte ses sous."], every: 5 * SECOND });
    await more(a, id);
    await until(async () => (await rootOf(store, id)).turn?.partial === '"comme un ');
    a.host.halt();
    const b = await windowOn(store, { window: a.host.id });
    let taken: number | null = null;
    b.host.afterCall = (call, key) => {
      if (call === "set" && key === `t/${id}`) taken ??= Date.now();
    };
    b.before = (call, key) => {
      const refusal = taken !== null && key === `c/${id}` ? refuses(Date.now() - taken, call) : null;
      if (refusal) throw refusal;
    };
    return { store, b, id, before };
  }

  test.each([5, 20, 90])("a window that takes the turn over and loses its link to the story for %i seconds says nothing it does not know, then shows and keeps the reply joined", async (lost) => {
    const { store, b, id } = await takenOver((since) => (since < lost * SECOND ? new Error("No link.") : null));
    const asked = b.data.turns.state(id);
    // Asked with the patience of a page, it is told that nothing answered, never half a reply.
    const impatient = b.data.turns.state(id, { within: 4 * SECOND }).then(() => "told", (error: { kind?: string }) => error.kind);
    const told: string[] = [];
    void asked.then((now) => {
      if (now.running) told.push(now.text);
      void b.data.turns.follow(id, (e: TurnEvent) => {
        if ("text" in e) told.push(e.text);
        else if ("delta" in e) told.push(told.at(-1)! + e.delta);
      });
    });
    await vi.advanceTimersByTimeAsync((lost - 0.5) * SECOND);
    expect(await impatient).toBe("network");
    expect(told).toEqual([]);
    await until(() => ended(store, id), 5 * MINUTE);
    const kept = (await lastOf(b, id)).content;
    expect(kept).toBe(`${REPLY} ses sous.`);
    expect(told.length).toBeGreaterThan(1);
    grows(told, kept);
    expect(told.at(-1)).toBe(kept);
    expect(store.model.runs).toHaveLength(2);
    // What its prompt was made of is read after it: the reply ends as the page that sent it ends one.
    expect((await lastOf(b, id)).meta.context).toBeTruthy();
  });

  test("a stop asked while the window that takes the turn over waits for the story gives the hand back in time, and keeps the words that had come, joined", async () => {
    // The story is listed, and no read of it answers.
    const { store, b, id } = await takenOver((since, call) => (since < 40 * SECOND && call === "get" ? new Error("No link.") : null));
    void b.data.turns.state(id);
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    const asked = Date.now();
    const handed: (number | string | undefined)[] = [];
    void b.data.turns.stop(id, { within: 10 * SECOND }).then(() => handed.push(Date.now() - asked));
    // Asked how it stands meanwhile, the page is told that nothing answers, in time too.
    void b.data.turns.state(id, { within: 12 * SECOND }).catch((error: { kind?: string }) => handed.push(error.kind, Date.now() - asked));
    await vi.advanceTimersByTimeAsync(15 * SECOND);
    expect(handed).toEqual([10 * SECOND, "network", 12 * SECOND]);
    expect(await ended(store, id)).toBe(false);
    await until(() => ended(store, id), 5 * MINUTE);
    const reply = await lastOf(b, id);
    expect(reply.content).toBe(joinContinuation(REPLY, '"comme un'));
    expect(reply.meta.interrupted).toEqual([0]);
  });

  test.each([200, 1_000, 3_000])("a stop asked while the window that takes the turn over still reads its prompt shows the start that was held once, the host saying how the run stands %i ms later", async (late) => {
    const { store, b, id } = await takenOver(() => null);
    let seen: ReturnType<typeof shownTo> | null = null;
    b.before = (call, key) => {
      // The card and the memory are slow to come, and so is what the host says of the run.
      const wait = call === "get" && /^(char|f)\//.test(key) ? 2 * SECOND : call === "runStatus" ? late : 0;
      return wait ? new Promise((resolve) => setTimeout(resolve, wait)) : undefined;
    };
    // As the page does: how the turn stands, then its reply followed.
    void b.data.turns.state(id).then(() => (seen = shownTo(b, id)));
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(seen).toBeNull();
    void b.data.turns.stop(id);
    await until(() => ended(store, id), 5 * MINUTE);
    const reply = await lastOf(b, id);
    expect(reply.content).toBe(joinContinuation(REPLY, '"comme un'));
    expect(reply.meta.interrupted).toEqual([0]);
    const { texts } = seen!;
    grows(texts, reply.content);
    expect(texts.at(-1)).toBe(reply.content);
  });

  test("a window that takes the turn over and is refused the story for good leaves the reply as it was, stops the run and says why", async () => {
    const { store, b, id, before } = await takenOver(() => Object.assign(new Error("Refused."), { code: "invalid_path" }));
    expect(await b.data.turns.state(id)).toMatchObject({
      running: false, outcome: { message: "Refused.", mode: "continue", unwritten: before.id },
    });
    await until(() => ended(store, id));
    b.before = null;
    expect(await lastOf(b, id)).toEqual(before);
    expect(store.model.runs.at(-1)!.cancelledAt).not.toBeNull();
  });

  test.each([
    ["still in its message", 0],
    ["kept apart from its message since", 110_000],
  ])("another version shown meanwhile in a second window changes nothing of what is shown and kept, the version that goes on %s", async (_, size) => {
    const { store, a, id } = await answered();
    // Long enough, the two versions do not fit in one message: the one not shown goes apart.
    const long = Array.from({ length: Math.ceil(size / 8) }, (_, i) => `mot${i}`).join(" ");
    const [first, second] = [`${long} Un.`, `${long} ${REPLY}`].map((text) => text.trim());
    const b = await windowOn(store);
    const reply = await lastOf(b, id);
    await b.data.messages.update(reply.id, { content: first });
    store.model.queue("run", { pieces: [second] });
    await a.data.turns.start({ conversation_id: id, mode: "regenerate" });
    await until(() => ended(store, id));
    store.model.queue("run", { pieces: ['"comme un ', "homme qui ", "compte ses ", "sous. Puis il ", "les range."], every: 6 * SECOND });
    await more(a, id);
    const seen = shownTo(a, id);
    await until(async () => (await rootOf(store, id)).turn?.partial === '"comme un ');
    expect(await b.data.messages.update(reply.id, { active_index: 0 })).toMatchObject({ content: first });
    expect((await lastOf(b, id)).variants[1]).toBe(size ? "" : second);
    expect(await textOf(b, id)).toBe(second);
    const seenB = shownTo(b, id);
    await until(async () => (await rootOf(store, id)).turn?.partial.endsWith("compte ses ") === true);
    expect(await textOf(b, id)).toBe(`${second} ses`);
    // And in the window that takes the turn over.
    a.host.halt();
    const c = await windowOn(store, { window: a.host.id });
    expect(await textOf(c, id)).toBe(`${second} ses`);
    const seenC = shownTo(c, id);
    await until(() => seenC.over, 5 * MINUTE);
    const kept = await lastOf(c, id);
    expect(kept).toMatchObject({ active_index: 1, content: `${second} ses sous. Puis il les range.` });
    expect((await c.data.messages.update(reply.id, { active_index: 0 })).content).toBe(first);
    for (const { texts } of [seen, seenB, seenC]) grows(texts, kept.content);
  });

  /** More of a reply, longer than what is looked at of an echo, whose end is in the story while its
   *  turn is not let go yet. */
  async function writtenNotLetGo() {
    const { store, a, id } = await answered();
    const added = Array.from({ length: 90 }, (_, i) => `mot${i}`).join(" ");
    store.model.queue("run", { pieces: ["Puis : ", added], every: 5 * SECOND });
    await more(a, id);
    let written = false;
    a.host.afterCall = (call, key) => {
      if (call === "set" && key === `c/${id}`) written = true;
    };
    a.before = (call, key) => (written && call === "set" && key === `t/${id}` ? new Promise<void>(() => {}) : undefined);
    await until(async () => (await rootOf(store, id)).turn?.partial === "Puis : ");
    // The last words are in the root too, as on a page whose beat landed right before its end.
    await until(() => written);
    const root = await rootOf(store, id);
    const server = new FakeHost(store).storage;
    const line = (await server.list({ prefix: `t/${id}`, limit: 1 })).items[0];
    await server.set({ key: `t/${id}`, value: { ...root, turn: { ...root.turn!, partial: `Puis : ${added}` } }, metadata: line.metadata ?? {} });
    return { store, a, id, kept: `${REPLY} Puis : ${added}` };
  }

  test("more of a reply written and not let go yet is shown once by another window", async () => {
    const { store, id, kept } = await writtenNotLetGo();
    const b = await windowOn(store);
    expect((await lastOf(b, id)).content).toBe(kept);
    expect(await textOf(b, id)).toBe(kept);
    const seen = shownTo(b, id);
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(seen.texts).toEqual([kept]);
  });

  test("more of a reply written and not let go is only let go by a window that takes it over, even one that cannot read what its prompt was made of", async () => {
    const { store, a, id, kept } = await writtenNotLetGo();
    a.host.halt();
    const b = await windowOn(store, { window: a.host.id });
    b.before = (call, key) => {
      if (["get", "list"].includes(call) && /^(char|f)\//.test(key)) throw Object.assign(new Error("Refused."), { code: "invalid_path" });
    };
    expect(await b.data.turns.state(id)).toMatchObject({ running: false, outcome: null });
    // One look at the frames of its run, for what it took: nothing of the reply is read back.
    expect(b.calls.filter((call) => ["runStatus", "frames", "history"].includes(call))).toEqual(["frames"]);
    b.before = null;
    await until(() => ended(store, id));
    expect((await lastOf(b, id)).content).toBe(kept);
  });

  test("whoever follows a turn before it says which message it writes into is sent back to ask, and then shown the reply it goes on with", async () => {
    const { store, a, id } = await answered();
    const reply = await lastOf(a, id);
    store.model.queue("run", { pieces: ['"comme un homme ', "qui compte ", "ses sous."], every: 5 * SECOND });
    // What the turn reads is slow to come: until it does, nothing says which message it writes into.
    let open = () => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    a.before = (_, key) => (key === `f/${id}` ? gate : undefined);
    const going = more(a, id);
    await until(async () => (await rootOf(store, id)).turn !== null);
    const b = await windowOn(store);
    const early = [a, b].map((w) => shownTo(w, id));
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    open();
    await going;
    await until(() => early.every((seen) => seen.over));
    // Nothing of the reply's words under a message that is not it.
    for (const seen of early) expect(seen.texts).toEqual([""]);
    for (const w of [a, b]) expect(await w.data.turns.state(id)).toMatchObject({ running: true, message_id: reply.id, text: REPLY });
    const late = [a, b].map((w) => shownTo(w, id));
    await until(() => late.every((seen) => seen.over));
    for (const { texts } of late) grows(texts, `${REPLY} ses sous.`);
    expect((await lastOf(b, id)).content).toBe(`${REPLY} ses sous.`);
  });
});
