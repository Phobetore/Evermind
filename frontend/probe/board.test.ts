import { afterEach, describe, expect, test, vi } from "vitest";
import type { AnnaHost } from "@/data/anna/host";
import { FakeHost, FakeStore, type Call } from "@/data/anna/fake/store";
import { openWindow } from "@/data/anna/fake/window";

afterEach(() => vi.restoreAllMocks());

/** Every key under the prefix, on the server, with no window in between. */
async function keysOf(store: FakeStore, prefix = ""): Promise<string[]> {
  const { storage } = new FakeHost(store);
  const out: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await storage.list({ prefix, cursor, limit: 500 });
    out.push(...page.items.map((item) => item.key));
    if (!page.next_cursor) return out;
    cursor = page.next_cursor;
  }
}

/** A window of the edition with the probe's board on it, and what it wrote to the console. */
async function opened() {
  const lines: unknown[][] = [];
  vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => void lines.push(args));
  const store = new FakeStore();
  const { host, data } = await openWindow(store);
  const calls: { call: Call; key: string }[] = [];
  host.beforeCall = (call, key) => void calls.push({ call, key });
  const { Board } = await import("./board");
  const { baseSteps } = await import("./steps");
  const written = () => calls.filter(({ call }) => call === "set" || call === "delete").map(({ key }) => key);
  const records = () => lines.filter(([tag]) => tag === "[probe]").map(([, json]) => JSON.parse(json as string));
  return { store, host, data, calls, Board, baseSteps, written, records };
}

const named = (board: { rows: { name: string; state: string; worst?: number }[] }, name: string) =>
  board.rows.find((row) => row.name === name);

