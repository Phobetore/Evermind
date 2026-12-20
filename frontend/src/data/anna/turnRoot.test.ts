import { afterEach, describe, expect, test, vi } from "vitest";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import { openWindow } from "./fake/window";
import type { TurnRecord } from "./turnRoot";

const SECOND = 1_000;
const ID = "a".repeat(32);

afterEach(() => vi.useRealTimers());

/** A window, its turn root module, and the calls it makes. `window`: the host's id of a window
 *  opened again, as a reload does. */
async function windowOn(store: FakeStore, options: { window?: string } = {}) {
  const { host } = await openWindow(store, options);
  const root = await import("./turnRoot");
  const calls: { call: Call; key: string }[] = [];
  host.beforeCall = (call, key) => void calls.push({ call, key });
  return { host, root, calls };
}

/** A turn of the page `page` of window `window`. */
function record(page: string, window: string, change: Partial<TurnRecord> = {}): TurnRecord {
  return {
    client_id: null, mode: "send", reply_id: "r".repeat(32),
    base: { target: null, at: null, index: 0, answering: "u".repeat(32), answering_at: 1 },
    session: null, run_id: "1".repeat(32), stream_id: null, model: "m", names: { char: "Ana", user: "Alex" },
    cut_at: ["\nAlex:"], partial: "", beat: 0, page, window, ...change,
  };
}

/** What a key holds, without the list of writes `kv` keeps in it. */
const value = async (store: FakeStore, key: string) => {
  const { _ops, ...rest } = (await new FakeHost(store).storage.get({ key })).value as Record<string, unknown>;
  void _ops;
  return rest;
};
const metadata = async (store: FakeStore, key: string) =>
  (await new FakeHost(store).storage.list({ prefix: key })).items.find((i) => i.key === key)?.metadata;

