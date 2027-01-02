import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { FALLBACK } from "./fallback";
import type { Catalog, CatalogEntry } from "./host";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import { sdkOf } from "./fake/sdk";
import { DEFAULT_MODEL, HOST_WINDOW } from "./model";
import { MIN_ANSWER_TOKENS } from "./pass";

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
/** An entry that writes, as the list says one: a window of a million, a long output, its thinking cut on demand. */
const writer = (modelName: string, pricing: unknown, more: Partial<CatalogEntry> & { can?: CatalogEntry["capabilities"] } = {}) => {
  const { can, ...rest } = more;
  return {
    modelName, serviceTypes: ["text"], pricing,
    capabilities: { contextLength: 1_048_576, maxOutputTokens: 131_072, thinking: { supported: true, canDisable: true }, ...can }, ...rest,
  };
};

describe("what a model takes", () => {
  test("a served model is priced by its name in the list, or by the part after its last slash", async () => {
    const p = await page();
    expect(await p.priceOf("qwen3.8-flash")).toMatchObject({ price_in: 129, price_out: 405, name: "Qwen 3.8 Flash" });
    expect(await p.priceOf("maker/family/qwen3.8-flash")).toMatchObject({ price_in: 129, price_out: 405, name: "Qwen 3.8 Flash" });
    expect(await p.priceOf("fake-free")).toMatchObject({ price_in: 0, price_out: 0, name: "Fake Free" });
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
    for (const [name] of unpriced) expect(await p.priceOf(name), name).toMatchObject({ price_in: null, price_out: null, name: `The ${name}` });
    for (const name of ["beside", "under", "ticked"]) expect(await p.priceOf(name), name).toMatchObject({ price_in: 0.5, price_out: 2.25, name: null });
  });

  test("what of the list is no model is passed over", async () => {
    const p = await page();
    p.store.model.setCatalog(listing(null, 3, {}, { modelName: "" }, { modelName: 4 }, { modelName: "x", displayName: 5, pricing: perMillion(1, 2) }));
    expect(await p.priceOf("x")).toEqual({ price_in: 1, price_out: 2, name: null, window: null, output: null });
    expect(await p.priceOf("")).toBeNull();
  });
});

describe("what a model reads and writes at most", () => {
  test("the window of the list only lowers what the page counts, and its output is taken as it is", async () => {
    const p = await page();
    await p.priceOf("qwen3.8-flash");
    expect(p.limitsNow()).toEqual({ window: HOST_WINDOW, output: 131_072 });
    p.store.model.setCatalog(listing(writer("qwen3.8-flash", perMillion(1, 2), { can: { contextLength: 8_192, maxOutputTokens: 4_096 } })));
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    await p.priceOf("qwen3.8-flash");
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(p.limitsNow()).toEqual({ window: 8_192, output: 4_096 });
  });

  test("a size that is no whole number above nothing is not said", async () => {
    for (const size of [undefined, null, 0, -4096, 4096.5, "4096", Number.NaN, Infinity]) {
      const p = await page();
      p.store.model.setCatalog(listing(writer("qwen3.8-flash", perMillion(1, 2), { can: { contextLength: size, maxOutputTokens: size } as never })));
      expect(await p.priceOf("qwen3.8-flash"), String(size)).toMatchObject({ window: null, output: null });
      expect(p.limitsNow(), String(size)).toEqual({ window: HOST_WINDOW, output: null });
    }
  });

  test("before any list is read they are those kept for our model, and nobody has to ask for them", async () => {
    const p = await page();
    expect(p.limitsNow()).toEqual({ window: HOST_WINDOW, output: FALLBACK.output });
    expect(p.asked()).toBe(0);
  });

  test("those of a turn under way are its own model's, one the list does not name being counted at our window", async () => {
    const p = await page();
    p.store.model.setCatalog(listing(writer("qwen3.8-flash", perMillion(1, 2)), writer("maker/small", perMillion(1, 2), { can: { contextLength: 6_000, maxOutputTokens: 3_000 } })));
    await p.priceOf("maker/small");
    expect(p.limitsNow("maker/small")).toEqual({ window: 6_000, output: 3_000 });
    expect(p.limitsNow("elsewhere")).toEqual({ window: HOST_WINDOW, output: null });
  });
});

