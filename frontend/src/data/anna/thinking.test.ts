import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { TurnEvent } from "@/types";
import { FakeHost, FakeStore } from "./fake/store";
import { openWindow } from "./fake/window";

// A person may wait long for a first word: the page knows whether the model reasons and since when
// the turn runs, in the window that writes the reply as in any other.

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 15, 10) });
});
afterEach(() => vi.useRealTimers());

async function windowOn(store: FakeStore, options: { window?: string } = {}) {
  const { host, data } = await openWindow(store, options);
  return { host, data, clock: await import("./clock") };
}
type Win = Awaited<ReturnType<typeof windowOn>>;

type Root = { turn: Record<string, unknown> | null; last: unknown };
const server = (store: FakeStore) => new FakeHost(store).storage;
const rootOf = async (store: FakeStore, id: string) => (await server(store).get({ key: `t/${id}` })).value as Root;
const ended = async (store: FakeStore, id: string) => (await rootOf(store, id)).turn === null;

async function until(done: () => boolean | Promise<boolean>, most = 10 * MINUTE): Promise<void> {
  for (let ms = 0; ms < most; ms += 100) {
    if (await done()) return;
    await vi.advanceTimersByTimeAsync(100);
  }
  throw new Error("It never came.");
}

async function scene() {
  const store = new FakeStore();
  const a = await windowOn(store);
  const card = await a.data.characters.create({ name: "Ana", description: "A baker.", greeting: "Welcome." } as never);
  const { id } = await a.data.conversations.create({ character_id: card.id, persona_id: null, model_id: null });
  return { store, a, id };
}

const send = (w: Win, id: string) => w.data.turns.start({ conversation_id: id, mode: "send", content: "Hello." });

/** How the turn stands, as window `w` says it while it runs. */
async function running(w: Win, id: string) {
  const now = await w.data.turns.state(id);
  if (!now.running) throw new Error("Nothing is being written.");
  return now;
}

/** Every event window `w` gets of the turn. */
function eventsOf(w: Win, id: string): TurnEvent[] {
  const events: TurnEvent[] = [];
  void w.data.turns.follow(id, (e) => events.push(e));
  return events;
}

