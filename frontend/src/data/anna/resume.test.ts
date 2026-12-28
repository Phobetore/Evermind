import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { closedWindowSpeaksOf } from "@/lib/cutShort";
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
type Root = { turn: { page: string; partial: string; reply_id: string; run_id: string; session: string | null } | null; last: Record<string, unknown> | null };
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

/** A storage error with a code, as the host gives one, that the page does not try again. */
const refusal = () => Object.assign(new Error("Refused."), { code: "invalid_path" });

/** Holds window `w` still from the moment its takeover of the turn lands in the root: its next
 *  call waits until `open` is called. `reached` once it waits. */
function pauseAfterTakeover(w: Win, store: FakeStore, id: string) {
  let open = () => {};
  const gate = new Promise<void>((resolve) => (open = resolve));
  const at = { landed: false, reached: false, open: () => open() };
  w.host.afterCall = async (call, key) => {
    if (!at.landed && call === "set" && key === `t/${id}` && (await rootOf(store, id)).turn?.page === w.root.PAGE) at.landed = true;
  };
  w.before = async () => {
    if (!at.landed || at.reached) return;
    at.reached = true;
    await gate;
  };
  return at;
}

/** A reply under way whose page closed a while ago, and another window that knows the server's
 *  time, so that it can tell. */
