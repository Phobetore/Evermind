import { afterEach, describe, expect, test, vi } from "vitest";
import type { AnnaHost, Catalog } from "@/data/anna/host";
import { FakeStore, type Call } from "@/data/anna/fake/store";
import { openWindow } from "@/data/anna/fake/window";
import type { Spend } from "./guard";

afterEach(() => vi.restoreAllMocks());

const perMillion = (inputCU: number, outputCU: number) => ({ unit: "per_million_tokens", inputCU, outputCU });

/** A thousand Energy a million tokens sent, ten thousand a million written: round worst costs. */
const listing = (remainingCU: number | undefined, more: Catalog["models"] = []): Catalog => ({
  models: [
    { modelName: "m", pricing: perMillion(1_000, 10_000), capabilities: { maxOutputTokens: 2_000 } },
    { modelName: "bare", pricing: perMillion(1_000, 10_000) },
    { modelName: "pictures", pricing: { unit: "per_image", cuPerImage: 40 } },
    ...more,
  ],
  ...(remainingCU === undefined ? {} : { quota: { remainingCU } }),
});

/** A window of the edition on a fake host, the probe's guard loaded in it, and every call it made.
 *  `remainingCU` null: a host that says no balance. */
async function opened(remainingCU: number | null = 1_000) {
  vi.spyOn(console, "info").mockImplementation(() => {});
  const store = new FakeStore();
  store.model.setCatalog(listing(remainingCU ?? undefined));
  const { host } = await openWindow(store);
  const calls: { call: Call; key: string }[] = [];
  host.beforeCall = (call, key) => void calls.push({ call, key });
  const guard = await import("./guard");
  const balance = (left: number | undefined) => store.model.setCatalog(listing(left));
  const sent = () => ({ runs: store.model.runs.length, completions: store.model.completions.length, streams: store.model.streams.length });
  return { store, host, calls, guard, balance, sent };
}

/** A step that asks a model once, written as a measure would be: its spends, then its call. */
const asking = (name: string, spends: { model: string; input: number; maxTokens?: number; session?: boolean }[]) => ({
  name,
  spends,
  run: async (host: AnnaHost) => {
    const answer = await host.llm.complete({ messages: [{ role: "user", content: "Answer with one word." }], maxTokens: 10 }, null);
    return { words: answer.content.text.length };
  },
});

const NOTHING_SENT = { runs: 0, completions: 0, streams: 0 };

describe("the worst cost", () => {
  test("the worst cost is the catalogue's price of the tokens sent and of maxTokens, times 1.5", async () => {
    const { guard } = await opened();
    const catalog = listing(1_000);
    // 10,000 sent at 1,000 a million, 1,000 written at 10,000 a million: 10 + 10, times 1.5.
    expect(guard.worstOf(catalog, [{ model: "m", input: 10_000, maxTokens: 1_000 }])).toBeCloseTo(30);
    // Without maxTokens, what the catalogue says the model writes at most.
    expect(guard.worstOf(catalog, [{ model: "m", input: 10_000 }])).toBeCloseTo((10 + 20) * 1.5);
    // And when it says nothing, 65,536 tokens.
    expect(guard.worstOf(catalog, [{ model: "bare", input: 10_000 }])).toBeCloseTo((10 + 655.36) * 1.5);
    // A session's turn sends at least 2,000 tokens: the host adds its own to what the page sends.
    expect(guard.worstOf(catalog, [{ model: "m", input: 100, maxTokens: 1_000, session: true }])).toBeCloseTo((2 + 10) * 1.5);
    expect(guard.worstOf(catalog, [{ model: "m", input: 3_000, maxTokens: 1_000, session: true }])).toBeCloseTo((3 + 10) * 1.5);
    // Several calls: their sum.
    expect(guard.worstOf(catalog, [{ model: "m", input: 10_000, maxTokens: 1_000 }, { model: "m", input: 10_000, maxTokens: 1_000 }]))
      .toBeCloseTo(60);
    // A model the list does not price by the token has no worst cost.
    expect(guard.worstOf(catalog, [{ model: "pictures", input: 10 }])).toBeNull();
    expect(guard.worstOf(catalog, [{ model: "unlisted", input: 10 }])).toBeNull();
    expect(guard.worstOf(catalog, [{ model: "m", input: 10 }, { model: "unlisted", input: 10 }])).toBeNull();
  });
});

