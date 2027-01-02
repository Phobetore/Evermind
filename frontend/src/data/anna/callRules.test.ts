import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { DataError } from "../errors";
import { costOf, errorOf, figuresOf, moneyOf, outcomeOf, pricingOf, thrown, tokensOf, type CallFigures, type Heard, type PricedModel } from "./callRules";
import { useHost } from "./host";
import { complete, failureOf, openSession, replay, runTurn, stream, type ModelEvent } from "./model";
import { FakeHost, FakeStore } from "./fake/store";
import type { Script } from "./fake/model";

// What the server has no word for: what this host says of a call, read as a server's figures. What
// is done with those is the server's, held by the recorded cases (cases.test.ts). Each call here is
// a real one of model.ts to a fake host.

const SECOND = 1_000;
const ESTIMATE = 500;
/** What the host's list says of the model asked for. */
const LISTED: PricedModel = { price_in: 129, price_out: 405 };

let store: FakeStore;
let host: FakeHost;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 19, 10) });
  store = new FakeStore();
  host = new FakeHost(store);
  useHost(host);
});
afterEach(() => vi.useRealTimers());

/** A call read to its end, or until it has written `stopAfter` pieces. */
async function heard(events: AsyncIterable<ModelEvent>, stopAfter = Infinity): Promise<Heard> {
  const said: Heard = { text: "", end: null };
  let pieces = 0;
  let over = false;
  void (async () => {
    for await (const event of events) {
      if (event.type === "delta") said.text += event.text;
      else if (event.type === "whole") said.text = event.text;
      else if (event.type === "meta") said.named = true;
      else said.end = event;
      if (event.type === "delta" && ++pieces === stopAfter) break;
    }
    over = true;
  })();
  for (let s = 0; s < 1_800 && !over; s++) await vi.advanceTimersByTimeAsync(SECOND);
  expect(over).toBe(true);
  return said;
}

const ASKED = { model: "qwen3.8-flash", maxTokens: 700 };
const plain = { ...ASKED, system: "You are Juno.", messages: [{ role: "user" as const, content: "Hi." }], mark: null };
const signal = () => new AbortController().signal;

/** A turn of a session, the host answering it so. */
async function turn(script: Script, stopAfter?: number): Promise<Heard> {
  store.model.queue("run", script);
  const session = (await openSession(plain.system, null))!;
  return heard(runTurn({ ...ASKED, session, runId: "run-1", system: plain.system, content: "Hi.", signal: signal(), mark: null }), stopAfter);
}

async function streamed(script: Script, stopAfter?: number): Promise<Heard> {
  store.model.queue("stream", script);
  return heard(stream(plain, signal()), stopAfter);
}

async function completed(script: Script): Promise<Heard> {
  store.model.queue("complete", script);
  const answer = complete(plain).then(
    ({ text, ...end }): Heard => ({ text, end: { type: "done", ...end } }),
    (error: DataError): Heard => ({ text: "", end: thrown(error) }),
  );
  await vi.advanceTimersByTimeAsync(60 * SECOND);
  return answer;
}

/** What the call leaves, its prompt estimated at ESTIMATE. */
function left(said: Heard, { stopped = false, price = LISTED }: { stopped?: boolean; price?: PricedModel } = {}) {
  const figures = figuresOf(said);
  const outcome = outcomeOf(errorOf(said), figures, { stopped, wrote: said.text !== "" });
  const tokens = tokensOf(figures, { outcome, prompt_estimate: ESTIMATE });
  const [cost, , from] = costOf(figures, tokens, pricingOf(price), { outcome, local: false });
  return { outcome, in: tokens.tokens_in, out: tokens.tokens_out, reasoning: tokens.reasoning, counted: tokens.source, cost, from };
}

const NOTHING = { in: 0, out: 0, reasoning: null, counted: "server", cost: 0, from: "none" };
/** What the engine's estimates of a call make at the price of the list. */
const estimated = (out: number) => ({ in: ESTIMATE, out, reasoning: null, counted: "estimated", cost: (ESTIMATE * 129 + out * 405) / 1e6, from: "computed" });

