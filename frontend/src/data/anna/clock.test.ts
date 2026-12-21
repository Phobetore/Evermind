import { afterEach, describe, expect, test, vi } from "vitest";
import { FakeStore } from "./fake/store";
import { openWindow } from "./fake/window";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** The clock the platform and the edition read; the pauses between attempts stay real. */
const fakeClock = () => vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 29, 10) });
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

afterEach(() => vi.useRealTimers());

/** A window, its clock module, and a count of the writes of `meta/clock` it makes. */
async function windowOn(store: FakeStore, options: { skew?: number } = {}) {
  const { host } = await openWindow(store, options);
  const clock = await import("./clock");
  const writes = { n: 0 };
  host.beforeCall = (call, key) => {
    if (call === "set" && key === "meta/clock") writes.n++;
  };
  return { host, clock, writes };
}

/** The date the server would write now, less `ago`. */
const writtenAgo = (store: FakeStore, ago: number) => new Date(store.now() - ago).toISOString().replace("Z", "") + "000";

/** How far a time of `serverTime` is from the server's. */
const offBy = (store: FakeStore, time: number) => Math.abs(time - store.now());

/** Lets every answer already given reach its caller. The answers come by promises, which a turn of
 *  the loop lets through: a timer of 0 ms waits the system's tick (15.6 ms on Windows), and twenty
 *  of them at each step took seconds, past the test's time on a busy machine. */
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

describe("the server's dates", () => {
  test("two dates of the server compare whatever its zone", async () => {
    const { clock } = await windowOn(new FakeStore());
    const [a, b] = ["2026-11-10T21:07:27.354102", "2026-11-10T21:07:37.354999"].map((at) => clock.serverMs(at)!);
    expect(b - a).toBe(10_000);
    expect(clock.serverMs("yesterday")).toBeNull();
    expect(clock.serverMs(null)).toBeNull();
  });

  test("a stamp reads back as the time it was made from", async () => {
    const { clock } = await windowOn(new FakeStore());
    const ms = Date.UTC(2026, 10, 29, 10, 1, 2, 345);
    expect(clock.serverStamp(ms)).toBe("2026-11-29T10:01:02.345000");
    expect(clock.serverMs(clock.serverStamp(ms))).toBe(ms);
  });
});

describe("how long ago something was written", () => {
  test("is told by the server's time once a measure is kept, never under zero, and is unknown before", async () => {
    fakeClock();
    const store = new FakeStore();
    const { clock, writes } = await windowOn(store, { skew: -2 * HOUR });
    expect(clock.age(writtenAgo(store, 40 * SECOND))).toBeNull();
    // Asked, it measures nothing by itself.
    expect(writes.n).toBe(0);
    await clock.serverTime();
    expect(Math.abs(clock.age(writtenAgo(store, 40 * SECOND))! - 40 * SECOND)).toBeLessThan(SECOND);
    expect(clock.age(writtenAgo(store, -5 * SECOND))).toBe(0);
    expect(clock.age(null)).toBeNull();
  });
});