async function closedMidReply() {
  const { store, a, id } = await scene();
  store.model.queue("run", { pieces: words(120), every: 500 });
  await send(a, id, "Talk.", "c1");
  await until(async () => ((await rootOf(store, id)).turn?.partial ?? "").length > 20);
  a.host.halt();
  await vi.advanceTimersByTimeAsync(70 * SECOND);
  const b = await windowOn(store);
  await b.clock.serverTime();
  return { store, a, b, id };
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

  test("a new version, and more of a reply, whose window was closed are written once by the next one, and the model asked once each", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["First."] });
    await send(a, id, "Talk.");
    await until(async () => (await rootOf(store, id)).turn === null);
    store.model.queue("run", { pieces: words(40), every: 500 });
    await a.data.turns.start({ conversation_id: id, mode: "regenerate" });
    await until(async () => ((await rootOf(store, id)).turn?.partial ?? "").length > 20);
    a.host.halt();
    const b = await windowOn(store);
    const seen = watch(b, id);
    await until(() => seen.over, 5 * MINUTE);
    const whole = words(40).join("").trimEnd();
    expect((await messagesOf(b, id))[2]).toMatchObject({ variants: ["First.", whole], active_index: 1 });
    expect(store.model.runs).toHaveLength(2);
    // Other words: those of the reply said again would add nothing to it.
    const more = words(80).slice(40);
    store.model.queue("run", { pieces: more, every: 500 });
    await b.data.turns.start({ conversation_id: id, mode: "continue" });
    await until(async () => ((await rootOf(store, id)).turn?.partial ?? "").length > 20);
    b.host.halt();
    const c = await windowOn(store);
    const after = watch(c, id);
    await until(() => after.over, 5 * MINUTE);
    const reply = (await messagesOf(c, id))[2];
    expect(reply.variants).toEqual(["First.", `${whole} ${more.join("").trimEnd()}`]);
    expect(store.model.runs).toHaveLength(3);
    expect(await messagesOf(c, id)).toHaveLength(3);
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
    // Written already: nothing of it is read back from the host, whose frames are looked at once for what it took.
    expect(b.calls.filter((c) => ["runStatus", "frames", "history"].includes(c.call)).map((c) => c.call)).toEqual(["frames"]);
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
    // The message being written is the reply it continues, as the server names it.
    expect(await b.data.turns.state(id)).toMatchObject({ running: true, message_id: greeting.id, text: "Welcome." });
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

  test.each([["fast", 0], ["slow", 3]])("a window come back to while the message is still being written follows the reply, and has the message as soon as it is in the story: the root's writes %s", async (_, slow) => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(60), every: 500 });
    let written = false;
    a.before = async (call, key) => {
      // A beat may be on its way as the message lands.
      if (call === "set" && key === `t/${id}`) await new Promise((resolve) => setTimeout(resolve, slow * SECOND));
      if (call !== "set" || key !== `c/${id}` || written) return;
      written = true;
      await new Promise((resolve) => setTimeout(resolve, 7 * SECOND));
    };
    let sent = 0;
    void send(a, id, "Talk.").then(() => (sent = Date.now()));
    await until(async () => (await rootOf(store, id)).turn !== null);
    const b = await windowOn(store);
    const before = (await b.data.turns.state(id)) as { running: boolean; message_id: string };
    expect(before.running).toBe(true);
    expect((await messagesOf(b, id)).map((m) => m.content)).toEqual(["Welcome."]);
    let over = false;
    const following = b.data.turns.follow(id, (event) => (over ||= "end" in event));
    // In the page that writes it, another reader is told at once.
    let here = 0;
    void a.data.turns.follow(id, (event) => (here ||= "end" in event ? Date.now() : 0));
    await until(() => sent > 0, 20 * SECOND);
    expect(sent - here).toBeLessThan(SECOND);
    expect((await a.data.turns.state(id)) as object).toMatchObject({ running: true, message_id: (await rootOf(store, id)).turn!.reply_id });
    await until(() => over, 20 * SECOND);
    await following;
    // At its page's next beat, and this one's next look.
    expect(Date.now() - sent).toBeLessThanOrEqual((5 + 2 * slow) * SECOND);
    // Named anew, which has the page read the story again.
    const after = (await b.data.turns.state(id)) as { running: boolean; message_id: string };
    expect(after).toMatchObject({ running: true, message_id: (await rootOf(store, id)).turn!.reply_id });
    expect(after.message_id).not.toBe(before.message_id);
    expect((await messagesOf(b, id)).map((m) => m.content)).toEqual(["Welcome.", "Talk."]);
    // And not again: followed to its end.
    let ends = 0;
    void b.data.turns.follow(id, (event) => (ends += "end" in event ? 1 : 0));
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(ends).toBe(0);
    await until(() => ended(store, id), 5 * MINUTE);
  });

  test("a reply taken over tells how its prompt was built, as the page that sent it would have", async () => {
    const whole = await scene();
    whole.store.model.queue("run", { pieces: words(120), every: 500 });
    await send(whole.a, whole.id, "Talk.", "c1");
    await until(() => ended(whole.store, whole.id), 5 * MINUTE);
    const context = (await messagesOf(whole.a, whole.id)).at(-1)!.meta.context;
    expect(context).toBeTruthy();
    const { store, b, id } = await closedMidReply();
    const seen = watch(b, id);
    await until(() => seen.over, 5 * MINUTE);
    expect((await messagesOf(b, id)).at(-1)!.meta.context).toEqual(context);
    expect(store.model.runs).toHaveLength(1);
  });

  test("a reply taken over by a page that could not read its story is written whole, without the figures of its prompt", async () => {
    const { store, b, id } = await closedMidReply();
    const at = pauseAfterTakeover(b, store, id);
    b.before = async (call) => {
      // The first call after the takeover reads what the turn read: refused.
      if (!at.landed || at.reached) return;
      at.reached = true;
      if (call === "list" || call === "get") throw refusal();
    };
    const seen = watch(b, id);
    await until(() => seen.over, 5 * MINUTE);
    expect(at.reached).toBe(true);
    const reply = (await messagesOf(b, id)).at(-1)!;
    expect(reply.content).toBe(words(120).join("").trimEnd());
    expect(reply.meta.context).toBeUndefined();
    expect(reply.meta.perf).toBeTruthy();
    expect(store.model.runs).toHaveLength(1);
  });

  test("a run the host never had, its page closed as it sent it, ends saying the window was closed", async () => {
    const { store, a, id } = await scene();
    a.before = (call) => {
      if (call === "run") a.host.halt();
    };
    void send(a, id, "Hello.");
    await until(async () => (await rootOf(store, id)).turn?.session != null && a.calls.some((c) => c.call === "run"));
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    const b = await windowOn(store);
    const seen = watch(b, id);
    await until(() => seen.over, 5 * MINUTE);
    expect(store.model.runs).toHaveLength(0);
    expect((await rootOf(store, id)).last).toMatchObject({ kind: "window_closed", mode: "send" });
    expect((await messagesOf(b, id)).at(-1)!.meta.unanswered).toMatchObject({ kind: "window_closed" });
  });

  test.each(["send", "regenerate", "continue"] as const)(
    "a %s lost whole with its window is said of the newest message, and of nothing once the story is cut back", async (mode) => {
      const { store, a, id } = await scene();
      store.model.queue("run", { pieces: ["First."] });
      await send(a, id, "Hello.");
      await until(() => ended(store, id));
      a.calls.length = 0;
      a.before = (call) => {
        if (call === "run") a.host.halt();
      };
      void a.data.turns.start({ conversation_id: id, mode, ...(mode === "send" ? { content: "More." } : {}) });
      await until(() => a.calls.some((c) => c.call === "run"));
      await vi.advanceTimersByTimeAsync(70 * SECOND);
      const b = await windowOn(store);
      const seen = watch(b, id);
      await until(() => seen.over, 5 * MINUTE);
      const state = seen.last as Extract<TurnState, { running: false }>;
      const messages = await messagesOf(b, id);
      const newest = messages.at(-1)!;
      expect(newest.content).toBe(mode === "send" ? "More." : "First.");
      expect(state.outcome).toMatchObject({ kind: "window_closed", mode, unwritten: newest.id });
      expect(closedWindowSpeaksOf(state.outcome!.unwritten, newest)).toBe(true);
      expect(closedWindowSpeaksOf(state.outcome!.unwritten, messages.at(-2))).toBe(false);
    },
  );

  test("a closed window's end that kept what had come names no message: its version's mark says it", async () => {
    const { b, id } = await closedMidReply();
    // Past the time the host keeps the sessions of a window closed.
    await vi.advanceTimersByTimeAsync(16 * MINUTE);
    const seen = watch(b, id);
    await until(() => seen.over, 5 * MINUTE);
    const { outcome } = seen.last as Extract<TurnState, { running: false }>;
    expect(outcome).toMatchObject({ kind: "window_closed" });
    expect(outcome).not.toHaveProperty("unwritten");
    const newest = (await messagesOf(b, id)).at(-1)!;
    expect(newest.meta.interrupted).toEqual([0]);
    expect(closedWindowSpeaksOf(outcome!.unwritten, newest)).toBe(true);
  });

  test("a second ask whose page went before its stream was named is read back whole by the next window", async () => {
    const { store, a, id } = await scene();
    // The first run ends with nothing, and the one asked after it still waits for its model.
    store.model.queue(
      "run", { pieces: [], firstAfter: 8 * SECOND }, { pieces: ["Late ", "reply."], firstAfter: 3 * MINUTE, namedLate: true },
    );
    a.host.afterCall = (call) => {
      if (call === "run" && store.model.runs.length === 2) a.host.halt();
    };
    await send(a, id, "Hello.");
    await until(() => store.model.runs.length === 2);
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    const b = await windowOn(store);
    const seen = watch(b, id);
    await until(() => seen.over, 10 * MINUTE);
    expect((await messagesOf(b, id)).map((m) => m.content)).toEqual(["Welcome.", "Hello.", "Late reply."]);
    expect((await rootOf(store, id)).last).toBeNull();
    expect(store.model.runs).toHaveLength(2);
  });

  test("a send refused while another page leads, its listing failing, is taken as alive and joins under its client id", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(120), every: 500 });
    const { user_message } = await send(a, id, "Talk.", "c1");
    await until(async () => ((await rootOf(store, id)).turn?.partial ?? "").length > 20);
    const b = await windowOn(store);
    await b.clock.serverTime();
    // Unknown whether the page lives: never taken for gone.
    b.before = (call, key) => {
      if (call === "list" && key === `t/${id}`) throw refusal();
    };
    expect((await send(b, id, "Talk.", "c1")).user_message!.id).toBe(user_message!.id);
    b.before = null;
    await until(() => ended(store, id), 5 * MINUTE);
    expect((await rootOf(store, id)).last).toBeNull();
    expect(store.model.runs).toHaveLength(1);
    expect(store.model.runs[0].window).toBe(a.host.id);
  });

  test("a follower waits for a takeover under way, then follows the turn from the page, not by its listing", async () => {
    const { store, b, id } = await closedMidReply();
    const at = pauseAfterTakeover(b, store, id);
    const asked = b.data.turns.state(id);
    await until(() => at.reached);
    let text = "";
    let over = false;
    const following = b.data.turns.follow(id, (e) => {
      text = "text" in e ? e.text : "delta" in e ? text + e.delta : text;
    }).then(() => (over = true));
    await vi.advanceTimersByTimeAsync(SECOND);
    const from = b.calls.length;
    at.open();
    await asked;
    await until(() => over, 5 * MINUTE);
    await following;
    expect(text).toBe(words(120).join(""));
    // Told by the page that leads it: the root is never listed for it.
    expect(b.calls.slice(from).filter((c) => c.call === "list" && c.key === `t/${id}`)).toEqual([]);
  });

  test("how a turn stands, asked while a takeover is under way, is told once it is done", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(20), every: 200, fail: { code: "APP_PROVIDER_ERROR", after: 10 } });
    await send(a, id, "Talk.");
    a.host.afterCall = (call, key) => {
      if (call === "set" && key === `c/${id}`) a.host.halt();
    };
    await until(async () => (await server(store).get({ key: `c/${id}` }).then((g) => (g.value as { last_position: number }).last_position)) === 2);
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    const b = await windowOn(store);
    await b.clock.serverTime();
    const at = pauseAfterTakeover(b, store, id);
    const first = b.data.turns.state(id);
    await until(() => at.reached);
    const second = b.data.turns.state(id);
    await vi.advanceTimersByTimeAsync(SECOND);
    at.open();
    expect(await first).toMatchObject({ running: false, outcome: { kind: "model_error" } });
    expect(await second).toMatchObject({ running: false, outcome: { kind: "model_error" } });
  });

  test("a send asked again under its client id while this page takes the turn over joins it", async () => {
    const { store, b, id } = await closedMidReply();
    const sent = (await messagesOf(b, id)).at(-1)!;
    const at = pauseAfterTakeover(b, store, id);
    const asked = b.data.turns.state(id);
    await until(() => at.reached);
    const again = send(b, id, "Talk.", "c1");
    await vi.advanceTimersByTimeAsync(SECOND);
    at.open();
    expect((await again).user_message!.id).toBe(sent.id);
    await asked;
    await until(() => ended(store, id), 5 * MINUTE);
    expect((await messagesOf(b, id)).map((m) => m.content)).toEqual(["Welcome.", "Talk.", words(120).join("").trimEnd()]);
    expect(store.model.runs).toHaveLength(1);
  });

  test("a follower ends by its listing alone once the root names another run", async () => {
    const { store, id } = await scene();
    const live = await rootOf(store, id);
    const turn = {
      client_id: null, mode: "send", reply_id: "r".repeat(32),
      base: { target: null, at: null, index: 0, answering: null, answering_at: null },
      session: null, run_id: "u".repeat(32), stream_id: null, model: "m", names: { char: "Ana", user: "Alex" }, cut_at: [],
      partial: "Some.", beat: 0, page: "elsewhere", window: "elsewhere",
    };
    await server(store).set({ key: `t/${id}`, value: { ...live, turn }, metadata: { run: turn.run_id } });
    const b = await windowOn(store);
    let over = false;
    const following = b.data.turns.follow(id, () => {}).then(() => (over = true));
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    const other = { ...turn, run_id: "v".repeat(32), partial: "" };
    await server(store).set({ key: `t/${id}`, value: { ...live, turn: other }, metadata: { run: other.run_id } });
    const from = b.calls.length;
    await until(() => over, 10 * SECOND);
    await following;
    expect(b.calls.slice(from).filter((c) => c.call === "get" && c.key === `t/${id}`)).toEqual([]);
  });

  test("a follower of the turn, as this page takes it over, does not take this page's own turn for gone", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(120), every: 500 });
    await send(a, id, "Talk.");
    await until(async () => ((await rootOf(store, id)).turn?.partial ?? "").length > 20);
    a.host.halt();
    const b = await windowOn(store);
    await b.clock.serverTime();
    let text = "";
    const ends: number[] = [];
    void b.data.turns.follow(id, (e) => {
      text = "text" in e ? e.text : "delta" in e ? text + e.delta : text;
      if ("end" in e) ends.push(Date.now());
    });
    await vi.advanceTimersByTimeAsync(50 * SECOND);
    // The follower's next listing waits while this page takes the turn over, and its first read
    // after the takeover waits too.
    const gates = { listing: "idle" as "idle" | "armed" | "held" | "open", takenAt: null as number | null };
    let openListing = () => {};
    let openTakeover = () => {};
    const listingGate = new Promise<void>((resolve) => (openListing = resolve));
    const takeoverGate = new Promise<void>((resolve) => (openTakeover = resolve));
    let landed = false;
    let paused = false;
    b.host.afterCall = async (call, key) => {
      if (!landed && call === "set" && key === `t/${id}` && (await rootOf(store, id)).turn?.page === b.root.PAGE) landed = true;
    };
    b.before = async (call, key) => {
      if (gates.listing === "armed" && call === "list" && key === `t/${id}`) {
        gates.listing = "held";
        await listingGate;
        return;
      }
      if (landed && !paused) {
        paused = true;
        await takeoverGate;
      }
    };
    gates.listing = "armed";
    await until(() => gates.listing === "held", 5 * SECOND);
    await vi.advanceTimersByTimeAsync(20 * SECOND);
    const asked = b.data.turns.state(id);
    await until(() => paused, 5 * SECOND);
    openListing();
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(ends).toEqual([]);
    openTakeover();
    await asked;
    await until(() => ended(store, id), 5 * MINUTE);
    await until(() => ends.length > 0, 10 * SECOND);
    expect(ends).toHaveLength(1);
    expect((await messagesOf(b, id)).at(-1)!.content).toBe(words(120).join("").trimEnd());
    expect(store.model.runs).toHaveLength(1);
  });
});

