import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { TurnEvent, TurnState } from "@/types";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import { openWindow } from "./fake/window";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 10, 29, 10) });
});
afterEach(() => vi.useRealTimers());

/** A window, its modules, and every call it made, with the key each named. */
async function windowOn(store: FakeStore, options: { window?: string; skew?: number } = {}) {
  const { host, data } = await openWindow(store, options);
  const root = await import("./turnRoot");
  const story = await import("./story");
  const clock = await import("./clock");
  const calls: { call: Call; key: string }[] = [];
  const w = { host, data, root, story, clock, calls, before: null as ((call: Call, key: string) => void | Promise<void>) | null };
  host.beforeCall = async (call, key) => {
    calls.push({ call, key });
    await w.before?.(call, key);
  };
  return w;
}

type Win = Awaited<ReturnType<typeof windowOn>>;

const server = (store: FakeStore) => new FakeHost(store).storage;
type Root = { turn: { page: string; partial: string; reply_id: string; run_id: string } | null; last: Record<string, unknown> | null };
const rootOf = async (store: FakeStore, id: string) => (await server(store).get({ key: `t/${id}` })).value as Root;
const ended = async (store: FakeStore, id: string) => (await rootOf(store, id)).turn === null;

/** Lets the clock run, a tenth of a second at a time, until `done` says so, or `most` has passed. */
async function until(done: () => boolean | Promise<boolean>, most = 10 * MINUTE): Promise<void> {
  for (let ms = 0; ms < most; ms += 100) {
    if (await done()) return;
    await vi.advanceTimersByTimeAsync(100);
  }
  throw new Error("It never came.");
}

/** A card, a persona and a conversation with its greeting, made by window `a`. */
async function scene() {
  const store = new FakeStore();
  const a = await windowOn(store);
  const made = await a.data.characters.create({ name: "Ana", description: "A baker.", greeting: "Welcome." } as never);
  await a.data.personas.create({ name: "Alex", description: "" } as never);
  const convo = await a.data.conversations.create({ character_id: made.id, persona_id: null, model_id: null });
  return { store, a, id: convo.id };
}

const send = (w: Win, id: string, content: string, client_id?: string) =>
  w.data.turns.start({ conversation_id: id, mode: "send", content, ...(client_id ? { client_id } : {}) });