describe("the model asked for", () => {
  test("no list read keeps DEFAULT_MODEL, and one that holds it keeps it whatever else it holds", async () => {
    const p = await page();
    expect(p.askedNow()).toBe(DEFAULT_MODEL);
    p.host.failNext("catalog", "permission_denied");
    await p.priceOf("qwen3.8-flash");
    expect(p.askedNow()).toBe(DEFAULT_MODEL);
    const q = await page();
    q.store.model.setCatalog(listing(writer("maker/cheaper", perMillion(1, 1)), writer(DEFAULT_MODEL, perMillion(100, 100))));
    await q.priceOf("x");
    expect(q.askedNow()).toBe(DEFAULT_MODEL);
  });

  test("a model gone from the list is replaced by the cheapest that writes, never by the platform's default", async () => {
    const p = await page();
    const { models } = await p.host.llm.catalog();
    // The list as the host gives it, its traps included, without ours.
    p.store.model.setCatalog({ models: models.filter((entry) => entry.modelName !== DEFAULT_MODEL) });
    await p.priceOf("x");
    expect(p.askedNow()).toBe("maker/fake-plain");
    expect(p.limitsNow()).toEqual({ window: HOST_WINDOW, output: 65_536 });
  });

  test("the cheapest is weighed as a story is: fifteen tokens read for one written", async () => {
    const p = await page();
    p.store.model.setCatalog(listing(
      writer("reads-for-little", perMillion(74, 6_092)), writer("ours-next", perMillion(100, 200)), writer("writes-for-little", perMillion(115, 1)),
    ));
    await p.priceOf("x");
    expect(p.askedNow()).toBe("ours-next");
  });

  test("an image model marked text is never asked", async () => {
    // Both as the platform lists them: marked as writing text, cheap, and of a window as wide as any.
    const drawing = (more: object) => writer("maker/draws", perMillion(1, 1), { can: { thinking: { supported: false }, ...more } });
    for (const entry of [drawing({ maxOutputTokens: 8_192 }), drawing({ contextLength: 65_536, maxOutputTokens: 65_536 }), { ...writer("maker/draws", perMillion(1, 1)), serviceTypes: ["image_gen", "text"] }]) {
      const p = await page();
      p.store.model.setCatalog(listing(entry, writer("maker/writes", perMillion(500, 500))));
      await p.priceOf("x");
      expect(p.askedNow()).toBe("maker/writes");
    }
  });

  test.each<[string, object]>([
    ["thinks whatever it is asked", { capabilities: { contextLength: 1_048_576, maxOutputTokens: 131_072, thinking: { supported: true, canDisable: false } } }],
    ["does not say that its thinking can be cut", { capabilities: { contextLength: 1_048_576, maxOutputTokens: 131_072, thinking: { supported: true } } }],
    ["has no price", { pricing: undefined }], ["takes nothing", { pricing: perMillion(0, 0) }], ["reads for nothing", { pricing: perMillion(0, 1) }],
    ["is priced by the image", { pricing: { unit: "per_image", inputCU: 1, outputCU: 1 } }],
    ["does not say what it reads", { capabilities: { maxOutputTokens: 131_072, thinking: { supported: true, canDisable: true } } }],
    ["reads less than what we count", { capabilities: { contextLength: HOST_WINDOW - 1, maxOutputTokens: 131_072, thinking: { supported: true, canDisable: true } } }],
    ["does not say what it writes", { capabilities: { contextLength: 1_048_576, thinking: { supported: true, canDisable: true } } }],
    ["writes too little for a memory", { capabilities: { contextLength: 1_048_576, maxOutputTokens: MIN_ANSWER_TOKENS - 1, thinking: { supported: true, canDisable: true } } }],
    ["says nothing of what it does", { serviceTypes: undefined }], ["only speaks", { serviceTypes: ["tts"] }],
  ])("one that %s does not take its place, even as the platform's default and the person's own", async (_, how) => {
    const p = await page();
    p.store.model.setCatalog(listing({ ...writer("trap", perMillion(1, 1)), isPlatformDefault: true, isUserPreferred: true, ...how }, writer("maker/writes", perMillion(500, 500))));
    await p.priceOf("x");
    expect(p.askedNow()).toBe("maker/writes");
  });

  test("with nothing in the list to take its place, no call is asked of any; who tries again has the list read again, a minute later at the soonest", async () => {
    const p = await page();
    expect(p.modelToAsk()).toBe(DEFAULT_MODEL);
    p.store.model.setCatalog({ models: [{ modelName: "maker/default", isPlatformDefault: true, serviceTypes: ["stt", "text"] }] });
    await p.priceOf("x");
    // Still ours by name, for what is only said of it.
    expect(p.askedNow()).toBe(DEFAULT_MODEL);
    const refused = () => {
      try {
        return p.modelToAsk();
      } catch (error) {
        return (error as { kind?: string }).kind;
      }
    };
    expect(refused()).toBe("model_none_listed");
    expect(p.asked()).toBe(1);
    p.store.model.setCatalog(listing(writer("maker/next", perMillion(60, 200))));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(refused()).toBe("model_none_listed");
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(p.asked()).toBe(2);
    expect(refused()).toBe("maker/next");
  });

  test("a list that names no model says nothing of them: ours is asked for, or what the last one said still stands", async () => {
    const p = await page();
    p.store.model.setCatalog({ models: [] });
    await p.priceOf("x");
    expect(p.modelToAsk()).toBe(DEFAULT_MODEL);
    const q = await page();
    q.store.model.setCatalog(listing(writer("maker/next", perMillion(60, 200))));
    await q.priceOf("x");
    q.store.model.setCatalog({ models: [], quota: { remainingCU: 7 } });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await q.quotaOf({ fresh: true })).toEqual({ remainingCU: 7 });
    expect(q.modelToAsk()).toBe("maker/next");
  });
});