describe("a root of a turn written by hand, or broken", () => {
  const TURN = {
    client_id: null, mode: "send", reply_id: "r".repeat(32),
    base: { target: null, at: null, index: 0, answering: "a".repeat(32), answering_at: 1 },
    session: null, run_id: "u".repeat(32), stream_id: null, model: "m", names: { char: "Ana", user: "Alex" }, cut_at: ["\nAlex:"],
    partial: "Some.", seconds: 1.5, thinking: false, asked: { at: "2026-11-29T10:00:00.000+00:00", day: "2026-11-29", attempt: 0, tokens_in: 900 },
    beat: 0, page: "elsewhere", window: "elsewhere",
  };
  const END = { kind: "model_error", message: "Failed.", mode: "send" };
  const put = (store: FakeStore, id: string, value: unknown) =>
    server(store).set({ key: `t/${id}`, value, metadata: { run: "u".repeat(32), reply: "r".repeat(32), page: "elsewhere", window: "elsewhere" } });

  test("a root as this edition writes it is read, its turn and its end", async () => {
    const { store, id } = await scene();
    await put(store, id, { turn: TURN, last: null });
    const b = await windowOn(store);
    expect(await b.data.turns.state(id)).toMatchObject({ running: true, text: "Some." });
    for (const last of [END, { ...END, reason: "filter", resource: "conversation", unwritten: null }]) {
      await put(store, id, { turn: null, last });
      expect(await b.data.turns.state(id)).toMatchObject({ running: false, outcome: last });
    }
    // From before turns said how long they ran, whether their model reasons and what was asked of it.
    const { seconds, thinking, asked, ...before } = TURN;
    void [seconds, thinking, asked];
    await put(store, id, { turn: before, last: null });
    expect(await b.data.turns.state(id)).toMatchObject({ running: true, text: "Some." });
  });

  test.each<[string, unknown]>([
    ["a turn that only names its run", { turn: { run_id: "x" }, last: null }],
    ["a turn whose words are gone", { turn: { ...TURN, partial: null }, last: null }],
    ["a turn and an end both broken", { turn: { run_id: 5, partial: null }, last: { kind: 42 } }],
    ["an end broken", { turn: null, last: { kind: 42, message: {} } }],
    ...["client_id", "mode", "reply_id", "base", "session", "run_id", "stream_id", "model", "names", "cut_at", "partial", "seconds", "thinking",
      "capped", "placed", "beat", "page", "window"].map((field): [string, unknown] => [`a turn whose ${field} is of another kind`, { turn: { ...TURN, [field]: { odd: 1 } }, last: null }]),
    ...["target", "at", "index", "answering", "answering_at"].map((field): [string, unknown] =>
      [`a turn whose base has an odd ${field}`, { turn: { ...TURN, base: { ...TURN.base, [field]: [] } }, last: null }]),
    ...["char", "user"].map((field): [string, unknown] => [`a turn with an odd name, ${field}`, { turn: { ...TURN, names: { ...TURN.names, [field]: 3 } }, last: null }]),
    ["a turn with an odd mark", { turn: { ...TURN, cut_at: [3] }, last: null }],
    ...["kind", "message", "mode", "reason", "resource", "unwritten"].map((field): [string, unknown] =>
      [`an end whose ${field} is of another kind`, { turn: null, last: { ...END, [field]: { odd: 1 } } }]),
  ])("is no turn, the story opens, and the next message gets its reply: %s", async (_, value) => {
    const { store, a, id } = await scene();
    await put(store, id, value);
    const b = await windowOn(store);
    expect(await b.data.turns.state(id)).toMatchObject({ running: false, outcome: null });
    expect((await b.data.conversations.get(id)).messages!.map((m) => m.content)).toEqual(["Welcome."]);
    let over = false;
    void b.data.turns.follow(id, (event) => (over ||= "end" in event));
    await until(() => over, 10 * SECOND);
    store.model.queue("run", { pieces: ["Fresh bread."] });
    await send(a, id, "Hello?");
    await until(() => ended(store, id));
    expect((await messagesOf(b, id)).map((m) => m.content)).toEqual(["Welcome.", "Hello?", "Fresh bread."]);
  });

  // It serves the line of its call in Spending, and nothing of the reply: damaged, it must not cost her one.
  test.each<[string, unknown]>([
    ["null", null], ["a word", "yesterday"], ["a list", []], ["a date nobody reads", { ...TURN.asked, at: "yesterday" }], ["no date", { ...TURN.asked, at: undefined }],
    ["a day nobody reads", { ...TURN.asked, day: "yesterday" }], ["a day of years before", { ...TURN.asked, day: "1999-01-01" }], ["a day no calendar has", { ...TURN.asked, day: "2026-13-45" }],
    ["a day written another way", { ...TURN.asked, day: "2026-11-29T10:00" }], ["a year for a day", { ...TURN.asked, at: 2026, day: 2026 }],
    ["an instant that is a number", { ...TURN.asked, at: 2026, day: "2026-01-01" }], ["a call of 1999", { ...TURN.asked, at: "1999-01-01T10:00:00Z", day: "1999-01-01" }],
    ["a year of six figures", { ...TURN.asked, at: "+275760-09-12T10:00:00Z", day: "+275760-09-12" }],
    ["a year before the first", { ...TURN.asked, at: "-000001-06-15T10:00:00Z", day: "-000001-06-15" }],
    ["no rank", { ...TURN.asked, attempt: undefined }], ["half a rank", { ...TURN.asked, attempt: 0.5 }],
    ["a prompt counted as nothing", { ...TURN.asked, tokens_in: null }], ["a prompt counted below nothing", { ...TURN.asked, tokens_in: -5 }],
  ])("what a root says of when its call left is left out when it is %s, and the reply is read back all the same, with no line", async (_, asked) => {
    const { store, a, id } = await scene();
    a.before = (call, key) => (call === "set" && key.startsWith("spend/") ? new Promise(() => {}) : undefined);
    store.model.queue("run", { pieces: words(40), every: 500 });
    await send(a, id, "Talk.");
    await until(async () => ((await rootOf(store, id)).turn?.partial ?? "").length > 20);
    a.host.halt();
    const { turn } = await rootOf(store, id);
    await server(store).set({ key: `t/${id}`, value: { turn: { ...turn, asked }, last: null }, metadata: { run: turn!.run_id } });
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    const b = await windowOn(store);
    await b.clock.serverTime();
    const seen = watch(b, id);
    await until(() => seen.over, 5 * MINUTE);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect((await messagesOf(b, id)).at(-1)!.content).toBe(words(40).join("").trimEnd());
    expect((await rootOf(store, id)).last).toBeNull();
    expect((await server(store).list({ prefix: "spend/" })).items).toEqual([]);
  });

  test("a root whose end and whose word of its call are both broken is read with neither, its turn whole", async () => {
    const { store, id } = await scene();
    await put(store, id, { turn: { ...TURN, asked: 5 }, last: { kind: 42 } });
    const { asked, ...turn } = TURN;
    void asked;
    expect((await (await windowOn(store)).root.read(id))!.root).toEqual({ turn, last: null });
  });

  test("an end broken beside a turn under way takes nothing from that turn: no other page has it, and one reply is written", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(40), every: 500 }, { pieces: ["Asked twice."] });
    await send(a, id, "Talk.");
    await until(async () => ((await rootOf(store, id)).turn?.partial ?? "").length > 20);
    const b = await windowOn(store);
    const root = await rootOf(store, id);
    await server(store).set({ key: `t/${id}`, value: { ...root, last: { kind: 42 } }, metadata: { run: root.turn!.run_id } });
    expect(await b.data.turns.state(id)).toMatchObject({ running: true, message_id: root.turn!.reply_id });
    const other = { ...root.turn!, reply_id: "o".repeat(32), run_id: "o".repeat(32), page: b.root.PAGE };
    expect(await b.root.claim(id, other as never)).toMatchObject({ claimed: false, running: { run_id: root.turn!.run_id } });
    await expect(send(b, id, "And me?")).rejects.toMatchObject({ kind: "turn_running" });
    await until(() => ended(store, id));
    expect((await messagesOf(b, id)).map((m) => m.content)).toEqual(["Welcome.", "Talk.", words(40).join("").trimEnd()]);
    expect(store.model.runs).toHaveLength(1);
  });

  test("a root that breaks under the page that writes a reply ends its turn there, and the story is as it was", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(40), every: 500 });
    await send(a, id, "Talk.");
    await until(async () => ((await rootOf(store, id)).turn?.partial ?? "").length > 20);
    const b = await windowOn(store);
    let over = false;
    void b.data.turns.follow(id, (event) => (over ||= "end" in event));
    await vi.advanceTimersByTimeAsync(SECOND);
    const root = await rootOf(store, id);
    // Its listing still names the run: only the value says that it broke.
    await server(store).set({ key: `t/${id}`, value: { ...root, turn: { ...root.turn, partial: null } }, metadata: { run: root.turn!.run_id } });
    await until(() => over, MINUTE);
    expect(await b.data.turns.state(id)).toMatchObject({ running: false });
    await until(async () => (await a.data.turns.state(id)).running === false, MINUTE);
    expect((await messagesOf(b, id)).map((m) => m.content)).toEqual(["Welcome.", "Talk."]);
  });
});