describe("while a reply is waited for", () => {
  test("a reader is told once that the model thinks and nothing of what, in the window that writes as in another", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["mot0 ", "mot1 ", "mot2 "], reasons: true, firstAfter: 8 * SECOND, every: 3 * SECOND });
    await send(a, id);
    const b = await windowOn(store);
    const all = [eventsOf(a, id), eventsOf(b, id)];
    await until(() => all.every((events) => events.some((e) => "end" in e)));
    for (const events of all) {
      expect(events[0]).toEqual({ text: "" });
      // Told before its first word, and once.
      expect(events[1]).toEqual({ thinking: true });
      expect(events.filter((e) => "thinking" in e)).toHaveLength(1);
    }
    expect(all[0].flatMap((e) => ("delta" in e ? [e.delta] : [])).join("")).toBe("mot0 mot1 mot2 ");
  });

  test("a reader who comes once it thinks is told at once", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["At last."], reasons: true, firstAfter: 30 * SECOND });
    await send(a, id);
    await until(async () => (await rootOf(store, id)).turn?.thinking === true);
    const b = await windowOn(store);
    for (const w of [a, b]) {
      const events = eventsOf(w, id);
      await vi.advanceTimersByTimeAsync(500);
      expect(events).toEqual([{ text: "" }, { thinking: true }]);
    }
    await until(() => ended(store, id));
  });

  test("a model that does not reason is never said to", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["Here."], firstAfter: 10 * SECOND });
    await send(a, id);
    const events = eventsOf(a, id);
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(await running(a, id)).toMatchObject({ thinking: false });
    expect(await running(await windowOn(store), id)).toMatchObject({ thinking: false });
    await until(() => ended(store, id));
    expect(events.some((e) => "thinking" in e)).toBe(false);
  });

  test("a model that writes its thinking into the reply is said to think, in both windows", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["<think>", "Hm, ", "bread.", "</think>", "Fresh bread."], every: 5 * SECOND });
    await send(a, id);
    const events = eventsOf(a, id);
    const b = await windowOn(store);
    await until(async () => String((await rootOf(store, id)).turn?.partial).startsWith("<think>Hm"));
    for (const w of [a, b]) expect(await running(w, id)).toMatchObject({ thinking: true });
    await until(() => ended(store, id));
    expect(events.filter((e) => "thinking" in e)).toHaveLength(1);
  });

  test("the state says whether the model thinks and since when, counted from the turn's start, in the window that writes as in another", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["At last."], reasons: true, firstAfter: 60 * SECOND });
    const began = Date.now();
    await send(a, id);
    await vi.advanceTimersByTimeAsync(2_500);
    const seconds = () => (Date.now() - began) / SECOND;
    const own = await running(a, id);
    expect(own.thinking).toBe(true);
    expect(own.seconds).toBeCloseTo(seconds(), 1);
    // To a tenth, as the server says it.
    expect(own.seconds).toBe(Math.round(own.seconds! * 10) / 10);
    const b = await windowOn(store);
    const other = await running(b, id);
    expect(other.thinking).toBe(true);
    // As of the last beat, two seconds ago at most.
    expect(Math.abs(other.seconds! - seconds())).toBeLessThanOrEqual(2.5);
    // Read again while its root stays as it was, it counts on by itself.
    a.host.halt();
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    const first = await running(b, id);
    await vi.advanceTimersByTimeAsync(20 * SECOND);
    expect((await running(b, id)).seconds! - first.seconds!).toBeCloseTo(20, 0);
  });

  test("another window counts as the one that writes does, beat after beat and from one turn to the next", async () => {
    const { store, a, id } = await scene();
    const b = await windowOn(store);
    const beatOf = async () => (await rootOf(store, id)).turn?.beat as number | undefined;
    let last = -1;
    for (const turn of [1, 2]) {
      store.model.queue("run", { pieces: ["At last."], firstAfter: 90 * SECOND });
      await send(a, id);
      // The second is first read at the count of beats the first was last read at.
      if (turn === 2) await until(async () => (await beatOf()) === last);
      for (let i = 0; i < 7; i++) {
        const [own, other] = [await running(a, id), await running(b, id)];
        last = (await beatOf())!;
        // As of the last beat, two seconds ago at most.
        expect(Math.abs(other.seconds! - own.seconds!), `turn ${turn}, after ${own.seconds} s`).toBeLessThanOrEqual(2.5);
        if (turn === 1 && i === 3) break;
        await vi.advanceTimersByTimeAsync(9_700);
      }
      await until(() => ended(store, id));
    }
  });

  test("a window that opens long after the root was last written counts from then, by the server's time", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["At last."], firstAfter: 5 * MINUTE });
    const began = Date.now();
    await send(a, id);
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    a.host.halt();
    await vi.advanceTimersByTimeAsync(40 * SECOND);
    const b = await windowOn(store);
    await b.clock.serverTime();
    expect((await running(b, id)).seconds).toBeCloseTo((Date.now() - began) / SECOND, 0);
  });

  test("a window that cannot tell the server's time counts from when it first read the root", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["At last."], firstAfter: 5 * MINUTE });
    await send(a, id);
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    a.host.halt();
    const b = await windowOn(store);
    b.host.beforeCall = (call, key) => {
      if (call === "set" && key === "meta/clock") throw Object.assign(new Error("Refused."), { code: "invalid_path" });
    };
    const first = await running(b, id);
    await vi.advanceTimersByTimeAsync(20 * SECOND);
    expect((await running(b, id)).seconds! - first.seconds!).toBeCloseTo(20, 0);
  });

  test("a window that takes the turn over goes on counting, and still says that the model thinks", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["At last."], reasons: true, firstAfter: 50 * SECOND });
    const began = Date.now();
    await send(a, id);
    await until(async () => (await rootOf(store, id)).turn?.thinking === true && (await rootOf(store, id)).turn?.stream_id != null);
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    a.host.halt();
    const b = await windowOn(store, { window: a.host.id });
    // Known from the root: the host, slow to say it again, has said nothing yet.
    let answers = () => {};
    const gate = new Promise<void>((resolve) => (answers = resolve));
    b.host.beforeCall = (call) => (call === "runStatus" || call === "frames" ? gate : undefined);
    expect(await running(b, id)).toMatchObject({ thinking: true });
    const events = eventsOf(b, id);
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(await running(b, id)).toMatchObject({ thinking: true });
    answers();
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    const now = await running(b, id);
    expect(now.thinking).toBe(true);
    // Said once, though what it reads back from the host says it again.
    expect(events.filter((e) => "thinking" in e)).toHaveLength(1);
    expect(Math.abs(now.seconds! - (Date.now() - began) / SECOND)).toBeLessThanOrEqual(2.5);
    // And its own beats say it to the next window.
    expect((await rootOf(store, id)).turn?.seconds).toBeGreaterThan(15);
    await until(() => ended(store, id), 3 * MINUTE);
  });

  test("a root from before turns said it says nothing of either, in another window or once taken over", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["At last."], firstAfter: 50 * SECOND });
    await send(a, id);
    await until(async () => (await rootOf(store, id)).turn?.stream_id != null);
    a.host.halt();
    const { turn, ...rest } = await rootOf(store, id);
    const { seconds, thinking, ...before } = turn!;
    expect([seconds, thinking]).toEqual([expect.any(Number), false]);
    const line = (await server(store).list({ prefix: `t/${id}`, limit: 1 })).items[0];
    const writes = (partial: string) =>
      server(store).set({ key: `t/${id}`, value: { ...rest, turn: { ...before, partial } }, metadata: line.metadata ?? {} });
    await writes("");
    const c = await windowOn(store);
    const other = await running(c, id);
    expect(other).not.toHaveProperty("seconds");
    expect(other).not.toHaveProperty("thinking");
    // Its words say it, when its model writes its thinking first.
    const events = eventsOf(c, id);
    await vi.advanceTimersByTimeAsync(SECOND);
    await writes("<think>Bread");
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    expect(await running(c, id)).toMatchObject({ thinking: true });
    expect(events.filter((e) => "thinking" in e)).toHaveLength(1);
    await writes("");
    const b = await windowOn(store, { window: a.host.id });
    expect(await running(b, id)).not.toHaveProperty("seconds");
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect((await rootOf(store, id)).turn).not.toHaveProperty("seconds");
    await until(() => ended(store, id), 3 * MINUTE);
  });
});