describe("the price of a forecast", () => {
  const KEPT = { price_in: FALLBACK.price_in, price_out: FALLBACK.price_out };

  test("a list that never came gives the fallback's price to a forecast after two seconds, and none to Spending", async () => {
    const p = await page();
    p.host.beforeCall = () => new Promise(() => {});
    let got: unknown = "waiting";
    void p.forecastPrice("qwen3.8-flash").then((price) => (got = price));
    await vi.advanceTimersByTimeAsync(1_900);
    expect(got).toBe("waiting");
    await vi.advanceTimersByTimeAsync(100);
    expect(got).toEqual(KEPT);
    let spending: unknown = "waiting";
    void p.priceOf("qwen3.8-flash").then((price) => (spending = price));
    await vi.advanceTimersByTimeAsync(30 * SECOND);
    expect(spending).toBeNull();
  });

  test("it is the list's once there is one, for the model named, else for the one asked for", async () => {
    const p = await page();
    expect(await p.forecastPrice("fake-default")).toEqual({ price_in: 200, price_out: 800 });
    for (const model of ["elsewhere", "maker/fake-listener", "qwen3.8-flash"]) expect(await p.forecastPrice(model), model).toEqual({ price_in: 129, price_out: 405 });
    p.store.model.setCatalog(listing({ modelName: "qwen3.8-flash" }));
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    await p.forecastPrice("qwen3.8-flash");
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(await p.forecastPrice("qwen3.8-flash")).toEqual(KEPT);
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
  test("the balance is asked again past a minute, the list past an hour", async () => {
    const p = await page();
    const balance = (remainingCU: number) => p.store.model.setCatalog({ ...listing({ modelName: "x", pricing: perMillion(1, 2) }), quota: { remainingCU } });
    balance(50);
    expect(await p.quotaOf({ fresh: true })).toEqual({ remainingCU: 50 });
    balance(40);
    await vi.advanceTimersByTimeAsync(MINUTE - SECOND);
    expect(await p.quotaOf({ fresh: true })).toEqual({ remainingCU: 50 });
    expect(p.asked()).toBe(1);
    await vi.advanceTimersByTimeAsync(SECOND);
    // Whoever does not ask for a fresh one is given the one kept, and asks nothing.
    expect(await p.quotaOf()).toEqual({ remainingCU: 50 });
    expect(p.asked()).toBe(1);
    expect(await p.quotaOf({ fresh: true })).toEqual({ remainingCU: 40 });
    expect(p.asked()).toBe(2);
    await vi.advanceTimersByTimeAsync(60 * MINUTE - SECOND);
    await p.priceOf("x");
    expect(p.asked()).toBe(2);
  });

  test("a balance that cannot be read again is the last one said, and is not asked for twice in a minute", async () => {
    const p = await page();
    await p.quotaOf();
    await vi.advanceTimersByTimeAsync(MINUTE);
    p.host.failNext("catalog", "rate_limited");
    expect(await p.quotaOf({ fresh: true })).toEqual({ remainingCU: 1000 });
    expect(await p.quotaOf({ fresh: true })).toEqual({ remainingCU: 1000 });
    expect(p.asked()).toBe(2);
  });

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