describe("a call answered", () => {
  test("an answer the host counted is the host's count", async () => {
    const usage = { prompt: 2_091, completion: 83, reasoning: 40 };
    for (const said of [await completed({ pieces: ["Hi."], usage }), await streamed({ pieces: ["Hi."], usage })]) {
      expect(left(said)).toMatchObject({ outcome: "whole", in: 2_091, out: 83, reasoning: 40, counted: "server" });
    }
    expect(left(await turn({ pieces: ["Hi."], usage }))).toMatchObject({ outcome: "whole", in: 2_091, out: 83, counted: "server" });
  });

  test("Energy the host said is reported", async () => {
    const usage = { prompt: 2_091, completion: 83 };
    for (const call of [completed, streamed]) {
      expect(left(await call({ pieces: ["Hi."], usage, credits: 0.31 }))).toMatchObject({ cost: 0.31, from: "reported" });
      // Nothing taken is said too: it is not a price to work out.
      expect(left(await call({ pieces: ["Hi."], usage, credits: 0 }))).toMatchObject({ cost: 0, from: "reported" });
      expect(left(await call({ pieces: ["Hi."], usage }))).toMatchObject({ cost: 0.303354, from: "computed" });
    }
  });

  test("a turn is at what the host says it took, whole, empty or failed on its way; one an older platform says nothing of is computed", async () => {
    const usage = { prompt: 2_091, completion: 83, reasoning: 40 };
    const counted = { in: 2_091, out: 83, counted: "server", cost: 0.31, from: "reported" };
    const said = await turn({ pieces: ["Hi."], usage, credits: 0.31 });
    expect(left(said)).toMatchObject({ outcome: "whole", reasoning: 40, ...counted });
    // Whatever the list says of its model, or does not.
    expect(left(said, { price: {} })).toMatchObject(counted);
    expect(left(await turn({ pieces: [], usage, credits: 0.31, fail: { code: "empty_completion", after: 0, inRun: true } }))).toMatchObject({ outcome: "empty", ...counted });
    for (const code of ["APP_PROVIDER_ERROR", "APP_QUOTA_EXCEEDED"]) {
      expect(left(await turn({ pieces: ["Half ", "a loaf"], usage, credits: 0.31, fail: { code, after: 1 } })), code).toMatchObject({ outcome: "failed", ...counted });
    }
    expect(left(await turn({ pieces: ["Hi."], usage }))).toMatchObject({ outcome: "whole", in: 2_091, out: 83, cost: 0.303354, from: "computed" });
  });

  test("a word that turns a call away is no refusal of one the host took Energy for", async () => {
    const end = { type: "failed", error: failureOf({ code: "APP_QUOTA_EXCEEDED" })! } as const;
    const usage = { input: 900, output: 0, reasoning: null, cached: null, credits: 0.1, said: null };
    expect(left({ text: "", end })).toEqual({ outcome: "refused", ...NOTHING });
    expect(left({ text: "", end: { ...end, usage: { ...usage, credits: 0 } } })).toEqual({ outcome: "refused", ...NOTHING });
    expect(left({ text: "", end: { ...end, usage } })).toMatchObject({ outcome: "failed", in: 900, cost: 0.1, from: "reported" });
  });

  test("a turn the host counted but did not price is computed at the price of its list", async () => {
    const said = await turn({ pieces: ["Hi."], usage: { prompt: 2_091, completion: 83 } });
    expect(left(said)).toMatchObject({ counted: "server", cost: 0.303354, from: "computed" });
    // Of a model the list does not price, only the counts are known.
    expect(left(said, { price: {} })).toMatchObject({ in: 2_091, out: 83, cost: null, from: "none" });
  });

  test("an answer the host did not count is estimated", async () => {
    // Read back from the history, which says no count.
    store.model.queue("run", { pieces: ["x".repeat(35)] });
    store.model.framesKeptMs = 0;
    const session = (await openSession(plain.system, null))!;
    void host.agent.run({ app_session_uuid: session, content: "Hi.", run_id: "run-1" }, { firstFrameTimeoutMs: SECOND });
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    expect(left(await heard(replay({ session, runId: "run-1", streamId: null, after: "", signal: signal() })))).toEqual({ outcome: "whole", ...estimated(11) });
  });

  test("what came is counted in whole characters, as the server counts them", async () => {
    const said = await streamed({ pieces: ["\u{1F600}".repeat(35)] }, 1);
    expect(figuresOf(said).chars_out).toBe(35);
  });

  test("an answer that ran into its ceiling says so, and is paid for all the same", async () => {
    const usage = { prompt: 2_091, completion: 83 };
    for (const call of [completed, streamed, turn]) {
      const cut = await call({ pieces: ["Half "], stop: "maxTokens", usage });
      expect(figuresOf(cut).cut).toBe(true);
      expect(left(cut)).toMatchObject({ outcome: "whole", cost: 0.303354 });
      expect(figuresOf(await call({ pieces: ["Whole."], usage })).cut).toBe(false);
    }
  });

  test("an end with no words is empty, not failed: it was read, thought about and paid for", async () => {
    for (const script of [{ pieces: [], stop: "maxTokens" }, { pieces: [], stop: "contentFilter" }, { pieces: [] }] as Script[]) {
      const usage = { prompt: 2_091, completion: 83 };
      for (const call of [completed, streamed, turn]) {
        const said = await call({ ...script, usage });
        expect(left(said), JSON.stringify(script)).toMatchObject({ outcome: "empty", counted: "server", cost: 0.303354 });
        expect(figuresOf(said).cut).toBe(script.stop === "maxTokens");
      }
    }
  });
});