describe("the root of a turn", () => {
  test("is born empty, once, and its listing names no run", async () => {
    const store = new FakeStore();
    const { root } = await windowOn(store);
    await root.seed(ID);
    await root.seed(ID);
    expect(await value(store, `t/${ID}`)).toEqual({ turn: null, last: null });
    expect(await metadata(store, `t/${ID}`)).toEqual({ run: null });
  });

  test("is taken by one page only, and its listing names the turn, its reply, its page and its window", async () => {
    const store = new FakeStore();
    const first = await windowOn(store);
    const second = await windowOn(store);
    await first.root.seed(ID);
    const mine = record(first.root.PAGE, first.root.WINDOW());
    expect(await first.root.claim(ID, mine)).toEqual({ claimed: true });
    expect(await second.root.claim(ID, record(second.root.PAGE, second.root.WINDOW(), { run_id: "2".repeat(32) })))
      .toEqual({ claimed: false, running: mine });
    expect(await metadata(store, `t/${ID}`)).toEqual({
      run: mine.run_id, reply: mine.reply_id, page: first.root.PAGE, window: first.host.id,
    });
    expect([...(await second.root.running())]).toEqual([ID]);
  });

  test("is not taken for a conversation that has none", async () => {
    const { root } = await windowOn(new FakeStore());
    await expect(root.claim(ID, record(root.PAGE, root.WINDOW()))).rejects.toMatchObject({ kind: "not_found" });
  });

  test("a beat counts one up while this page leads, and says when another leads, the turn ended, or the conversation went", async () => {
    const store = new FakeStore();
    const first = await windowOn(store);
    const second = await windowOn(store);
    await first.root.seed(ID);
    const mine = record(first.root.PAGE, first.root.WINDOW());
    await first.root.claim(ID, mine);
    expect(await first.root.beat(ID, mine.run_id, { partial: "Hel" })).toBe("kept");
    expect(await value(store, `t/${ID}`)).toMatchObject({ turn: { beat: 1, partial: "Hel" } });
    // The same turn beaten from another page is that page's loss.
    expect(await second.root.beat(ID, mine.run_id, { partial: "x" })).toBe("lost");
    expect(await first.root.beat(ID, "9".repeat(32), {})).toBe("ended");
    expect(await first.root.release(ID, mine.run_id, null)).toBe(true);
    expect(await first.root.beat(ID, mine.run_id, {})).toBe("ended");
    await new FakeHost(store).storage.delete({ key: `t/${ID}` });
    expect(await first.root.beat(ID, mine.run_id, {})).toBe("gone");
  });

  test("a beat the full storage refuses says so", async () => {
    const store = new FakeStore();
    const { root } = await windowOn(store);
    await root.seed(ID);
    const mine = record(root.PAGE, root.WINDOW());
    await root.claim(ID, mine);
    store.quota = 0;
    expect(await root.beat(ID, mine.run_id, { partial: "a".repeat(2_000) })).toBe("full");
  });

  test("a release ends only the turn it names, with how it ended", async () => {
    const store = new FakeStore();
    const { root } = await windowOn(store);
    await root.seed(ID);
    const mine = record(root.PAGE, root.WINDOW());
    await root.claim(ID, mine);
    const last = { kind: "model_empty", message: "x", mode: "send" as const };
    expect(await root.release(ID, "9".repeat(32), last)).toBe(false);
    expect(await root.release(ID, mine.run_id, last)).toBe(true);
    expect(await value(store, `t/${ID}`)).toEqual({ turn: null, last });
    expect(await metadata(store, `t/${ID}`)).toEqual({ run: null });
  });

  test("that the host never had a run is kept beside the turns that follow, of the last four of them", async () => {
    const store = new FakeStore();
    const { root } = await windowOn(store);
    const run = (n: number) => String(n).repeat(32);
    expect(await root.became(ID, run(1), false)).toBe("gone");
    await root.seed(ID);
    expect(await root.became(ID, run(1), false)).toBe("there");
    const mine = record(root.PAGE, root.WINDOW());
    await root.neverHad(ID, run(1));
    await root.claim(ID, mine);
    await root.beat(ID, mine.run_id, { partial: "Hel" });
    await root.neverHad(ID, run(1));
    await root.release(ID, mine.run_id, null);
    expect(await root.became(ID, run(1), false)).toBe("none");
    for (const n of [2, 3, 4]) await root.neverHad(ID, run(n));
    expect(await Promise.all([1, 2, 3, 4, 5].map((n) => root.became(ID, run(n), false)))).toEqual(["none", "none", "none", "none", "there"]);
    await root.neverHad(ID, run(5));
    expect(await root.became(ID, run(1), false)).toBe("there");
    // A turn nobody can read, beside it, takes none of it away.
    expect(root.sound({ turn: {} as never, last: null, never: [run(5)] })).toEqual({ turn: null, last: null, never: [run(5)] });
    // Nothing is made where there is no conversation.
    await root.neverHad("2".repeat(32), run(1));
    expect(store.peek(`t/${"2".repeat(32)}`)).toBeUndefined();
  });

  test("that the host never had a run stays there as its turn is taken over and as its end is told, and is not noted beside the turn of another", async () => {
    const store = new FakeStore();
    const first = await windowOn(store);
    const second = await windowOn(store);
    const run = (n: number) => String(n).repeat(32);
    await first.root.seed(ID);
    await first.root.neverHad(ID, run(7));
    const mine = record(first.root.PAGE, first.root.WINDOW());
    await first.root.claim(ID, mine);
    const taken = await second.root.takeOver(ID, mine);
    expect(await value(store, `t/${ID}`)).toMatchObject({ never: [run(7)] });
    await second.root.telling(ID, mine.run_id, { kind: "model_error", message: "x", mode: "send" });
    expect(await value(store, `t/${ID}`)).toMatchObject({ turn: taken, last: { kind: "model_error" }, never: [run(7)] });
    // A root that moves says its page lives: another's note is no sign of that.
    const before = (await new FakeHost(store).storage.get({ key: `t/${ID}` })).etag;
    await first.root.neverHad(ID, run(8));
    expect((await new FakeHost(store).storage.get({ key: `t/${ID}` })).etag).toBe(before);
    await first.root.neverHad(ID, mine.run_id);
    expect(await value(store, `t/${ID}`)).toMatchObject({ never: [run(7), mine.run_id] });
  });

  test("a root that is gone says nothing of a run to the page that let its turn go itself", async () => {
    const { root } = await windowOn(new FakeStore());
    expect([await root.became(ID, "1".repeat(32), false), await root.became(ID, "1".repeat(32), true)]).toEqual(["gone", "there"]);
  });

  test("how a turn ends is said beside it only by the page that leads it, and a claim after it forgets it", async () => {
    const store = new FakeStore();
    const first = await windowOn(store);
    const second = await windowOn(store);
    await first.root.seed(ID);
    const mine = record(first.root.PAGE, first.root.WINDOW());
    await first.root.claim(ID, mine);
    const last = { kind: "model_error", message: "x", mode: "send" as const };
    expect(await second.root.telling(ID, mine.run_id, last)).toBe(false);
    expect(await first.root.telling(ID, "9".repeat(32), last)).toBe(false);
    expect(await value(store, `t/${ID}`)).toEqual({ turn: { ...mine }, last: null });
    expect(await first.root.telling(ID, mine.run_id, last)).toBe(true);
    expect(await value(store, `t/${ID}`)).toEqual({ turn: { ...mine }, last });
    await first.root.release(ID, mine.run_id, null);
    await second.root.claim(ID, record(second.root.PAGE, second.root.WINDOW(), { run_id: "2".repeat(32) }));
    expect((await value(store, `t/${ID}`)).last).toBeNull();
  });

  test("a stop is asked in a key of its own, by the reply, and read by a listing", async () => {
    const store = new FakeStore();
    const first = await windowOn(store);
    const second = await windowOn(store);
    await first.root.seed(ID);
    const mine = record(first.root.PAGE, first.root.WINDOW());
    await first.root.claim(ID, mine);
    const before = await value(store, `t/${ID}`);
    expect(await first.root.stopAsked(ID, mine)).toBe(false);
    await second.root.askStop(ID, mine);
    expect(await value(store, `t/${ID}`)).toEqual(before);
    first.calls.length = 0;
    expect(await first.root.stopAsked(ID, mine)).toBe(true);
    expect(first.calls).toEqual([{ call: "list", key: `t/${ID}/stop` }]);
    expect(await first.root.stopAsked(ID, { ...mine, reply_id: "o".repeat(32) })).toBe(false);
  });

  test("a listing that fails is no stop asked", async () => {
    const store = new FakeStore();
    const { root, host } = await windowOn(store);
    for (let i = 0; i < 6; i++) host.failNext("list", "invalid_path");
    expect(await root.stopAsked(ID, record(root.PAGE, root.WINDOW()))).toBe(false);
  });

  test("beats wait two seconds, one more for each 10 KB of words, twenty at most", async () => {
    const { root } = await windowOn(new FakeStore());
    expect(root.beatEvery(0)).toBe(2 * SECOND);
    expect(root.beatEvery(39_999)).toBe(3 * SECOND);
    expect(root.beatEvery(55_000)).toBe(5 * SECOND);
    expect(root.beatEvery(200_000)).toBe(20 * SECOND);
  });
});