describe("what leaves", () => {
  test("no model call leaves without its worst cost confirmed", async () => {
    const { guard, sent } = await opened();
    await guard.setCeiling(60);
    const step = asking("stand-in", [{ model: "m", input: 10_000, maxTokens: 1_000 }]);
    // Never asked: refused, nothing sent.
    await expect(guard.confirm({ step, verdict: { go: true, worst: 30, shown: 30, balance: 1_000, spent: 0, past: false } }))
      .resolves.toMatchObject({ verdict: { go: false, why: "not asked" } });
    expect(sent()).toEqual(NOTHING_SENT);
    // Asked: the worst cost is shown, and still nothing is sent.
    const asked = await guard.ask(step);
    expect(asked.verdict).toMatchObject({ go: true, worst: 30, shown: 30, balance: 1_000, spent: 0 });
    expect(sent()).toEqual(NOTHING_SENT);
    // Confirmed: it leaves, once, and the balance is read again after it.
    const done = await guard.confirm(asked);
    expect(done).toMatchObject({ verdict: { go: true }, result: { words: 6 }, after: 1_000 });
    expect(sent()).toEqual({ ...NOTHING_SENT, completions: 1 });
    // A confirmation is good for one call.
    await expect(guard.confirm(asked)).resolves.toMatchObject({ verdict: { go: false, why: "not asked" } });
    expect(sent()).toEqual({ ...NOTHING_SENT, completions: 1 });
  });

  test("a step that finds its calls on the list is priced on the list read now, and run with the calls priced", async () => {
    const { guard, sent, store } = await opened();
    await guard.setCeiling(60);
    const given: unknown[] = [];
    const step = {
      name: "stand-in",
      input: "Model",
      spends: (catalog: Catalog, typed?: string) => {
        const model = typed || catalog.models.find((entry) => entry.capabilities?.maxOutputTokens)?.modelName;
        return model ? [{ model, input: 10_000, maxTokens: 1_000 }] : null;
      },
      run: async (host: AnnaHost, at: unknown) => {
        given.push(at);
        await host.llm.complete({ messages: [{ role: "user", content: "Hi" }], maxTokens: 10 }, null);
        return {};
      },
    };
    // Nothing typed: the model the list gives. Typed: that one.
    expect((await guard.ask(step)).verdict).toMatchObject({ go: true, worst: 30 });
    const asked = await guard.ask(step, "bare");
    expect(asked.verdict).toMatchObject({ go: true, worst: 30 });
    await guard.confirm(asked);
    expect(given).toEqual([{
      catalog: listing(1_000), input: "bare", past: false, spends: [{ model: "bare", input: 10_000, maxTokens: 1_000 }],
    }]);
    expect(sent()).toEqual({ ...NOTHING_SENT, completions: 1 });
    // No model to be found: refused, and nothing sent.
    store.model.setCatalog({ models: [], quota: { remainingCU: 1_000 } });
    expect((await guard.ask(step)).verdict).toMatchObject({ go: false, why: "no model" });
    expect(sent()).toEqual({ ...NOTHING_SENT, completions: 1 });
  });

  test("a step whose worst cost would pass the session's ceiling, or leave less than 200, is refused", async () => {
    const { guard, sent, balance } = await opened();
    const step = asking("stand-in", [{ model: "m", input: 10_000, maxTokens: 1_000 }]);
    // No ceiling yet: nothing goes.
    expect((await guard.ask(step)).verdict).toMatchObject({ go: false, why: "no ceiling" });
    await guard.setCeiling(29);
    expect((await guard.ask(step)).verdict).toMatchObject({ go: false, why: "ceiling", worst: 30 });
    await guard.setCeiling(30);
    expect((await guard.ask(step)).verdict).toMatchObject({ go: true });
    // 229 left: 30 more would leave 199.
    balance(229);
    await guard.setCeiling(1_000);
    expect((await guard.ask(step)).verdict).toMatchObject({ go: false, why: "floor", balance: 229 });
    balance(230);
    await guard.setCeiling(1_000);
    expect((await guard.ask(step)).verdict).toMatchObject({ go: true });
    // Unpriced, or with no balance to read: nothing goes either.
    expect((await guard.ask(asking("stand-in", [{ model: "pictures", input: 10 }]))).verdict).toMatchObject({ go: false, why: "unpriced" });
    balance(undefined);
    expect((await guard.ask(step)).verdict).toMatchObject({ go: false, why: "no balance" });
    expect(sent()).toEqual(NOTHING_SENT);
  });

  test("a step allowed when asked is refused at its confirmation if the balance has moved since", async () => {
    const { guard, sent, balance } = await opened();
    await guard.setCeiling(60);
    const asked = await guard.ask(asking("stand-in", [{ model: "m", input: 10_000, maxTokens: 1_000 }]));
    expect(asked.verdict.go).toBe(true);
    balance(960);
    await expect(guard.confirm(asked)).resolves.toMatchObject({ verdict: { go: false, why: "ceiling", spent: 40 } });
    expect(sent()).toEqual(NOTHING_SENT);
  });

  test("a step whose price rose between its two clicks is refused at its Confirm, and one whose price fell goes", async () => {
    const { guard, sent, store } = await opened();
    await guard.setCeiling(500);
    const priced = (outputCU: number): Catalog => ({
      models: [{ modelName: "m", pricing: perMillion(1_000, outputCU), capabilities: { maxOutputTokens: 2_000 } }],
      quota: { remainingCU: 1_000 },
    });
    const step = asking("stand-in", [{ model: "m", input: 10_000, maxTokens: 1_000 }]);
    const asked = await guard.ask(step);
    expect(asked.verdict).toMatchObject({ go: true, shown: 30 });
    // The model's price of what it writes doubled on the list between the two clicks: 45, not 30.
    store.model.setCatalog(priced(20_000));
    await expect(guard.confirm(asked)).resolves.toMatchObject({ verdict: { go: false, why: "changed", worst: 45 } });
    expect(sent()).toEqual(NOTHING_SENT);
    // Halved instead: what was shown still bounds it, and it leaves.
    store.model.setCatalog(priced(10_000));
    const again = await guard.ask(step);
    store.model.setCatalog(priced(5_000));
    await expect(guard.confirm(again)).resolves.toMatchObject({ verdict: { go: true, worst: 22.5 } });
    expect(sent()).toEqual({ ...NOTHING_SENT, completions: 1 });
  });

  test("a step whose calls are no longer those priced at its first click is refused at its Confirm", async () => {
    const { guard, sent, store } = await opened();
    await guard.setCeiling(500);
    const two = (a: number, b: number): Catalog => ({
      models: [{ modelName: "a", pricing: perMillion(1_000, a) }, { modelName: "b", pricing: perMillion(1_000, b) }],
      quota: { remainingCU: 1_000 },
    });
    // The cheapest of the list, as a measure picks it.
    const step = {
      ...asking("stand-in", []),
      spends: (catalog: Catalog) => {
        const out = (name: string) => (catalog.models.find((e) => e.modelName === name)!.pricing as { outputCU: number }).outputCU;
        return [{ model: out("a") <= out("b") ? "a" : "b", input: 10_000, maxTokens: 1_000 }];
      },
    };
    store.model.setCatalog(two(10_000, 20_000));
    const asked = await guard.ask(step);
    expect(asked.verdict).toMatchObject({ go: true, shown: 30 });
    // Now b is the cheaper, and cheaper than what was shown: still not the call confirmed.
    store.model.setCatalog(two(30_000, 5_000));
    await expect(guard.confirm(asked)).resolves.toMatchObject({ verdict: { go: false, why: "changed", worst: 22.5 } });
    expect(sent()).toEqual(NOTHING_SENT);
  });

  test("a step whose calls differ from those priced in any way is refused at its Confirm, though it costs no more", async () => {
    // Its price halved between the two clicks: each change below costs no more than what was shown.
    const priced = (outputCU: number): Catalog => ({
      models: [{ modelName: "m", pricing: perMillion(outputCU / 10, outputCU), capabilities: { maxOutputTokens: 2_000 } }],
      quota: { remainingCU: 1_000 },
    });
    const call = { model: "m", input: 10_000, maxTokens: 1_000 };
    const changes: [string, Spend[], Spend[]][] = [
      ["one call more", [call], [call, call]],
      ["more tokens sent", [call], [{ ...call, input: 12_000 }]],
      ["a higher maxTokens", [call], [{ ...call, maxTokens: 1_200 }]],
      ["a session's turn", [{ ...call, input: 3_000 }], [{ ...call, input: 3_000, session: true }]],
      ["the same calls in another order", [call, { ...call, input: 100 }], [{ ...call, input: 100 }, call]],
    ];
    for (const [change, before, after] of changes) {
      const { guard, sent, store } = await opened();
      store.model.setCatalog(priced(10_000));
      await guard.setCeiling(500);
      let calls = before;
      const step = { ...asking("stand-in", []), spends: () => calls };
      const asked = await guard.ask(step);
      expect(asked.verdict, change).toMatchObject({ go: true });
      store.model.setCatalog(priced(5_000));
      calls = after;
      const done = await guard.confirm(asked);
      expect(done.verdict, change).toMatchObject({ go: false, why: "changed" });
      if (!done.verdict.go && asked.verdict.go) expect(done.verdict.worst!, change).toBeLessThanOrEqual(asked.verdict.shown);
      expect(sent(), change).toEqual(NOTHING_SENT);
    }
  });

  test("what the session spent is read from the balance, and counts what was spent outside the probe", async () => {
    const { guard, balance } = await opened();
    await guard.setCeiling(60);
    expect(await guard.budget()).toEqual({ ceiling: 60, start: 1_000 });
    const step = asking("stand-in", [{ model: "m", input: 10_000, maxTokens: 1_000 }]);
    // The edition spent 40 between two steps, without the probe knowing.
    balance(960);
    expect((await guard.ask(step)).verdict).toMatchObject({ go: false, why: "ceiling", spent: 40, balance: 960 });
    // A smaller step still fits under what is left of the ceiling.
    expect((await guard.ask(asking("stand-in", [{ model: "m", input: 10_000, maxTokens: 100 }]))).verdict)
      .toMatchObject({ go: true, spent: 40, worst: 16.5 });
    // A balance typed by hand stands in only where the host says none.
    guard.typeBalance(500);
    expect(await guard.balanceNow()).toBe(960);
    balance(undefined);
    expect(await guard.balanceNow()).toBe(500);
    expect((await guard.ask(step)).verdict).toMatchObject({ go: false, why: "ceiling", spent: 500 });
  });

  test("a balance typed by hand is good for one step: the next waits for a balance typed again", async () => {
    const { guard, sent } = await opened(null);
    guard.typeBalance(1_000);
    await guard.setCeiling(60);
    const step = asking("stand-in", [{ model: "m", input: 10_000, maxTokens: 1_000 }]);
    const first = await guard.confirm(await guard.ask(step));
    expect(first).toMatchObject({ verdict: { go: true, balance: 1_000 }, after: null });
    expect(await guard.balances()).toEqual({ said: null, typed: null });
    // Under the ceiling still, but what the first spent is not known: nothing goes.
    expect((await guard.ask(step)).verdict).toMatchObject({ go: false, why: "no balance" });
    expect(sent()).toEqual({ ...NOTHING_SENT, completions: 1 });
    // Read again on the platform's console: what was spent is the gap from the start.
    guard.typeBalance(975);
    expect((await guard.ask(step)).verdict).toMatchObject({ go: true, spent: 25, balance: 975 });
    // A step that fails spends its typed balance all the same.
    const failing = { ...step, run: async () => Promise.reject(new Error("The host broke off.")) };
    await expect(guard.confirm(await guard.ask(failing))).rejects.toThrow("The host broke off.");
    expect((await guard.ask(step)).verdict).toMatchObject({ go: false, why: "no balance" });
    expect(sent()).toEqual({ ...NOTHING_SENT, completions: 1 });
    // And a step that failed lets the next one go.
    guard.typeBalance(975);
    await expect(guard.confirm(await guard.ask(step))).resolves.toMatchObject({ verdict: { go: true, spent: 25 } });
    expect(sent()).toEqual({ ...NOTHING_SENT, completions: 2 });
  });

  test("a balance the host says leaves a typed one where it was", async () => {
    const { guard } = await opened(1_000);
    guard.typeBalance(500);
    await guard.setCeiling(60);
    await guard.confirm(await guard.ask(asking("stand-in", [{ model: "m", input: 10_000, maxTokens: 1_000 }])));
    expect(await guard.balances()).toEqual({ said: 1_000, typed: 500 });
  });

  test("only quotaShape may pass the ceiling, and only above 1.5 times the balance", async () => {
    const { guard, sent } = await opened(300);
    await guard.setCeiling(60);
    // Its worst cost, 65,536 tokens written: far over the ceiling, and over 1.5 times the 300 left,
    // so the host refuses it before any model. Shown: what it would cost if the host let it through.
    const spends = [{ model: "m", input: 100, maxTokens: 65_536 }];
    const ifServed = [{ model: "m", input: 100, maxTokens: 64 }];
    // As the measure does: it streams only when let past, and otherwise says it skipped.
    const shape = {
      ...asking(guard.PAST_CEILING, spends), ifServed,
      run: async (host: AnnaHost, judged: { past: boolean }) => {
        if (!judged.past) return { skipped: true };
        await host.llm.complete({ messages: [{ role: "user", content: "Answer with one word." }], maxTokens: 10 }, null);
        return { skipped: false };
      },
    };
    expect(guard.PAST_CEILING).toBe("quotaShape");
    const asked = await guard.ask(shape);
    expect(asked.verdict).toMatchObject({ go: true, past: true });
    if (!asked.verdict.go) throw new Error("refused");
    expect(asked.verdict.worst).toBeCloseTo((0.1 + 655.36) * 1.5);
    expect(asked.verdict.shown).toBeCloseTo((0.1 + 0.64) * 1.5);
    // Any other name, the same numbers: refused.
    expect((await guard.ask({ ...asking("thinking", spends), ifServed })).verdict).toMatchObject({ go: false });
    // Back under: confirmed, it leaves.
    await expect(guard.confirm(asked)).resolves.toMatchObject({ verdict: { go: true, past: true }, result: { skipped: false } });
    expect(sent()).toEqual({ ...NOTHING_SENT, completions: 1 });
  });

  test("quotaShape within 1.5 times the balance is not let past: it goes with nothing priced, and sends nothing", async () => {
    const { guard, sent, balance } = await opened(1_000);
    const spends = [{ model: "m", input: 100, maxTokens: 65_536 }];
    const ifServed = [{ model: "m", input: 100, maxTokens: 64 }];
    const shape = {
      ...asking(guard.PAST_CEILING, spends), ifServed,
      run: async (host: AnnaHost, judged: { past: boolean }) => {
        if (!judged.past) return { skipped: true };
        await host.llm.complete({ messages: [{ role: "user", content: "Answer with one word." }], maxTokens: 10 }, null);
        return { skipped: false };
      },
    };
    // Its worst cost, some 983, over the balance but within 1.5 times it: the host could take it to
    // the model, so it is never let past the ceiling.
    for (const left of [700, 1_000]) {
      balance(left);
      await guard.setCeiling(60);
      const asked = await guard.ask(shape);
      expect(asked.verdict, `balance ${left}`).toMatchObject({ go: true, past: false, shown: 0 });
      await expect(guard.confirm(asked)).resolves.toMatchObject({ verdict: { go: true, past: false }, result: { skipped: true } });
    }
    expect(sent()).toEqual(NOTHING_SENT);
    // Let past at its first click, no longer at its second: not what was confirmed.
    balance(300);
    await guard.setCeiling(60);
    const asked = await guard.ask(shape);
    expect(asked.verdict).toMatchObject({ go: true, past: true });
    balance(1_000);
    await expect(guard.confirm(asked)).resolves.toMatchObject({ verdict: { go: false, why: "changed" } });
    // And the other way: skipped when asked, past when confirmed.
    const skipped = await guard.ask(shape);
    expect(skipped.verdict).toMatchObject({ go: true, past: false });
    balance(300);
    await expect(guard.confirm(skipped)).resolves.toMatchObject({ verdict: { go: false, why: "changed" } });
    expect(sent()).toEqual(NOTHING_SENT);
  });
});