describe("the offset to the server's time", () => {
  test("a device two hours behind tells the server's time, and still sees a root written five seconds ago as fresh", async () => {
    fakeClock();
    const store = new FakeStore();
    store.ahead = 3 * SECOND;
    const { clock } = await windowOn(store, { skew: -2 * HOUR });
    expect(offBy(store, await clock.serverTime())).toBeLessThan(SECOND);
    expect(await clock.fresh(writtenAgo(store, 5 * SECOND), MINUTE)).toBe(true);
    expect(await clock.fresh(writtenAgo(store, 61 * SECOND), MINUTE)).toBe(false);
  });

  test("a device two hours ahead and one two hours behind agree on a root's age", async () => {
    fakeClock();
    const store = new FakeStore();
    const ahead = await windowOn(store, { skew: 2 * HOUR });
    const aheadFresh = (at: string) => ahead.clock.fresh(at, MINUTE);
    await ahead.clock.serverTime();
    const behind = await windowOn(store, { skew: -2 * HOUR });
    await behind.clock.serverTime();
    for (const [ago, alive] of [[59 * SECOND, true], [61 * SECOND, false]] as const) {
      const at = writtenAgo(store, ago);
      expect([await aheadFresh(at), await behind.clock.fresh(at, MINUTE)]).toEqual([alive, alive]);
    }
  });

  test("the offset is measured once, then again after ten minutes or when the page is shown again", async () => {
    fakeClock();
    const { clock, writes } = await windowOn(new FakeStore());
    await clock.serverTime();
    pass(5 * MINUTE);
    await clock.serverTime();
    expect(writes.n).toBe(1);
    pass(MINUTE);
    clock.pageShown();
    await clock.serverTime();
    await settle();
    expect(writes.n).toBe(2);
    pass(9 * MINUTE);
    await clock.serverTime();
    await settle();
    expect(writes.n).toBe(2);
    pass(2 * MINUTE);
    await clock.serverTime();
    await settle();
    expect(writes.n).toBe(3);
  });

  test("the offset is taken at the middle of the write, where the server dated it", async () => {
    fakeClock();
    const store = new FakeStore();
    const { host, clock } = await windowOn(store);
    // Ten seconds on the way up, ten on the way back: the server dated it halfway.
    host.beforeCall = (call, key) => {
      if (call === "set" && key === "meta/clock") pass(10 * SECOND);
    };
    host.afterCall = (call, key) => {
      if (call === "set" && key === "meta/clock") pass(10 * SECOND);
    };
    expect(offBy(store, await clock.serverTime())).toBeLessThan(SECOND);
  });

  test("callers at once share one measure", async () => {
    fakeClock();
    const { clock, writes } = await windowOn(new FakeStore());
    await Promise.all([1, 2, 3, 4, 5].map(() => clock.serverTime()));
    expect(writes.n).toBe(1);
  });

  test("a drift under two seconds keeps the offset", async () => {
    fakeClock();
    const store = new FakeStore();
    const { host, clock, writes } = await windowOn(store);
    await clock.serverTime();
    host.skew += 1_500;
    const time = await clock.serverTime();
    await settle();
    expect(writes.n).toBe(1);
    // The drift is in what it tells, and no more.
    expect(offBy(store, time)).toBeLessThanOrEqual(1_500);
  });
});

describe("a clock that jumps", () => {
  test("a jump of three seconds forgets the offset", async () => {
    fakeClock();
    const store = new FakeStore();
    const { host, clock, writes } = await windowOn(store);
    await clock.serverTime();
    host.skew += 3 * SECOND;
    const time = await clock.serverTime();
    await settle();
    expect(writes.n).toBe(2);
    expect(offBy(store, time)).toBeLessThan(SECOND);
  });

  test("a device clock set forward forgets its offset, and nothing is taken for dead before a new measure", async () => {
    fakeClock();
    const store = new FakeStore();
    const { host, clock, writes } = await windowOn(store);
    await clock.serverTime();
    // A second window holds a write under way, so that the new measure is still out when asked.
    store.hold = true;
    host.skew += 90 * SECOND;
    // A root written two seconds ago: an offset kept from before would make it 92 s old.
    expect(await clock.fresh(writtenAgo(store, 2 * SECOND), MINUTE)).toBe(true);
    // A root written long ago is not called old either: nothing is known.
    expect(await clock.fresh(writtenAgo(store, 10 * MINUTE), MINUTE)).toBe(true);
    const told = clock.serverTime();
    // Every call let through as it comes, until the time is told.
    let done = false;
    void told.finally(() => (done = true));
    while (!done) {
      while (store.waiting.length) store.release(0);
      await settle();
    }
    expect(offBy(store, await told)).toBeLessThan(SECOND);
    expect(writes.n).toBe(2);
  });

  test("a device whose monotonic clock stopped while it slept measures again", async () => {
    fakeClock();
    const store = new FakeStore();
    const { host, clock, writes } = await windowOn(store);
    await clock.serverTime();
    pass(10 * MINUTE - SECOND);
    host.monoLost += 10 * MINUTE - SECOND;
    // Its monotonic clock says no time went by, and its clock says nine minutes did.
    const time = await clock.serverTime();
    expect(writes.n).toBe(2);
    expect(offBy(store, time)).toBeLessThan(SECOND);
  });

  test("a clock set during the measure gives no measure", async () => {
    fakeClock();
    const { host, clock } = await windowOn(new FakeStore());
    host.afterCall = (call, key) => {
      if (call === "set" && key === "meta/clock") host.skew += 5 * SECOND;
    };
    await expect(clock.serverTime()).rejects.toMatchObject({ kind: "network" });
  });
});

