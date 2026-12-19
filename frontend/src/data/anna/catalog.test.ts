import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Catalog } from "./host";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import { sdkOf } from "./fake/sdk";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 19, 10) });
});
afterEach(() => vi.useRealTimers());

/** A page of its own on this host's list, and how many times it asked for it. */
async function page(store = new FakeStore()) {
  vi.resetModules();
  // Reached through its module: the linter would take the bare name for a React hook.
  const platform = await import("./host");
  const catalog = await import("./catalog");
  const host = new FakeHost(store);
  const calls: Call[] = [];
  host.beforeCall = (call) => void calls.push(call);
  platform.useHost(host);
  return { ...catalog, store, host, asked: () => calls.filter((call) => call === "catalog").length };
}

const perMillion = (inputCU: unknown, outputCU: unknown) => ({ unit: "per_million_tokens", inputCU, outputCU });
const listing = (...models: unknown[]) => ({ models }) as Catalog;

describe("what a model takes", () => {
  test("a served model is priced by its name in the list, or by the part after its last slash", async () => {
    const p = await page();
    expect(await p.priceOf("qwen3.8-flash")).toEqual({ price_in: 129, price_out: 405, name: "Qwen 3.8 Flash" });
    expect(await p.priceOf("maker/family/qwen3.8-flash")).toEqual({ price_in: 129, price_out: 405, name: "Qwen 3.8 Flash" });
    expect(await p.priceOf("fake-free")).toEqual({ price_in: 0, price_out: 0, name: "Fake Free" });
    for (const name of ["qwen3.8", "qwen3.8-flash/other", "", "constructor"]) expect(await p.priceOf(name), name).toBeNull();
  });

  test("its whole name comes before the part after its slash", async () => {
    const p = await page();
    p.store.model.setCatalog(listing({ modelName: "x", pricing: perMillion(1, 2) }, { modelName: "maker/x", pricing: perMillion(3, 4) }));
    expect(await p.priceOf("maker/x")).toMatchObject({ price_in: 3, price_out: 4 });
    expect(await p.priceOf("other/x")).toMatchObject({ price_in: 1, price_out: 2 });
  });

  test("a price is read only when the list says it is for a million tokens, and whole", async () => {
    const p = await page();
    const unpriced: [string, unknown][] = [
      ["by the image", { unit: "per_image", inputCU: 1, outputCU: 2 }], ["of no unit", { inputCU: 1, outputCU: 2 }],
      ["with no pricing", undefined], ["of another kind", "free"], ["half of it", perMillion(1, undefined)],
      ["under zero", perMillion(-1, 2)], ["in words", perMillion("1", "2")], ["without end", perMillion(Infinity, 2)],
    ];
    p.store.model.setCatalog(listing(
      ...unpriced.map(([modelName, pricing]) => ({ modelName, displayName: `The ${modelName}`, pricing })),
      { modelName: "beside", pricing: perMillion(0.5, 2.25) },
      { modelName: "under", pricing: { per_million_tokens: { inputCU: 0.5, outputCU: 2.25 } } },
      { modelName: "ticked", pricing: { per_million_tokens: true, inputCU: 0.5, outputCU: 2.25 } },
    ));
    // Priced at nothing it could be wrong about, its name kept all the same.
    for (const [name] of unpriced) expect(await p.priceOf(name), name).toEqual({ price_in: null, price_out: null, name: `The ${name}` });
    for (const name of ["beside", "under", "ticked"]) expect(await p.priceOf(name), name).toEqual({ price_in: 0.5, price_out: 2.25, name: null });
  });

  test("what of the list is no model is passed over", async () => {
    const p = await page();
    p.store.model.setCatalog(listing(null, 3, {}, { modelName: "" }, { modelName: 4 }, { modelName: "x", displayName: 5, pricing: perMillion(1, 2) }));
    expect(await p.priceOf("x")).toEqual({ price_in: 1, price_out: 2, name: null });
    expect(await p.priceOf("")).toBeNull();
  });
});

describe("the Energy that is left", () => {
  test("the balance the host gives comes with the list, read once for both", async () => {
    const p = await page();
    expect(await p.quotaOf()).toEqual({ remainingCU: 1000 });
    await p.priceOf("qwen3.8-flash");
    expect(p.asked()).toBe(1);
    const none = await page();
    none.store.model.setCatalog({ models: [], quota: { remainingCU: 0 } });
    expect(await none.quotaOf()).toEqual({ remainingCU: 0 });
  });

  test("a host that gives no quota is read without error, its models priced all the same", async () => {
    for (const quota of [undefined, null, {}, { remainingCU: "12" }, { remainingCU: -1 }, { remainingCU: Number.NaN }]) {
      const p = await page();
      p.store.model.setCatalog({ ...listing({ modelName: "x", pricing: perMillion(1, 2) }), quota } as Catalog);
      expect(await p.quotaOf(), JSON.stringify(quota)).toBeNull();
      expect(await p.priceOf("x")).toMatchObject({ price_in: 1, price_out: 2 });
    }
  });
});

