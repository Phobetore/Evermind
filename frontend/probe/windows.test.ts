import { afterEach, expect, test, vi } from "vitest";
import { FakeHost, FakeStore } from "@/data/anna/fake/store";

afterEach(() => vi.restoreAllMocks());

/** A page of its own on the fake host: its own modules, so its own page id. */
async function page(store: FakeStore, options: { locale?: string; window?: string | null }) {
  vi.resetModules();
  // Reached through its module: the linter would take the bare name for a React hook.
  const platform = await import("@/data/anna/host");
  const host = new FakeHost(store, options);
  platform.useHost(host);
  const { PAGE } = await import("@/data/anna/turnRoot");
  const windows = await import("./windows");
  return { host, PAGE, ...windows };
}

test("each opening is noted with its window id, page id, the host's locale and server time", async () => {
  const store = new FakeStore();
  // The server's clock an hour ahead of this device's: the time noted is the server's.
  store.ahead = 60 * 60_000;
  const first = await page(store, { locale: "fr-FR", window: "window-a" });
  const before = Date.now() + store.ahead;
  await first.noteOpening();
  const second = await page(store, { locale: undefined, window: null });
  await second.noteOpening();
  const after = Date.now() + store.ahead;
  expect(first.PAGE).not.toBe(second.PAGE);
  const { serverMs } = await import("@/data/anna/clock");
  const noted = await second.openings();
  expect(noted.map(({ at, ...rest }) => (void at, rest))).toEqual(expect.arrayContaining([
    { window: "window-a", page: first.PAGE, locale: "fr-FR" },
    { window: null, page: second.PAGE, locale: null },
  ]));
  expect(noted).toHaveLength(2);
  for (const { at } of noted) {
    const ms = serverMs(at);
    expect(ms).not.toBeNull();
    expect(ms!).toBeGreaterThanOrEqual(before - 1);
    expect(ms!).toBeLessThanOrEqual(after + 1);
  }
});