describe("a call that did not end", () => {
  test("a reply stopped before its count is estimated from what arrived", async () => {
    const script = { pieces: ["x".repeat(20), "x".repeat(15), "never read"], usage: { prompt: 2_091, completion: 83 } };
    for (const call of [turn, streamed]) expect(left(await call(script, 2), { stopped: true })).toEqual({ outcome: "stopped", ...estimated(11) });
  });

  test("a reply left before its end is what the host says it took, once it does, however it ended here", async () => {
    const script = { pieces: ["x".repeat(20), "x".repeat(15), "never read"], usage: { prompt: 2_091, completion: 83 } };
    const said = await turn(script, 2);
    const took = { input: 2_091, output: 61, reasoning: 5, cached: null, credits: 0.22, said: null };
    const counted = { in: 2_091, out: 61, reasoning: 5, counted: "server", cost: 0.22, from: "reported" };
    expect(left({ ...said, took }, { stopped: true })).toEqual({ outcome: "stopped", ...counted });
    expect(left({ ...said, took })).toEqual({ outcome: "whole", ...counted });
    // The end its own page kept in the story counts less than the host does.
    const kept = { type: "done", stop: null, usage: { ...took, output: 9, credits: null }, model: null } as const;
    expect(left({ ...said, end: kept, took })).toEqual({ outcome: "whole", ...counted });
  });

  test("a call refused with a code read nothing and cost nothing", async () => {
    const script = { pieces: ["Hi."], fail: { code: "APP_QUOTA_EXCEEDED", after: -1 } };
    for (const call of [turn, streamed, completed]) expect(left(await call(script))).toEqual({ outcome: "refused", ...NOTHING });
  });

  test("a code after pieces is failed, not refused", async () => {
    const script = { pieces: ["x".repeat(20), "x".repeat(15), "never read"], fail: { code: "APP_PROVIDER_ERROR", after: 2 } };
    for (const call of [turn, streamed]) expect(left(await call(script))).toEqual({ outcome: "failed", ...estimated(11) });
  });

  test("no credit, too many calls or the host's line given up, in place of a first word, is a refusal: no model was asked", async () => {
    for (const code of ["APP_QUOTA_EXCEEDED", "rate_limited", "queue_timeout"]) {
      const script = { pieces: ["x".repeat(35)], fail: { code, after: 0 } };
      for (const call of [turn, streamed]) {
        expect(left(await call(script)), code).toEqual({ outcome: "refused", ...NOTHING });
      }
      // After one, what came was written.
      for (const call of [turn, streamed]) {
        expect(left(await call({ ...script, fail: { code, after: 1 } })), code).toEqual({ outcome: "failed", ...estimated(11) });
      }
    }
  });

  test("a code that only says the answer did not come is no refusal: it may have been written", async () => {
    const lost = [
      "timeout", "host_timeout", "timed_out", "network_error", "aborted", 504, -32001, -32000, 23, 20, 19,
    ];
    for (const code of [...lost, "invalid_request", "permission_denied", "provider_error", -32601, -32602]) {
      const end = { outcome: lost.includes(code) ? "failed" : "refused", ...(lost.includes(code) ? estimated(0) : NOTHING) };
      const error = Object.assign(new Error("No."), { code });
      expect(left({ text: "", end: thrown(failureOf(error)!) }), String(code)).toEqual(end);
      host.llm.stream = () => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(error) }) });
      expect(left(await heard(stream(plain, signal()))), String(code)).toEqual(end);
    }
  });

  test.each(["APP_RATE_LIMITED", "APP_QUOTA_EXCEEDED", "APP_PROVIDER_ERROR"])("a run known failed by its status alone (%s) is no refusal: what it wrote was never read", async (code) => {
    store.model.queue("run", { pieces: ["x".repeat(35), "never written"], fail: { code, after: 1 } });
    store.model.framesKeptMs = 0;
    const session = (await openSession(plain.system, null))!;
    void host.agent.run({ app_session_uuid: session, content: "Hi.", run_id: "run-1" }, { firstFrameTimeoutMs: SECOND });
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    const said = await heard(replay({ session, runId: "run-1", streamId: null, after: "", signal: signal() }));
    expect(said.end).toMatchObject({ type: "failed", unread: true });
    expect(left(said)).toEqual({ outcome: "failed", ...estimated(0) });
  });

  test("another code in place of the first piece is failed: the model may have begun", async () => {
    const script = { pieces: [], fail: { code: "APP_PROVIDER_ERROR", after: 0 } };
    for (const call of [turn, streamed]) expect(left(await call(script))).toEqual({ outcome: "failed", ...estimated(0) });
  });

  test("a plain call whose answer was lost is failed and estimated", async () => {
    const script = { pieces: ["Hi."], fail: { code: "transport", after: -1 } };
    for (const call of [completed, streamed]) expect(left(await call(script))).toEqual({ outcome: "failed", ...estimated(0) });
  });

  test("a run the host never had is refused: nothing was paid", async () => {
    host.failNext("run", "transport");
    expect(left(await turn({ pieces: ["Hi."] }))).toEqual({ outcome: "refused", ...NOTHING });
  });

  test("a run the host had, then knows no more, is failed and estimated", async () => {
    host.failNext("run", "transport");
    const lost = await turn({ pieces: ["Hi."] });
    expect(left({ ...lost, named: true })).toEqual({ outcome: "failed", ...estimated(0) });
    expect(left({ ...lost, text: "x".repeat(35) })).toEqual({ outcome: "failed", ...estimated(11) });
  });

  test("a run whose session is gone may have been written: failed and estimated", async () => {
    const session = (await openSession(plain.system, null))!;
    await host.agent.remove({ app_session_uuid: session });
    const said = await heard(replay({ session, runId: "run-1", streamId: null, after: "", signal: signal(), resumed: true }));
    expect(said).toMatchObject({ text: "", end: { type: "failed", error: { kind: "window_closed" } } });
    expect(left(said)).toEqual({ outcome: "failed", ...estimated(0) });
  });
});