test("a root that holds a broken turn is read as one with none, and that turn is not taken over", async () => {
  const store = new FakeStore();
  const { root } = await windowOn(store);
  await root.seed(ID);
  const seen = record("elsewhere", "elsewhere");
  const { storage } = new FakeHost(store);
  const last = { kind: "model_error", message: "Failed.", mode: "send" as const };
  await storage.set({ key: `t/${ID}`, value: { turn: seen, last }, metadata: { run: seen.run_id } });
  expect((await root.read(ID))!.root).toMatchObject({ turn: seen, last });
  await storage.set({ key: `t/${ID}`, value: { turn: { ...seen, partial: null }, last }, metadata: { run: seen.run_id } });
  expect((await root.read(ID))!.root).toEqual({ turn: null, last });
  expect(await root.takeOver(ID, seen)).toBeNull();
  expect((await value(store, `t/${ID}`)).turn).toEqual({ ...seen, partial: null });
});

describe("whether the page of a turn is gone", () => {
  test("this page's own turn is gone at once when it holds nothing of it", async () => {
    const store = new FakeStore();
    const { root } = await windowOn(store);
    const mine = record(root.PAGE, root.WINDOW());
    // A root written just now: only the page's own rule can say it is gone.
    const stamp = new Date(store.now()).toISOString().replace("Z", "") + "000";
    expect(await root.gone(ID, mine, stamp)).toBe(true);
    const done = root.hold(ID, "turn");
    expect(await root.gone(ID, mine, null)).toBe(false);
    done();
    const owed = root.hold(ID, { release: mine.run_id });
    expect(await root.gone(ID, mine, null)).toBe(false);
    expect(await root.gone(ID, { ...mine, run_id: "2".repeat(32) }, stamp)).toBe(true);
    owed();
  });

  test("the turn of a page before a reload of this window is gone once its stream is known", async () => {
    const store = new FakeStore();
    const before = await windowOn(store, { window: "win_same" });
    const after = await windowOn(store, { window: "win_same" });
    const theirs = record(before.root.PAGE, "win_same");
    const stamp = new Date(store.now()).toISOString().replace("Z", "") + "000";
    expect(await after.root.gone(ID, theirs, stamp)).toBe(false);
    expect(await after.root.gone(ID, { ...theirs, stream_id: "strm_1" }, stamp)).toBe(true);
  });

  test("a turn this page lost is never taken back, even in the same window", async () => {
    const store = new FakeStore();
    const first = await windowOn(store, { window: "win_same" });
    const second = await windowOn(store, { window: "win_same" });
    await first.root.seed(ID);
    const theirs = record(first.root.PAGE, "win_same", { stream_id: "strm_1" });
    await first.root.claim(ID, theirs);
    // The second tab beats the first's turn: it lost it, and holds no claim on it any more.
    expect(await second.root.beat(ID, theirs.run_id, {})).toBe("lost");
    const stamp = new Date(store.now()).toISOString().replace("Z", "") + "000";
    expect(await second.root.gone(ID, theirs, stamp)).toBe(false);
  });

  test("another window's turn is gone once its root is a minute old by the server's clock, never on a guessed time", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 29, 10) });
    const store = new FakeStore();
    const other = await windowOn(store);
    const { root } = await windowOn(store, { window: "win_mine" });
    const clock = await import("./clock");
    const theirs = record(other.root.PAGE, other.host.id, { stream_id: "strm_1" });
    const ago = (ms: number) => new Date(store.now() - ms).toISOString().replace("Z", "") + "000";
    // No measure of the server's time yet: a dated root is alive.
    expect(await root.gone(ID, theirs, ago(10 * 60 * SECOND))).toBe(false);
    await clock.serverTime();
    expect(await root.gone(ID, theirs, ago(59 * SECOND))).toBe(false);
    expect(await root.gone(ID, theirs, ago(61 * SECOND))).toBe(true);
    expect(await root.gone(ID, theirs, null)).toBe(true);
  });

  test("a turn is taken over only as it was seen", async () => {
    const store = new FakeStore();
    const first = await windowOn(store);
    const second = await windowOn(store);
    await first.root.seed(ID);
    const theirs = record(first.root.PAGE, first.root.WINDOW());
    await first.root.claim(ID, theirs);
    await first.root.beat(ID, theirs.run_id, { partial: "Hi" });
    expect(await second.root.takeOver(ID, theirs)).toBeNull();
    const now = (await second.root.read(ID))!.root.turn!;
    const taken = await second.root.takeOver(ID, now);
    expect(taken).toMatchObject({ page: second.root.PAGE, window: second.host.id, beat: 2, partial: "Hi" });
    expect(await first.root.beat(ID, theirs.run_id, {})).toBe("lost");
  });

  test("a read gives the root with the date of its listing", async () => {
    const store = new FakeStore();
    const { root } = await windowOn(store);
    expect(await root.read(ID)).toBeNull();
    await root.seed(ID);
    const got = await root.read(ID);
    expect(got).toMatchObject({ root: { turn: null, last: null } });
    expect(got!.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});