const messagesOf = async (w: Win, id: string) => (await w.story.read(id))!.messages;
const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i} `);

/** What a page showing the conversation does: asks how the turn stands, follows it while it
 *  runs, asks again; `text` is what it shows, `last` the last state it was given. */
function watch(w: Win, id: string) {
  const seen = { text: "", last: null as TurnState | null, over: false, stop: false };
  void (async () => {
    while (!seen.stop) {
      const state = await w.data.turns.state(id).catch(() => null);
      seen.last = state;
      if (state && !state.running) {
        seen.over = true;
        return;
      }
      if (state) seen.text = state.text;
      await w.data.turns.follow(id, (e: TurnEvent) => {
        seen.text = "text" in e ? e.text : "delta" in e ? seen.text + e.delta : seen.text;
      }).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, SECOND));
    }
  })();
  return seen;
}

/** Every page the root named for its turn, in order, sampled as the clock runs. */
function pagesOf(store: FakeStore, id: string) {
  const pages: string[] = [];
  const sample = async () => {
    const page = (await rootOf(store, id)).turn?.page;
    if (page && pages.at(-1) !== page) pages.push(page);
  };
  return { pages, sample };
}

describe("a reply taken back by the next window", () => {
  test("a reply whose window was closed is read back whole by the next one, and the model is asked once", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(60), every: 500 });
    await send(a, id, "Talk.");
    await until(async () => ((await rootOf(store, id)).turn?.partial ?? "").length > 20);
    a.host.halt();
    const b = await windowOn(store);
    const seen = watch(b, id);
    await until(() => seen.over, 5 * MINUTE);
    const whole = words(60).join("").trimEnd();
    expect((await messagesOf(b, id)).map((m) => m.content)).toEqual(["Welcome.", "Talk.", whole]);
    expect((await messagesOf(b, id)).at(-1)!.meta.interrupted).toBeUndefined();
    expect(seen.text.trimEnd()).toBe(whole);
    expect(store.model.runs).toHaveLength(1);
    expect((await rootOf(store, id)).last).toBeNull();
    // Its session goes once the reply is kept, as the page that asked would have closed it.
    await until(() => [...store.model.sessions.values()].every((s) => s.revoked));
  });

  test("a reply whose frames have expired is read in the session's history", async () => {
    const { store, a, id } = await scene();
    store.model.framesKeptMs = 30 * SECOND;
    store.model.queue("run", { pieces: words(40), every: 500 });
    await send(a, id, "Talk.");
    await until(async () => ((await rootOf(store, id)).turn?.partial ?? "").length > 20);
    a.host.halt();
    // The reply ends some twenty seconds later, and its frames go half a minute after that.
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    const b = await windowOn(store);
    b.calls.length = 0;
    const seen = watch(b, id);
    await until(() => seen.over, 5 * MINUTE);
    expect(b.calls.some((c) => c.call === "history")).toBe(true);
    expect((await messagesOf(b, id)).at(-1)!.content).toBe(words(40).join("").trimEnd());
    expect(store.model.runs).toHaveLength(1);
  });

  test("a reply whose session is revoked keeps what had arrived, cut short, and says why", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(200), every: 500 });
    await send(a, id, "Talk.");
    await until(async () => ((await rootOf(store, id)).turn?.partial ?? "").length > 20);
    a.host.halt();
    const kept = (await rootOf(store, id)).turn!.partial;
    // Past the time the host keeps the sessions of a window closed.
    await vi.advanceTimersByTimeAsync(16 * MINUTE);
    const b = await windowOn(store);
    const seen = watch(b, id);
    await until(() => seen.over, 5 * MINUTE);
    const reply = (await messagesOf(b, id)).at(-1)!;
    expect(reply).toMatchObject({ role: "assistant", content: kept.trimEnd(), meta: { interrupted: [0] } });
    expect((await rootOf(store, id)).last).toMatchObject({ kind: "window_closed", mode: "send" });
    expect(seen.last).toMatchObject({ running: false, outcome: { kind: "window_closed" } });
    expect(store.model.runs).toHaveLength(1);
  });

  test("a reply cut by a failure, whose page closed between writing it and letting the turn go, is only let go, and says why", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(20), every: 200, fail: { code: "APP_PROVIDER_ERROR", after: 10 } });
    await send(a, id, "Talk.");
    // The next write of the story is the reply's: the page closes as soon as it is made.
    a.host.afterCall = (call, key) => {
      if (call === "set" && key === `c/${id}`) a.host.halt();
    };
    await until(async () => (await server(store).get({ key: `c/${id}` }).then((g) => (g.value as { last_position: number }).last_position)) === 2);
    expect(await ended(store, id)).toBe(false);
    const b = await windowOn(store);
    b.calls.length = 0;
    const seen = watch(b, id);
    await until(() => seen.over, 5 * MINUTE);
    const contents = (await messagesOf(b, id)).map((m) => m.content);
    expect(contents).toEqual(["Welcome.", "Talk.", words(10).join("").trimEnd()]);
    expect((await messagesOf(b, id)).at(-1)!.meta.interrupted).toEqual([0]);
    expect((await rootOf(store, id)).last).toMatchObject({ kind: "model_error", mode: "send" });
    expect(seen.last).toMatchObject({ running: false, outcome: { kind: "model_error" } });
    // Written already: nothing is read back from the host.
    expect(b.calls.filter((c) => ["runStatus", "frames", "history"].includes(c.call))).toEqual([]);
    expect(store.model.runs).toHaveLength(1);
  });

  test("a turn whose page closed before its session was kept leaves the message waiting, and sends nothing", async () => {
    const { store, a, id } = await scene();
    a.before = (call) => {
      if (call === "session") a.host.halt();
    };
    void send(a, id, "Hello.");
    await until(async () => (await rootOf(store, id)).turn !== null);
    const b = await windowOn(store);
    const seen = watch(b, id);
    await until(() => seen.over, 5 * MINUTE);
    expect(store.model.runs).toHaveLength(0);
    expect(await ended(store, id)).toBe(true);
    expect((await rootOf(store, id)).last).toBeNull();
  });

  test("two windows that send together make one turn, and the other is refused with nothing stored", async () => {
    const { store, a, id } = await scene();
    const b = await windowOn(store);
    b.calls.length = 0;
    a.calls.length = 0;
    store.model.queue("run", { pieces: ["Once."], firstAfter: 5 * SECOND });
    const [one, two] = await Promise.allSettled([send(a, id, "From a."), send(b, id, "From b.")]);
    const refused = [one, two].filter((r) => r.status === "rejected");
    expect(refused).toHaveLength(1);
    expect((refused[0] as PromiseRejectedResult).reason).toMatchObject({ kind: "turn_running" });
    const loser = one.status === "rejected" ? a : b;
    expect(loser.calls.filter((c) => c.call === "set" && c.key.startsWith("c/"))).toEqual([]);
    expect(loser.calls.filter((c) => ["session", "run"].includes(c.call))).toEqual([]);
    await until(() => ended(store, id));
    const contents = (await messagesOf(a, id)).map((m) => m.content);
    expect(contents).toHaveLength(3);
    expect(contents[2]).toBe("Once.");
    expect(store.model.runs).toHaveLength(1);
  });

  test("two tabs of one window hand the reply over once, and never take it back", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(120), every: 500 });
    await send(a, id, "Talk.");
    // The run is under way and its stream kept in the root.
    await until(async () => ((await rootOf(store, id)).turn?.partial ?? "").length > 20);
    const b = await windowOn(store, { window: a.host.id });
    const { pages, sample } = pagesOf(store, id);
    const [seenA, seenB] = [watch(a, id), watch(b, id)];
    await until(async () => {
      await sample();
      return seenA.over && seenB.over;
    }, 5 * MINUTE);
    // Handed over once, from the first tab to the second.
    expect(pages).toHaveLength(2);
    expect(pages[1]).toBe(b.root.PAGE);
    expect(store.model.runs).toHaveLength(1);
    expect((await messagesOf(a, id)).map((m) => m.content)).toEqual(["Welcome.", "Talk.", words(120).join("").trimEnd()]);
  });

  test("a window reloaded takes its reply back at once, once its stream is kept", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(120), every: 500 });
    await send(a, id, "Talk.");
    await until(async () => ((await rootOf(store, id)).turn?.partial ?? "").length > 20);
    a.host.halt();
    const again = await windowOn(store, { window: a.host.id });
    expect(await again.data.turns.state(id)).toMatchObject({ running: true });
    // Taken over now, not once the page before it looks dead.
    await until(async () => (await rootOf(store, id)).turn?.page === again.root.PAGE, 5 * SECOND);
    await until(() => ended(store, id), 5 * MINUTE);
    expect((await messagesOf(again, id)).at(-1)!.content).toBe(words(120).join("").trimEnd());
    expect(store.model.runs).toHaveLength(1);
  });

  test("a send refused while the turn's page is gone takes that turn over, and the model is asked once", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(120), every: 500 });
    await send(a, id, "Talk.");
    await until(async () => ((await rootOf(store, id)).turn?.partial ?? "").length > 20);
    a.host.halt();
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    const b = await windowOn(store);
    // A window that knows the server's time, so that it can tell the turn's page is gone.
    await b.clock.serverTime();
    await expect(send(b, id, "Again.")).rejects.toMatchObject({ kind: "turn_running" });
    // Nothing else looks at the turn: the refused send alone takes it over, and ends it.
    await until(() => ended(store, id), 20 * SECOND);
    expect((await messagesOf(b, id)).map((m) => m.content)).toEqual(["Welcome.", "Talk.", words(120).join("").trimEnd()]);
    expect(store.model.runs).toHaveLength(1);
  });

  test("a send asked again under its client id, of a page that took the turn over, is given its message", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(120), every: 500 });
    const { user_message } = await send(a, id, "Talk.", "c1");
    await until(async () => ((await rootOf(store, id)).turn?.partial ?? "").length > 20);
    a.host.halt();
    const again = await windowOn(store, { window: a.host.id });
    await again.data.turns.state(id);
    await until(async () => (await rootOf(store, id)).turn?.page === again.root.PAGE, 5 * SECOND);
    expect((await send(again, id, "Talk.", "c1")).user_message!.id).toBe(user_message!.id);
    await expect(send(again, id, "Other.", "c2")).rejects.toMatchObject({ kind: "turn_running" });
    await until(() => ended(store, id), 5 * MINUTE);
    expect((await messagesOf(again, id)).map((m) => m.content)).toEqual(["Welcome.", "Talk.", words(120).join("").trimEnd()]);
    expect(store.model.runs).toHaveLength(1);
  });

  test("a page slow to prepare its turn is not taken for dead", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["At last."] });
    a.before = async (call) => {
      // Longer than a turn is given to look alive: the page beats meanwhile.
      if (call === "session") await new Promise((resolve) => setTimeout(resolve, 3 * MINUTE));
    };
    await send(a, id, "Hello.");
    const b = await windowOn(store);
    const { pages, sample } = pagesOf(store, id);
    const seen = watch(b, id);
    await until(async () => {
      await sample();
      return seen.over;
    }, 10 * MINUTE);
    expect(pages).toEqual([a.root.PAGE]);
    expect(store.model.runs).toHaveLength(1);
    expect(store.model.runs[0].window).toBe(a.host.id);
    expect((await messagesOf(b, id)).at(-1)!.content).toBe("At last.");
  });

  test("a window asleep for half an hour finds its reply", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(20), every: 500 });
    await send(a, id, "Talk.");
    await until(async () => ((await rootOf(store, id)).turn?.partial ?? "").length > 5);
    // The phone is locked: its calls wait, the stream it reads says nothing more.
    a.host.sleep();
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    a.host.wake();
    const seen = watch(a, id);
    await until(() => seen.over, 5 * MINUTE);
    expect((await messagesOf(a, id)).at(-1)!.content).toBe(words(20).join("").trimEnd());
    expect((await rootOf(store, id)).last).toBeNull();
    expect(store.model.runs).toHaveLength(1);
  });

  test("a page whose clock is two hours ahead does not take over a live turn", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(120), every: 500 });
    await send(a, id, "Talk.");
    const b = await windowOn(store, { skew: 2 * HOUR });
    const { pages, sample } = pagesOf(store, id);
    const seen = watch(b, id);
    await until(async () => {
      await sample();
      return seen.over;
    }, 5 * MINUTE);
    expect(pages).toEqual([a.root.PAGE]);
    expect(store.model.runs).toHaveLength(1);
    expect((await messagesOf(b, id)).at(-1)!.content).toBe(words(120).join("").trimEnd());
  });

  test("another window follows a turn by its listing, reads the root only when it moved, and ends once its page is gone", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(10), firstAfter: 4 * SECOND, every: 2 * SECOND });
    await send(a, id, "Talk.");
    const b = await windowOn(store);
    const counted = { gets: 0, lists: 0, reading: 0, twice: false };
    const get = b.host.storage.get.bind(b.host.storage);
    b.host.storage.get = async (args) => {
      if (args.key !== `t/${id}`) return get(args);
      counted.gets++;
      if (++counted.reading > 1) counted.twice = true;
      try {
        return await get(args);
      } finally {
        counted.reading--;
      }
    };
    const list = b.host.storage.list.bind(b.host.storage);
    b.host.storage.list = (args) => {
      if (args.prefix === `t/${id}`) counted.lists++;
      return list(args);
    };
    const events: TurnEvent[] = [];
    let over = false;
    void b.data.turns.follow(id, (e) => events.push(e)).then(() => (over = true));
    await until(async () => ((await rootOf(store, id)).turn?.partial ?? "").length > 10);
    // The page dies: its root moves no more.
    a.host.halt();
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    const at = { ...counted };
    await until(() => over, 2 * MINUTE);
    expect(events[0]).toEqual({ text: "" });
    expect(events.slice(1, -1).every((e) => "delta" in e)).toBe(true);
    expect(events.at(-1)).toEqual({ end: true });
    const text = events.reduce((t, e) => ("text" in e ? e.text : "delta" in e ? t + e.delta : t), "");
    expect(words(10).join("").startsWith(text) && text.length > 10).toBe(true);
    // A listing every beat while the root stood still, and never a read: then, its page gone, the end.
    expect(counted.lists - at.lists).toBeGreaterThan(20);
    expect(counted.gets).toBe(at.gets);
    expect(counted.twice).toBe(false);
  });

  test("a continue followed from another window shows the version it continues, then its words", async () => {
    const { store, a, id } = await scene();
    const greeting = (await messagesOf(a, id))[0];
    const live = await rootOf(store, id);
    const turn = {
      client_id: null, mode: "continue", reply_id: "r".repeat(32),
      base: { target: greeting.id, at: 0, index: 0, answering: null, answering_at: null },
      session: null, run_id: "u".repeat(32), stream_id: null, model: "m", names: { char: "Ana", user: "Alex" }, cut_at: [],
      partial: "", beat: 0, page: "elsewhere", window: "elsewhere",
    };
    const write = (partial: string, beat: number) =>
      server(store).set({ key: `t/${id}`, value: { ...live, turn: { ...turn, partial, beat } }, metadata: { run: turn.run_id } });
    await write("", 0);
    const b = await windowOn(store);
    expect(await b.data.turns.state(id)).toMatchObject({ running: true, message_id: turn.reply_id, text: "Welcome." });
    let text = "";
    const following = b.data.turns.follow(id, (e) => {
      text = "text" in e ? e.text : "delta" in e ? text + e.delta : text;
    });
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    await write("And more.", 1);
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    expect(text).toBe("Welcome. And more.");
    await server(store).set({ key: `t/${id}`, value: { turn: null, last: null }, metadata: { run: null } });
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    await following;
  });
});