describe("an amount", () => {
  const figures = (cost: unknown): CallFigures =>
    ({ usage: { cost }, usage_final: true, chars_out: 0, thought_chars: 0, sent: true, cut: false });
  const tokens = (tokens_in: number, tokens_out: number) =>
    ({ tokens_in, tokens_out, cached: null, cache_write: null, reasoning: null, source: "server" as const });

  // JSON has no word for these, so that no case holds them.
  test.each([NaN, Infinity, -Infinity])("of %s is not reported", (cost) => {
    expect(costOf(figures(cost), tokens(2_091, 83), pricingOf(LISTED), { outcome: "whole", local: false })).toEqual([0.303354, null, "computed"]);
  });

  test("is the server's to its last bit", () => {
    // What services/calls.py answers. The amounts of the cases are exact: they show no last bit.
    for (const [read, wrote, money] of [[1_500, 229, 0.286245], [1_507, 85, 0.228828]]) {
      expect(moneyOf(tokens(read, wrote), pricingOf(LISTED))).toBe(money);
    }
    // With a cache, whose amounts are added one by one after the rest of what was read.
    const cached = { ...tokens(2_933, 671), cached: 211, cache_write: 738 };
    const prices = pricingOf({ price_in: 2.44, price_out: 1.01, price_cache_read: 0.49, price_cache_write: 2.47 });
    expect(moneyOf(cached, prices)).toBe(0.007444920000000001);
  });
});