describe("when the list is read", () => {
  test("the list is read once an hour, whoever asks, and once for all who ask at the same moment", async () => {
    const p = await page();
    await Promise.all([p.priceOf("qwen3.8-flash"), p.priceOf("fake-free"), p.quotaOf()]);
    expect(p.asked()).toBe(1);
    await vi.advanceTimersByTimeAsync(60 * MINUTE - SECOND);
    await p.priceOf("qwen3.8-flash");
    expect(p.asked()).toBe(1);
    p.store.model.setCatalog(listing({ modelName: "qwen3.8-flash", pricing: perMillion(130, 410) }));
    await vi.advanceTimersByTimeAsync(SECOND);
    // What was kept at once, and what is new once it is there.
    expect(await p.priceOf("qwen3.8-flash")).toMatchObject({ price_in: 129, price_out: 405 });
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(await p.priceOf("qwen3.8-flash")).toMatchObject({ price_in: 130, price_out: 410 });
    expect(p.asked()).toBe(2);
  });

  test("a list kept holds nobody up though the host no longer answers", async () => {
    const p = await page();
    await p.priceOf("qwen3.8-flash");
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    p.host.beforeCall = () => new Promise(() => {});
    const at = Date.now();
    expect(await p.priceOf("qwen3.8-flash")).toMatchObject({ price_in: 129 });
    expect(await p.quotaOf()).toEqual({ remainingCU: 1000 });
    expect(Date.now()).toBe(at);
  });

  test("the hour is the page's own, whatever becomes of the device's clock", async () => {
    const p = await page();
    await p.priceOf("qwen3.8-flash");
    for (const skew of [48 * 60 * MINUTE, -48 * 60 * MINUTE]) {
      p.host.skew = skew;
      await p.priceOf("qwen3.8-flash");
      await vi.advanceTimersByTimeAsync(SECOND);
    }
    expect(p.asked()).toBe(1);
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    await p.priceOf("qwen3.8-flash");
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(p.asked()).toBe(2);
  });

  test("a list that cannot be read prices nothing and breaks nothing, and is asked for again a minute later", async () => {
    const p = await page();
    p.host.failNext("catalog", "permission_denied");
    expect(await p.priceOf("qwen3.8-flash")).toBeNull();
    expect(await p.quotaOf()).toBeNull();
    await vi.advanceTimersByTimeAsync(MINUTE - SECOND);
    expect(await p.priceOf("qwen3.8-flash")).toBeNull();
    expect(p.asked()).toBe(1);
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(await p.priceOf("qwen3.8-flash")).toMatchObject({ price_in: 129 });
    expect(p.asked()).toBe(2);
  });

  test("one that is no list, read after one that was, leaves what that one said", async () => {
    const p = await page();
    await p.priceOf("qwen3.8-flash");
    for (const got of [null, "models", {}, { models: {} }]) {
      p.store.model.setCatalog(got as never);
      await vi.advanceTimersByTimeAsync(60 * MINUTE);
      await p.priceOf("qwen3.8-flash");
      await vi.advanceTimersByTimeAsync(SECOND);
      expect(await p.priceOf("qwen3.8-flash"), JSON.stringify(got)).toMatchObject({ price_in: 129 });
      expect(await p.quotaOf()).toEqual({ remainingCU: 1000 });
    }
    expect(p.asked()).toBe(5);
  });

  test("one that never comes holds nobody up for more than half a minute", async () => {
    const p = await page();
    p.host.beforeCall = () => new Promise(() => {});
    let got: unknown = "waiting";
    void p.priceOf("qwen3.8-flash").then((price) => (got = price));
    await vi.advanceTimersByTimeAsync(29 * SECOND);
    expect(got).toBe("waiting");
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(got).toBeNull();
  });

  test("a version of the platform with no such list prices nothing", async () => {
    const p = await page();
    const platform = await import("./host");
    const sdk = sdkOf(new FakeHost(new FakeStore()));
    platform.useHost(platform.hostOf({ ...sdk, llm: { ...sdk.llm, catalog: undefined } }));
    expect(await p.priceOf("qwen3.8-flash")).toBeNull();
  });
});