describe("a measure that cannot be trusted", () => {
  test("a slow write still gives a measure, and the listing after it does not count", async () => {
    fakeClock();
    const store = new FakeStore();
    const { host, clock } = await windowOn(store);
    host.beforeCall = (call, key) => {
      if (call === "set" && key === "meta/clock") pass(20 * SECOND);
      if (call === "list" && key === "meta/clock") pass(40 * SECOND);
    };
    const time = await clock.serverTime();
    expect(offBy(store, time)).toBeLessThanOrEqual(10 * SECOND);
  });

  test("a write slower than thirty seconds is not kept", async () => {
    fakeClock();
    const { host, clock } = await windowOn(new FakeStore());
    host.beforeCall = (call, key) => {
      if (call === "set" && key === "meta/clock") pass(31 * SECOND);
    };
    await expect(clock.serverTime()).rejects.toMatchObject({ kind: "network" });
  });

  test("a measure that another window's write overtook does not count", async () => {
    fakeClock();
    const store = new FakeStore();
    const { host, clock } = await windowOn(store);
    const other = await openWindow(store);
    host.afterCall = async (call, key) => {
      if (call === "set" && key === "meta/clock") await other.host.storage.set({ key: "meta/clock", value: { n: "other" } });
    };
    await expect(clock.serverTime()).rejects.toMatchObject({ kind: "network" });
  });

  test("with no measure ever made, the server's time is not guessed, and a full store gives none", async () => {
    fakeClock();
    const store = new FakeStore();
    const { host, clock } = await windowOn(store);
    // A date under meta/ that a guess could take for the time.
    await host.storage.set({ key: "meta/swept", value: { last: "2026-11-01T00:00:00.000000" } });
    store.quota = 0;
    await expect(clock.serverTime()).rejects.toMatchObject({ kind: "network" });
  });

  test("a measure that fails keeps the offset there was", async () => {
    fakeClock();
    const store = new FakeStore();
    const { host, clock } = await windowOn(store);
    await clock.serverTime();
    pass(11 * MINUTE);
    host.failNext("set", "quota_exceeded");
    await clock.serverTime();
    // The measure behind it failed: what was kept is still told.
    await settle();
    expect(offBy(store, await clock.serverTime())).toBeLessThan(SECOND);
  });

  test("after a failed measure, none is tried again for fifteen seconds", async () => {
    fakeClock();
    const store = new FakeStore();
    const { host, clock } = await windowOn(store);
    const dated = writtenAgo(store, 0);
    // Every write of the clock is refused, as by a full storage.
    const writes = { n: 0 };
    host.beforeCall = (call, key) => {
      if (call !== "set" || key !== "meta/clock") return;
      writes.n++;
      host.failNext("set", "quota_exceeded");
    };
    const seen: boolean[] = [];
    for (let t = 0; t <= 20 * SECOND; t += 2 * SECOND) {
      seen.push(await clock.fresh(dated, MINUTE));
      await settle();
      pass(2 * SECOND);
    }
    expect(writes.n).toBe(2);
    expect(seen.every(Boolean)).toBe(true);
  });

  test("without a measure, a dated root is fresh and a root with no date is not", async () => {
    fakeClock();
    const store = new FakeStore();
    store.quota = 0;
    const { clock } = await windowOn(store);
    expect(await clock.fresh(writtenAgo(store, HOUR), MINUTE)).toBe(true);
    expect(await clock.fresh(null, MINUTE)).toBe(false);
  });
});

describe("a page shown again", () => {
  afterEach(() => vi.unstubAllGlobals());

  test("a page that comes back into view measures again at its next use", async () => {
    fakeClock();
    const { clock, writes } = await windowOn(new FakeStore());
    const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("document", page);
    const kv = await import("./kv");
    (await import("./sweep")).startSweep();
    await kv.idle();
    await clock.serverTime();
    await settle();
    const measured = writes.n;
    await clock.serverTime();
    await settle();
    expect(writes.n).toBe(measured);
    for (const state of ["hidden", "visible"]) {
      page.visibilityState = state;
      page.dispatchEvent(new Event("visibilitychange"));
    }
    await clock.serverTime();
    await settle();
    expect(writes.n).toBe(measured + 1);
  });
});