describe("the board", () => {
  test("the first buttons are there, each with its state", async () => {
    const { Board, baseSteps } = await opened();
    const board = new Board(baseSteps(), () => {});
    expect(board.rows.map((row) => row.name)).toEqual([
      "Balance", "Set ceiling", "Openings", "Fabricate 20 cards", "Fabricate the rest", "Empty the store",
    ]);
    expect(board.rows.every((row) => row.state === "ready")).toBe(true);
  });

  test("a field asks for a number only where a number is typed: a model, an id or JSON is text on a phone", async () => {
    const { Board } = await opened();
    const { allSteps } = await import("./steps");
    const board = new Board(allSteps(), () => {});
    const kinds = Object.fromEntries(board.rows.filter((row) => row.input).map((row) => [row.name, row.kind]));
    expect(kinds).toMatchObject({ Balance: "number", "Set ceiling": "number", thinking: "text", quotaShape: "text" });
    expect(Object.entries(kinds).filter(([, kind]) => kind === "number").map(([name]) => name)).toEqual(["Balance", "Set ceiling"]);
  });

  test("Empty the store asks twice, then leaves no key", async () => {
    const { store, data, Board, baseSteps } = await opened();
    await data.personas.create({ name: "P", description: "", is_default: false });
    const board = new Board(baseSteps(), () => {});
    await board.press("Set ceiling", "60");
    await board.press("Set ceiling", "60");
    expect((await keysOf(store)).length).toBeGreaterThan(1);
    expect(await keysOf(store, "probe/")).toContain("probe/budget");
    await board.press("Empty the store");
    expect(named(board, "Empty the store")?.state).toBe("confirm");
    expect(await keysOf(store, "probe/budget")).toEqual(["probe/budget"]);
    await board.press("Empty the store");
    expect(named(board, "Empty the store")?.state).toBe("done");
    expect(await keysOf(store)).toEqual([]);
  });

  test("Set ceiling asks twice before it writes", async () => {
    const { store, Board, baseSteps } = await opened();
    const board = new Board(baseSteps(), () => {});
    await board.press("Set ceiling", "60");
    expect(named(board, "Set ceiling")?.state).toBe("confirm");
    expect(await keysOf(store, "probe/")).toEqual([]);
    await board.press("Set ceiling", "60");
    expect(named(board, "Set ceiling")?.state).toBe("done");
    expect(await keysOf(store, "probe/budget")).toEqual(["probe/budget"]);
  });

  test("a step that asks a model shows its worst cost, and sends nothing before its Confirm", async () => {
    const { store, Board, baseSteps, records } = await opened();
    const measure = {
      name: "stand-in",
      spends: [{ model: "qwen3.8-flash", input: 1_000, maxTokens: 1_000 }],
      run: async (host: AnnaHost) => {
        await host.llm.complete({ messages: [{ role: "user", content: "Hi" }], maxTokens: 1_000 }, null);
        return { asked: 1 };
      },
    };
    const board = new Board([...baseSteps(), measure], () => {});
    await board.press("Set ceiling", "60");
    await board.press("Set ceiling", "60");
    await board.press("stand-in");
    // 1,000 sent at 129 a million and 1,000 written at 405, times 1.5.
    expect(named(board, "stand-in")).toMatchObject({ state: "confirm" });
    expect(named(board, "stand-in")?.worst).toBeCloseTo(((129 + 405) / 1_000) * 1.5);
    expect(store.model.completions).toEqual([]);
    await board.press("stand-in");
    expect(named(board, "stand-in")?.state).toBe("done");
    expect(store.model.completions).toHaveLength(1);
    expect(records().at(-1)).toMatchObject({ step: "stand-in", state: "done", result: { asked: 1 }, before: 1_000, after: 1_000 });
  });

  test("a step that asks a model takes what is typed beside it at its first click, and keeps it to its Confirm", async () => {
    const { Board, baseSteps } = await opened();
    const typed: (string | undefined)[] = [];
    const measure = {
      name: "stand-in",
      input: "Model",
      spends: (_: unknown, input?: string) => [{ model: input || "qwen3.8-flash", input: 1_000, maxTokens: 1_000 }],
      run: async (_: AnnaHost, judged: { input?: string }) => {
        typed.push(judged.input);
        return {};
      },
    };
    const board = new Board([...baseSteps(), measure], () => {});
    expect(named(board, "stand-in")).toMatchObject({ input: "Model" });
    await board.press("Set ceiling", "60");
    await board.press("Set ceiling", "60");
    await board.press("stand-in", "fake-free");
    // Free: what is typed at the first click is what was priced.
    expect(named(board, "stand-in")).toMatchObject({ state: "confirm", worst: 0 });
    await board.press("stand-in", "something else");
    expect(typed).toEqual(["fake-free"]);
  });

  test("one model step at a time: a Confirm while another step runs is refused, and the ceiling holds", async () => {
    const { store, Board, baseSteps, records } = await opened();
    // A host that takes what a call cost only once the call is over.
    let left = 1_000;
    const priced = () => store.model.setCatalog({
      models: [{ modelName: "m", pricing: { unit: "per_million_tokens", inputCU: 1_000, outputCU: 10_000 } }],
      quota: { remainingCU: left },
    });
    priced();
    // 10,000 sent and 1,600 written: 26, times 1.5, 39 each; two would pass a ceiling of 60.
    const measure = (name: string) => ({
      name,
      spends: [{ model: "m", input: 10_000, maxTokens: 1_600 }],
      run: async (host: AnnaHost) => {
        await host.llm.complete({ messages: [{ role: "user", content: "Hi" }], maxTokens: 1_600 }, null);
        left -= 39;
        priced();
        return {};
      },
    });
    const board = new Board([...baseSteps(), measure("one"), measure("two")], () => {});
    await board.press("Set ceiling", "60");
    await board.press("Set ceiling", "60");
    await board.press("one");
    await board.press("two");
    expect([named(board, "one")?.state, named(board, "two")?.state]).toEqual(["confirm", "confirm"]);
    await Promise.all([board.press("one"), board.press("two")]);
    expect(store.model.completions).toHaveLength(1);
    expect([named(board, "one")?.state, named(board, "two")?.state]).toEqual(["done", "failed"]);
    expect(records().findLast((r) => r.step === "two")).toMatchObject({ state: "refused", why: "busy" });
    // Once the first is over, the second is judged on what it spent, and refused.
    await board.press("two");
    expect(records().findLast((r) => r.step === "two")).toMatchObject({ state: "refused", why: "ceiling", spent: 39 });
    expect(store.model.completions).toHaveLength(1);
    expect(1_000 - left).toBeLessThanOrEqual(60);
  });

  test("a refused step fails, sends nothing, and says why in the console only", async () => {
    const { store, Board, baseSteps, records } = await opened();
    const measure = {
      name: "stand-in",
      spends: [{ model: "qwen3.8-flash", input: 1_000, maxTokens: 1_000 }],
      run: async () => ({}),
    };
    const board = new Board([...baseSteps(), measure], () => {});
    await board.press("stand-in");
    expect(named(board, "stand-in")?.state).toBe("failed");
    expect(records().at(-1)).toMatchObject({ step: "stand-in", state: "refused", why: "no ceiling" });
    expect(store.model.completions).toEqual([]);
  });

  test("every key the probe writes itself is under probe/", async () => {
    const { Board, baseSteps, written } = await opened();
    const measure = {
      name: "stand-in",
      spends: [{ model: "qwen3.8-flash", input: 1_000, maxTokens: 1_000 }],
      run: async (host: AnnaHost) => {
        await host.llm.complete({ messages: [{ role: "user", content: "Hi" }], maxTokens: 1_000 }, null);
        return {};
      },
    };
    const board = new Board([...baseSteps(), measure], () => {});
    const { noteOpening } = await import("./windows");
    await noteOpening();
    // All but Fabricate, whose keys are the edition's, and Empty the store, which deletes them all.
    for (const [name, input] of [["Balance", "500"], ["Set ceiling", "60"], ["Set ceiling", "60"], ["Openings"], ["stand-in"], ["stand-in"]]) {
      await board.press(name, input);
    }
    expect(written().length).toBeGreaterThan(5);
    expect(written().filter((key) => !key.startsWith("probe/"))).toEqual([]);
  });
});
