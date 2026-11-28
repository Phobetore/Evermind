import { describe, expect, test } from "vitest";
import { describeFailure, type Failure } from "@/lib/errors";
import type { Settings } from "@/types";
import { FakeHost, FakeStore } from "./fake/store";
import { openWindow } from "./fake/window";
import { HALF_CHARACTER } from "./input";

async function windowOn(store: FakeStore) {
  const { data } = await openWindow(store);
  const { keys } = await import("./schema");
  return { data, keys };
}

/** The server as a test sees it, with no window in between. */
function server(store: FakeStore) {
  const { storage } = new FakeHost(store);
  return {
    value: async <T = Record<string, unknown>>(key: string) => (await storage.get({ key })).value as T,
    put: (key: string, value: unknown) => storage.set({ key, value }),
  };
}

const DEFAULTS: Settings = {
  global_instructions: "",
  auto_memory: true,
  update_check: true,
};

describe("settings", () => {
  test("settings read back the defaults for what was never set, and ignore unknown keys", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    expect(await w.data.settings.get()).toEqual(DEFAULTS);
    await server(store).put(w.keys.settings, {
      values: { auto_memory: false, unknown: "x", connection: "y" }, default_persona: null,
    });
    expect(await w.data.settings.get()).toEqual({ ...DEFAULTS, auto_memory: false });
  });

  test("a change keeps what was set before, and ignores nulls and unknown keys", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    await w.data.settings.update({ auto_memory: false });
    const back = await w.data.settings.update({ update_check: false, global_instructions: null, nope: 1 } as never);
    expect(back).toEqual({ ...DEFAULTS, auto_memory: false, update_check: false });
    expect(await w.data.settings.get()).toEqual(back);
    expect((await server(store).value<{ values: object }>(w.keys.settings)).values).toEqual({
      auto_memory: false, update_check: false,
    });
  });

  test("a value out of bounds is refused as the server refuses it, and nothing is written", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    await w.data.settings.update({ auto_memory: false });
    const before = await server(store).value(w.keys.settings);
    for (const wrong of [
      { auto_memory: "yes" }, { update_check: 1 }, { global_instructions: 3 },
      // One right value does not carry a wrong one with it.
      { update_check: false, auto_memory: "no" },
    ]) {
      await expect(w.data.settings.update(wrong as never)).rejects.toMatchObject({ name: "DataError", status: 422 });
    }
    expect(await server(store).value(w.keys.settings)).toEqual(before);
  });

  // Unlike the server, which answers 410 to make a page from before the ways reload: no such page
  // ever ran on this edition, whose store comes with its page (see `update` in settings.ts).
  test("the way of playing before ways existed is not a setting any more, and nothing of it is written", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    await w.data.settings.get();
    const before = await server(store).value(w.keys.settings);
    const back = await w.data.settings.update({ reply_length: "long", history_limit: 30, passage_budget: 0 } as never);
    expect(back).toEqual(DEFAULTS);
    expect(await server(store).value(w.keys.settings)).toEqual(before);
  });

  test("a text with a lone surrogate is refused", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    await expect(w.data.settings.update({ global_instructions: "a\udc00" })).rejects.toMatchObject({
      name: "DataError", status: 422, message: HALF_CHARACTER,
    });
    expect((await w.data.settings.get()).global_instructions).toBe("");
  });

  test("settings too large to be kept are refused as settings, and nothing is written", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    await w.data.settings.update({ auto_memory: false });
    const before = await server(store).value(w.keys.settings);
    const refused = await w.data.settings
      .update({ global_instructions: "g".repeat(300_000) })
      .catch((error: unknown) => error);
    expect(refused).toMatchObject({ name: "DataError", kind: "value_too_large", resource: "settings" });
    // The person is told so in a sentence of its own, which says what to shorten.
    expect(describeFailure(refused as Failure, (key) => key)).toBe("errors.tooLargeToKeep.settings");
    expect(await server(store).value(w.keys.settings)).toEqual(before);
  });
});
