import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ChatMessage } from "@/components/chat/ChatMessage";
import { ConfirmProvider } from "@/components/ui/Confirm";
import { I18nProvider } from "@/i18n/I18nProvider";
import { translatorFor } from "@/i18n/variant";
import { estimateTokens } from "@/engine/tokens";
import { roundHalfEven } from "@/engine/ways";
import type { Character, Message, TurnState } from "@/types";
import type { Script } from "./fake/model";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import { openWindow } from "./fake/window";
import { thinkingAllowance, type ModelRow } from "./learning";
import { DEFAULT_MODEL, HOST_WINDOW, REPLY_CEILING_MAX } from "./model";

// How a reply ends, what is kept with it and what the page says under it, as this edition writes
// it; and what the host's counts teach the page of its model.

// The page as this edition draws it: its own wording.
vi.mock("@/data/edition", async (real) => {
  const actual = await real<typeof import("@/data/edition")>();
  return { ...actual, data: new Proxy(actual.data, { get: (target, key) => (key === "edition" ? "anna" : Reflect.get(target, key)) }) };
});

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const t = translatorFor("en", "anna");
/** What a way's room of 1,024 becomes for a model known to reason whose thinking was never measured. */
const ROOM_TO_THINK = 1024 + 3072;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 10, 30, 10) });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function windowOn(store: FakeStore) {
  const { host, data } = await openWindow(store);
  const story = await import("./story");
  const calls: { call: Call; key: string }[] = [];
  host.beforeCall = async (call, key) => {
    calls.push({ call, key });
  };
  return { host, data, story, calls };
}
type Win = Awaited<ReturnType<typeof windowOn>>;

const server = (store: FakeStore) => new FakeHost(store).storage;
const valueOf = async <T,>(store: FakeStore, key: string) => (await server(store).get({ key })).value as T;
const has = async (store: FakeStore, key: string) => (await server(store).get({ key })).exists;
const ended = async (store: FakeStore, id: string) => (await valueOf<{ turn: unknown }>(store, `t/${id}`)).turn === null;

async function until(done: () => boolean | Promise<boolean>, most = 10 * MINUTE): Promise<void> {
  for (let ms = 0; ms < most; ms += 100) {
    if (await done()) return;
    await vi.advanceTimersByTimeAsync(100);
  }
  throw new Error("It never came.");
}

async function scene(description = "A baker.") {
  const store = new FakeStore();
  const a = await windowOn(store);
  const made = await a.data.characters.create({ name: "Ana", description, greeting: "Welcome." } as never);
  await a.data.personas.create({ name: "Alex", description: "" } as never);
  const convo = await a.data.conversations.create({ character_id: made.id, persona_id: null, model_id: null });
  return { store, a, id: convo.id };
}

const send = (w: Win, id: string, content: string) => w.data.turns.start({ conversation_id: id, mode: "send", content });
const regenerate = (w: Win, id: string) => w.data.turns.start({ conversation_id: id, mode: "regenerate" });
const messagesOf = async (w: Win, id: string) => (await w.story.read(id))!.messages;
const lastOf = async (w: Win, id: string) => (await messagesOf(w, id)).at(-1)!;
const learned = (store: FakeStore, name = DEFAULT_MODEL) => valueOf<ModelRow & { _ops?: unknown }>(store, `hm/${name}`);

/** The turn's state as the page reads it once nothing is being written. */
async function over(w: Win, id: string): Promise<Extract<TurnState, { running: false }>> {
  const state = await w.data.turns.state(id);
  if (state.running) throw new Error("Still running.");
  return state;
}

/** One message as this edition's page draws it, the last of its story, with what the chat page
 *  gives it here: no AI of its own whose ceiling could be lifted, the way's length that can be. */
function drawn(message: Message): string {
  vi.stubGlobal("document", { activeElement: null, documentElement: {} });
  const element = createElement(ChatMessage, {
    message, character: { name: "Ana" } as Character, persona: null, isLast: true, after: 0, busy: false,
    onSwipe: () => {}, onRegenerate: () => {}, onContinue: () => {}, onEdit: async () => true,
    onDeleteFrom: async () => {}, onBranch: async () => {}, onLongHere: async () => {},
  });
  return renderToStaticMarkup(
    createElement(I18nProvider, { initialLocale: "en", children: createElement(ConfirmProvider, null, element) }),
  ).replace(/&#x27;/g, "'");
}

describe("how a reply ends, and what is said under it", () => {
  test("a whole reply keeps what the host counted and the model asked and served, and nothing is said under it", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["Fresh ", "bread."], usage: { prompt: 900, completion: 7 } });
    await send(a, id, "Hello.");
    await until(() => ended(store, id));
    const reply = await lastOf(a, id);
    expect(reply.meta.usage).toEqual({ prompt: 900, completion: 7, model_id: DEFAULT_MODEL, model: DEFAULT_MODEL });
    expect(reply.meta).not.toHaveProperty("interrupted");
    expect(reply.meta).not.toHaveProperty("ceiling");
    expect((await over(a, id)).outcome).toBeNull();
    const html = drawn(reply);
    expect(html).toContain("Fresh bread.");
    expect(html).not.toContain(t("chat.message.interrupted"));
    expect(html).not.toContain("data-ceiling");
  });

  test("a reply cut at its ceiling says the room its way keeps was filled, and offers to continue or write long here, never to lift an ai's ceiling", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["She began to "], stop: "maxTokens" });
    await send(a, id, "Tell me.");
    await until(() => ended(store, id));
    const reply = await lastOf(a, id);
    const sent = store.model.runs[0].maxTokens;
    expect(reply.meta.ceiling).toEqual({ "0": sent });
    expect(reply.meta.cut).toEqual({ "0": { mode: "auto", length: "medium", thought: false, model_id: DEFAULT_MODEL } });
    expect(reply.meta).not.toHaveProperty("interrupted");
    const html = drawn(reply);
    expect(html).toContain(t("chat.message.cutRoom.medium"));
    expect(html).toContain(t("chat.message.extend"));
    expect(html).toContain(t("chat.message.longHere"));
    expect(html).not.toContain(t("ai.notice.letEvermind"));
    expect(html).not.toMatch(/My AIs/);
  });

  test("words the host filtered are kept, cut short, and why is said in this edition's words", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["She ", "said"], stop: "contentFilter", usage: { prompt: 900, completion: 2 } });
    await send(a, id, "Go on.");
    await until(() => ended(store, id));
    const messages = await messagesOf(a, id);
    const reply = messages.at(-1)!;
    expect(reply).toMatchObject({ role: "assistant", content: "She said", meta: { interrupted: [0] } });
    // Cut short: it teaches nothing, and the person's message has its reply.
    expect(await has(store, `hm/${DEFAULT_MODEL}`)).toBe(false);
    expect(messages.at(-2)!.meta).not.toHaveProperty("unanswered");
    expect((await over(a, id)).outcome).toMatchObject({ kind: "model_withheld", reason: "contentFilter", mode: "send" });
    expect(drawn(reply)).toContain(t("chat.message.interrupted"));
    expect(t("errors.modelWithheld")).not.toContain("contentFilter");
  });

  test("a reply with words that ends for another reason than a filter is kept whole, as the server keeps it", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["She ", "said"], stop: "toolUse", usage: { prompt: 900, completion: 2 } });
    await send(a, id, "Go on.");
    await until(() => ended(store, id));
    const reply = await lastOf(a, id);
    expect(reply).toMatchObject({ role: "assistant", content: "She said" });
    expect(reply.meta).not.toHaveProperty("interrupted");
    expect((await over(a, id)).outcome).toBeNull();
    expect(await learned(store)).toMatchObject({ usage_seen: 1 });
  });

  test("a reply the host filtered whole leaves the person's message waiting, and says why", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: [], stop: "contentFilter" });
    await send(a, id, "Go on.");
    await until(() => ended(store, id));
    const last = await lastOf(a, id);
    expect(last).toMatchObject({ role: "user", meta: { unanswered: { kind: "model_withheld", reason: "contentFilter" } } });
    expect((await over(a, id)).outcome).toMatchObject({ kind: "model_withheld", reason: "contentFilter" });
  });

  test("a reply stopped keeps the words shown, cut short, with nothing to tell", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: Array.from({ length: 60 }, (_, i) => `w${i} `), every: 500 });
    await send(a, id, "Talk.");
    await until(async () => ((await valueOf<{ turn: { partial: string } | null }>(store, `t/${id}`)).turn?.partial ?? "").length > 10);
    await a.data.turns.stop(id);
    await until(() => ended(store, id));
    const reply = await lastOf(a, id);
    expect(reply.meta.interrupted).toEqual([0]);
    expect((await over(a, id)).outcome).toBeNull();
    expect(drawn(reply)).toContain(t("chat.message.interrupted"));
  });

  test("a reply whose window was closed too long is kept cut short, and the window that comes back says why", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: Array.from({ length: 200 }, (_, i) => `w${i} `), every: 500 });
    await send(a, id, "Talk.");
    await until(async () => ((await valueOf<{ turn: { partial: string } | null }>(store, `t/${id}`)).turn?.partial ?? "").length > 20);
    a.host.halt();
    await vi.advanceTimersByTimeAsync(16 * MINUTE);
    const b = await windowOn(store);
    let state = await b.data.turns.state(id);
    await until(async () => {
      state = await b.data.turns.state(id);
      return !state.running;
    }, 5 * MINUTE);
    expect(state).toMatchObject({ running: false, outcome: { kind: "window_closed" } });
    const reply = await lastOf(b, id);
    expect(reply.meta.interrupted).toEqual([0]);
    expect(drawn(reply)).toContain(t("chat.message.interrupted"));
    expect(t("errors.windowClosed")).not.toMatch(/server/i);
  });
});

describe("the end of a turn carries what the next would read", () => {
  test("the end of a turn this page saw carries its glance, as an outlook of the current way reads it, and no cost that nobody read here", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["Fresh bread."] });
    await send(a, id, "Hello.");
    await until(() => ended(store, id));
    const state = await over(a, id);
    expect(state.glance).toEqual((await a.data.conversations.outlook(id, { only: "current" })).current);
    expect(state).not.toHaveProperty("spent");
    // Asked again on the same story: the same, read once.
    a.calls.length = 0;
    expect((await over(a, id)).glance).toEqual(state.glance);
    expect(a.calls.filter((c) => c.call === "get" && c.key.startsWith("c/"))).toEqual([]);
  });

  test("a window that followed the turn from another page carries its glance too", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: Array.from({ length: 20 }, (_, i) => `w${i} `), every: 500 });
    await send(a, id, "Talk.");
    const b = await windowOn(store);
    let followed = false;
    void b.data.turns.follow(id, () => {}).then(() => (followed = true));
    await until(() => followed);
    await until(() => ended(store, id));
    const state = await over(b, id);
    expect(state.glance).toEqual((await b.data.conversations.outlook(id, { only: "current" })).current);
  });

  test("a turn found over, never seen to run, carries none; and a glance goes once the story moved", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["Fresh bread."] });
    await send(a, id, "Hello.");
    await until(() => ended(store, id));
    const b = await windowOn(store);
    expect((await over(b, id)).glance).toBeUndefined();
    expect((await over(a, id)).glance).toBeTruthy();
    const reply = await lastOf(a, id);
    await a.data.messages.update(reply.id, { content: "Bread, warm." } as never);
    expect((await over(a, id)).glance).toBeUndefined();
  });
});

describe("what the host counts teaches the page its model", () => {
  test("the ratio learned from a whole reply widens the next prompt as on the server", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["First."] });
    await send(a, id, "Hello.");
    await until(() => ended(store, id));
    const first = (await lastOf(a, id)).meta.context as { used_tokens: number; budget: number; reply_room: number };
    // Uncounted: nothing learned but that the host said nothing.
    expect(await learned(store)).toMatchObject({ usage_seen: 0 });
    expect(first.budget).toBe(Math.max(512, Math.trunc(HOST_WINDOW - first.reply_room - Math.trunc(HOST_WINDOW * 0.06))));
    // The same story asked again, counted at four fifths of the estimate.
    const prompt = Math.round(first.used_tokens * 0.8);
    store.model.queue("run", { pieces: ["Second."], usage: { prompt, completion: 3 } });
    await regenerate(a, id);
    await until(() => ended(store, id));
    const row = await learned(store);
    expect(row).toMatchObject({ token_ratio: prompt / first.used_tokens, token_ratio_n: 1, fit_margin: null, usage_seen: 1 });
    expect(row.reply_tokens_avg).toEqual({ medium: { avg: 3, n: 1 } });
    // The next turn: a margin of 3 % now that a count was measured, and the story counted at the ratio.
    store.model.queue("run", { pieces: ["Third."] });
    await send(a, id, "More.");
    await until(() => ended(store, id));
    const next = (await lastOf(a, id)).meta.context as { budget: number; reply_room: number };
    const budget = Math.max(512, Math.trunc((HOST_WINDOW - next.reply_room - Math.trunc(HOST_WINDOW * 0.03)) / row.token_ratio!));
    expect(next.budget).toBe(budget);
    expect(next.budget).toBeGreaterThan(first.budget);
    // And what the conversation is said to read is what that turn read.
    expect((await a.data.conversations.outlook(id, { only: "current" })).current.budget).toBe(roundHalfEven(budget * row.token_ratio!));
  });

  test("a cut reply teaches nothing", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: Array.from({ length: 40 }, (_, i) => `w${i} `), every: 500, usage: { prompt: 500, completion: 40 } });
    await send(a, id, "Talk.");
    await until(async () => ((await valueOf<{ turn: { partial: string } | null }>(store, `t/${id}`)).turn?.partial ?? "").length > 10);
    await a.data.turns.stop(id);
    await until(() => ended(store, id));
    store.model.queue("run", { pieces: ["w0 ", "w1 ", "w2 "], fail: { code: "APP_PROVIDER_ERROR", after: 2 }, usage: { prompt: 500, completion: 3 } });
    await regenerate(a, id);
    await until(() => ended(store, id));
    expect((await lastOf(a, id)).meta.interrupted).toEqual([0, 1]);
    expect(await has(store, `hm/${DEFAULT_MODEL}`)).toBe(false);
  });

  test("the model served, other than the one asked for, is kept with the reply, learned under its name, and read by the next turn", async () => {
    const { store, a, id } = await scene();
    // It thinks first: learned of the model served, which the one asked for is not.
    store.model.queue("run", { pieces: ["<think>Hm.</think>", "Served."], model: "other-model", usage: { prompt: 1000, completion: 2 } });
    await send(a, id, "Hello.");
    await until(() => ended(store, id));
    expect(store.model.runs[0].model).toBe(DEFAULT_MODEL);
    expect(store.model.runs[0].maxTokens).toBe(1024);
    expect((await lastOf(a, id)).meta.usage).toMatchObject({ model_id: DEFAULT_MODEL, model: "other-model" });
    expect(await learned(store, "other-model")).toMatchObject({ reasons: 1 });
    expect(await has(store, `hm/${DEFAULT_MODEL}`)).toBe(false);
    store.model.queue("run", { pieces: ["Again."], model: "other-model" });
    await send(a, id, "More.");
    await until(() => ended(store, id));
    // Built as for the model served: one that reasons is sent what its thinking takes too.
    expect(store.model.runs[1].maxTokens).toBeGreaterThan(1024);
    // Still asked of the model this edition asks for.
    expect(store.model.runs[1].model).toBe(DEFAULT_MODEL);
  });

  test("replies of one length move its average, each counted on the last", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["First."], usage: { prompt: 900, completion: 7 } });
    await send(a, id, "Hello.");
    await until(() => ended(store, id));
    store.model.queue("run", { pieces: ["Second."], usage: { prompt: 950, completion: 11 } });
    await send(a, id, "More.");
    await until(() => ended(store, id));
    expect((await learned(store)).reply_tokens_avg).toEqual({ medium: { avg: 9, n: 2 } });
  });

  test("a model that reasons is given twice what its thinking took on average, its replies' visible words taken off", async () => {
    const { store, a, id } = await scene();
    const first = "<think>Bread.</think>Fresh bread.";
    store.model.queue("run", { pieces: [first], usage: { prompt: 900, completion: 1000 + estimateTokens(first) } });
    await send(a, id, "Hello.");
    await until(() => ended(store, id));
    expect((await learned(store)).reply_tokens_avg).toMatchObject({ thinking: { avg: 1000, n: 1 } });
    const second = "Warm bread, and butter.";
    store.model.queue("run", { pieces: [second], usage: { prompt: 950, completion: 2000 + estimateTokens(second) } });
    await send(a, id, "More.");
    await until(() => ended(store, id));
    expect((await learned(store)).reply_tokens_avg).toMatchObject({ thinking: { avg: 1500, n: 2 } });
    store.model.queue("run", { pieces: ["Still warm."] });
    await send(a, id, "And?");
    await until(() => ended(store, id));
    // The reply's own room, then twice the 1,500 its thinking took.
    expect(((await lastOf(a, id)).meta.context as { reply_room: number }).reply_room).toBe(1024 + 3000);
  });

  test("three counts that stay flat while the story grows say the story was read from its end, and teach no ratio", async () => {
    const { store, a, id } = await scene();
    const long = "Tell me about the bread, and the oven, and the morning. ".repeat(60);
    for (const [n, prompt] of [[0, 1000], [1, 1004], [2, 1002]] as const) {
      store.model.queue("run", { pieces: [`Reply ${n}.`], model: "other-model", usage: { prompt, completion: 3 } });
      const before = await has(store, "hm/other-model") ? await learned(store, "other-model") : null;
      await send(a, id, long);
      await until(() => ended(store, id));
      const reply = await lastOf(a, id);
      if (n < 2) {
        expect(reply.meta, String(n)).not.toHaveProperty("truncated");
        continue;
      }
      expect(reply.meta.truncated).toEqual({ read: 1002, window: HOST_WINDOW, version: 0, model_id: DEFAULT_MODEL, model: "other-model" });
      const row = await learned(store, "other-model");
      expect(row.token_ratio_n).toBe(before!.token_ratio_n);
      expect(row.token_ratio).toBe(before!.token_ratio);
    }
  });

  test("a reply cut at its ceiling teaches that its length takes as much at least, never less than was known of it; its continuation teaches none", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["She began to "], stop: "maxTokens", usage: { prompt: 900, completion: 40 } });
    await send(a, id, "Tell me.");
    await until(() => ended(store, id));
    expect(await learned(store)).toMatchObject({ usage_seen: 1, reply_tokens_avg: { medium: { avg: 40, n: 1 } } });
    store.model.queue("run", { pieces: ["walk home."], usage: { prompt: 950, completion: 4 } });
    await a.data.turns.start({ conversation_id: id, mode: "continue" });
    await until(() => ended(store, id));
    expect((await lastOf(a, id)).content).toBe("She began to walk home.");
    expect((await learned(store)).reply_tokens_avg).toEqual({ medium: { avg: 40, n: 1 } });
    // Cut shorter, as under a way of less room, it says nothing of how long a whole one is; cut longer, it does.
    for (const [completion, known] of [[30, { avg: 40, n: 1 }], [60, { avg: 50, n: 2 }]] as const) {
      store.model.queue("run", { pieces: ["And so "], stop: "maxTokens", usage: { prompt: 980, completion } });
      await send(a, id, "And then?");
      await until(() => ended(store, id));
      expect((await learned(store)).reply_tokens_avg).toEqual({ medium: known });
    }
  });

  test("what a reply taught is written before its turn is let go: the next turn reads it", async () => {
    const { store, a, id } = await scene();
    let letThrough = () => {};
    const held = new Promise<void>((resolve) => (letThrough = resolve));
    let holding = false;
    a.host.beforeCall = async (call, key) => {
      if (call === "set" && key.startsWith("hm/")) {
        holding = true;
        await held;
      }
    };
    store.model.queue("run", { pieces: ["First."], usage: { prompt: 900, completion: 2 } });
    await send(a, id, "Hello.");
    await until(() => holding);
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(await ended(store, id)).toBe(false);
    const refused = await send(a, id, "Again.").then(() => null, (error: unknown) => error);
    expect(refused).toMatchObject({ kind: "turn_running" });
    letThrough();
    await until(() => ended(store, id));
    expect(await learned(store)).toMatchObject({ usage_seen: 1 });
  });

  test("a model whose name could not be a key learns nothing, and its reply is kept whole", async () => {
    const { store, a, id } = await scene();
    const name = `vendor/${"m".repeat(200)}`;
    // The storage refuses such a key, as the platform does.
    await expect(server(store).set({ key: `hm/${name}`, value: {} })).rejects.toMatchObject({ code: "invalid_path" });
    a.calls.length = 0;
    store.model.queue("run", { pieces: ["<think>Hm.</think>", "Fresh bread."], model: name, usage: { prompt: 900, completion: 7 } });
    await send(a, id, "Hello.");
    await until(() => ended(store, id));
    const reply = await lastOf(a, id);
    expect(reply).toMatchObject({ role: "assistant", content: "Fresh bread." });
    expect(reply.meta).not.toHaveProperty("interrupted");
    expect(reply.meta.usage).toMatchObject({ model: name });
    expect(a.calls.filter((c) => c.key.startsWith(`hm/${name.slice(0, 10)}`))).toEqual([]);
    expect((await over(a, id)).outcome).toBeNull();
  });

  test("a turn written by a plain stream, where the host gave no session, teaches its model reasons when it only thought", async () => {
    const { store, a, id } = await scene();
    a.host.failNext("session", "permission_denied");
    store.model.queue("stream", { pieces: [], model: "stream-model", usage: { prompt: 500, completion: 40, reasoning: 40 } });
    await send(a, id, "Hello.");
    await until(() => ended(store, id));
    expect(store.model.streams).toHaveLength(1);
    expect((await over(a, id)).outcome).toMatchObject({ kind: "model_only_thought" });
    expect(await learned(store, "stream-model")).toMatchObject({ reasons: 1 });
  });

  test("a pen whose model counted reasoning teaches it reasons, words or none: the next turn leaves room for its thinking", async () => {
    const { store, a, id } = await scene();
    store.model.queue("stream", { pieces: [], usage: { prompt: 500, completion: 40, reasoning: 40 } });
    const refused = await new Promise<unknown>((resolve) => {
      a.data.turns.impersonate(id).then(() => resolve(null), resolve);
      void vi.advanceTimersByTimeAsync(MINUTE);
    });
    expect(refused).toMatchObject({ kind: "model_only_thought" });
    await until(() => has(store, `hm/${DEFAULT_MODEL}`), SECOND);
    expect(await learned(store)).toMatchObject({ reasons: 1 });
    store.model.queue("run", { pieces: ["Warm."] });
    await send(a, id, "More.");
    await until(() => ended(store, id));
    expect(store.model.runs[0].maxTokens).toBe(ROOM_TO_THINK);
  });

  test("a pen that wrote teaches the model the host served it and the one the story names, and the next press leaves room for its thinking", async () => {
    const { store, a, id } = await scene();
    const press = async () => {
      let written = false;
      void a.data.turns.impersonate(id).then(() => (written = true));
      await until(() => written);
    };
    const usage = { prompt: 500, completion: 40, reasoning: 40 };
    store.model.queue("stream", { pieces: ["I nod."], model: "pen-model", usage }, { pieces: ["I sit."], model: "pen-model", usage });
    await press();
    expect(await learned(store, "pen-model")).toMatchObject({ reasons: 1 });
    await press();
    expect(store.model.streams.map((call) => call.request.maxTokens ?? null)).toEqual([500, ROOM_TO_THINK]);
  });

  test("a pen that thinks its room away is given twice that at the next press, until there is no more to give, which it then says", async () => {
    const { store, a, id } = await scene();
    store.model.answer("stream", (ask) => {
      const most = ask.request!.maxTokens!;
      return { pieces: [], stop: "maxTokens", usage: { prompt: 500, completion: most, reasoning: most } };
    });
    const kinds: unknown[] = [];
    for (let n = 0; n < 3; n++) {
      a.data.turns.impersonate(id).then(() => kinds.push(null), (error: { kind?: string }) => kinds.push(error.kind));
      await until(() => kinds.length > n);
      await vi.advanceTimersByTimeAsync(SECOND);
    }
    expect(store.model.streams.map((call) => call.request.maxTokens)).toEqual([500, ROOM_TO_THINK, REPLY_CEILING_MAX]);
    expect(kinds).toEqual(["model_only_thought", "model_only_thought", "model_thinks_too_long"]);
  });

  test("a model that thinks first is learned to reason: its next turn sends and keeps room for its thinking", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["<think>Bread.</think>", "Fresh bread."], usage: { prompt: 1000, completion: 300 } });
    await send(a, id, "Hello.");
    await until(() => ended(store, id));
    const row = await learned(store);
    expect(row.reasons).toBe(1);
    expect(row.reply_tokens_avg).toMatchObject({ thinking: { n: 1 } });
    store.model.queue("run", { pieces: ["Warm."] });
    await send(a, id, "More.");
    await until(() => ended(store, id));
    expect(store.model.runs[1].maxTokens).toBe(1024 + thinkingAllowance(row));
    expect(((await lastOf(a, id)).meta.context as { reply_room: number }).reply_room).toBe(1024 + thinkingAllowance(row));
    // The pen is given the same room.
    store.model.queue("stream", { pieces: ["I nod."] });
    let written = false;
    void a.data.turns.impersonate(id).then(() => (written = true));
    await until(() => written);
    expect(store.model.streams.at(-1)!.request.maxTokens).toBe(1024 + thinkingAllowance(row));
  });

  test("a reply that only thinks still teaches that the model reasons: tried again, it is sent room for its thinking", async () => {
    const { store, a, id } = await scene();
    // Said by the host before the first word, and never counted: a turn's end gives no figure of it.
    store.model.queue("run", ...Array.from({ length: 2 }, () => ({ pieces: [], stop: "maxTokens" as const, reasons: true })), { pieces: ["Fresh bread."], reasons: true });
    await send(a, id, "Hello.");
    await until(() => ended(store, id));
    expect((await over(a, id)).outcome).toMatchObject({ kind: "model_only_thought", mode: "send" });
    expect(await learned(store)).toMatchObject({ reasons: 1 });
    for (let tries = 0; tries < 2; tries++) {
      await regenerate(a, id);
      await until(() => ended(store, id));
    }
    expect(await lastOf(a, id)).toMatchObject({ role: "assistant", content: "Fresh bread." });
    // One ask each: the same room again would fail, and be paid for, at every press.
    expect(store.model.runs.map((run) => run.maxTokens)).toEqual([1024, ROOM_TO_THINK, REPLY_CEILING_MAX]);
  });

  test.each<[string, object, Script, number[], string?]>([
    ["measured, that ran out", { thinking: { avg: 700, n: 5 } }, { pieces: [], stop: "maxTokens", reasons: true }, [1024 + 1400, 1024 + 2 * (1024 + 1400)]],
    // It had room to spare, and did not use it.
    ["measured, that ended on its own", { thinking: { avg: 700, n: 5 } },
      { pieces: [], reasons: true, usage: { prompt: 500, completion: 900, reasoning: 900 }, credits: 0.2 }, [1024 + 1400, 1024 + 1400]],
    ["never measured, that ran out", {}, { pieces: [], stop: "maxTokens", reasons: true }, [ROOM_TO_THINK, REPLY_CEILING_MAX]],
    // The same room is all it would be sent again: another try is not what is advised.
    ["that has all the room there is", { thinking: { avg: 6_000, n: 5 } }, { pieces: [], stop: "maxTokens", reasons: true }, [REPLY_CEILING_MAX, REPLY_CEILING_MAX], "model_thinks_too_long"],
    ["that has all the room there is, and did not use it", { thinking: { avg: 6_000, n: 5 } },
      { pieces: [], reasons: true, usage: { prompt: 500, completion: 900, reasoning: 900 }, credits: 0.2 }, [REPLY_CEILING_MAX, REPLY_CEILING_MAX]],
  ])("a reply of a model known to reason %s, is given twice what it only thought through when it is tried again, at most", async (_, averages, script, ceilings, kind = "model_only_thought") => {
    const { store, a, id } = await scene();
    await server(store).set({ key: `hm/${DEFAULT_MODEL}`, value: { reasons: 1, reply_tokens_avg: { ...averages, long: { avg: 900, n: 4 } } } });
    store.model.queue("run", script, { pieces: ["Fresh bread."], reasons: true, usage: { prompt: 900, completion: 300 } });
    await send(a, id, "Hello.");
    await until(() => ended(store, id));
    expect((await over(a, id)).outcome).toMatchObject({ kind });
    await regenerate(a, id);
    await until(() => ended(store, id));
    expect((await lastOf(a, id)).content).toBe("Fresh bread.");
    expect(store.model.runs.map((run) => run.maxTokens)).toEqual(ceilings);
    const after = await learned(store);
    expect(after.reply_tokens_avg).toMatchObject({ long: { avg: 900, n: 4 } });
    // What a whole reply then takes counts for as much as that one, and brings it back fast.
    if (ceilings[1] > ceilings[0]) expect(thinkingAllowance(after)).toBeLessThan(0.7 * 2 * ceilings[0]);
  });

  test("a reply with words whose model the host says reasons teaches it too, and what its thinking took", async () => {
    const { store, a, id } = await scene();
    const said = "Fresh bread.";
    store.model.queue("run", { pieces: [said], reasons: true, usage: { prompt: 900, completion: 700 + estimateTokens(said) } });
    await send(a, id, "Hello.");
    await until(() => ended(store, id));
    expect(await learned(store)).toMatchObject({ reasons: 1, reply_tokens_avg: { thinking: { avg: 700, n: 1 } } });
    store.model.queue("run", { pieces: ["Warm."], reasons: true });
    await send(a, id, "More.");
    await until(() => ended(store, id));
    expect(store.model.runs.map((run) => run.maxTokens)).toEqual([1024, 1024 + 1400]);
  });

  test("a reply stopped while its model thinks teaches that it reasons", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["Late."], reasons: true, firstAfter: MINUTE });
    await send(a, id, "Hello.");
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    await a.data.turns.stop(id);
    await until(() => ended(store, id));
    expect((await lastOf(a, id)).role).toBe("user");
    expect(await learned(store)).toMatchObject({ reasons: 1 });
  });

  test("a reply taken over by the next window teaches that its model reasons, as the turn's root says it", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["Fresh ", "bread."], reasons: true, firstAfter: 20 * SECOND });
    await send(a, id, "Hello.");
    await until(async () => (await valueOf<{ turn: { thinking?: boolean } | null }>(store, `t/${id}`)).turn?.thinking === true);
    a.host.halt();
    // Its frames are gone by then: nothing the host still gives says that it reasoned.
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    const b = await windowOn(store);
    await until(async () => !(await b.data.turns.state(id)).running, 5 * MINUTE);
    expect((await lastOf(b, id)).content).toBe("Fresh bread.");
    expect(await learned(store)).toMatchObject({ reasons: 1 });
    store.model.queue("run", { pieces: ["Warm."] });
    await send(b, id, "More.");
    await until(() => ended(store, id));
    expect(store.model.runs.map((run) => run.maxTokens)).toEqual([1024, ROOM_TO_THINK]);
  });

  test.each<[string, string | null, boolean, "send" | "regenerate"]>([
    ["none kept yet", null, false, "send"], ["the last one kept says another", "first-model", false, "send"],
    ["its end written by the next window", "first-model", true, "send"],
    // Nothing is written over the one kept, which goes on saying another.
    ["asked over the one that says another", "first-model", false, "regenerate"],
  ])("a reply that only thinks is tried again with room for its thinking though the host serves another model than the one the story names, %s", async (_, before, takenOver, mode) => {
    const { store, a, id } = await scene();
    if (before) {
      store.model.queue("run", { pieces: ["First."], model: before });
      await send(a, id, "Hello.");
      await until(() => ended(store, id));
    }
    const sent = store.model.runs.length;
    store.model.queue(
      "run", { pieces: [], stop: "maxTokens", reasons: true, model: "other-model", firstAfter: 5 * SECOND },
      { pieces: ["At last."], reasons: true, model: "other-model" },
    );
    await (mode === "send" ? send(a, id, "More.") : regenerate(a, id));
    let w = a;
    if (takenOver) {
      await vi.advanceTimersByTimeAsync(3 * SECOND);
      a.host.halt();
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      w = await windowOn(store);
      await until(async () => !(await w.data.turns.state(id)).running);
    } else await until(() => ended(store, id));
    expect((await over(w, id)).outcome).toMatchObject({ kind: "model_only_thought" });
    expect(await learned(store, "other-model")).toMatchObject({ reasons: 1 });
    await regenerate(w, id);
    await until(() => ended(store, id));
    expect((await lastOf(w, id)).content).toBe("At last.");
    expect(store.model.runs.slice(sent).map((run) => run.maxTokens)).toEqual([1024, ROOM_TO_THINK]);
  });

  test("a reply taken over that only thought is judged by the room it was sent, whatever its model was learned to take since", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: [], stop: "maxTokens", reasons: true, firstAfter: 30 * SECOND });
    await send(a, id, "Hello.");
    await until(() => store.model.runs.length === 1);
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    a.host.halt();
    // Another story of hers, meanwhile.
    await server(store).set({ key: `hm/${DEFAULT_MODEL}`, value: { reasons: 1, reply_tokens_avg: { thinking: { avg: 6_000, n: 5 } } } });
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    const b = await windowOn(store);
    await until(async () => !(await b.data.turns.state(id)).running);
    expect(store.model.runs.map((run) => run.maxTokens)).toEqual([1024]);
    // The next has far more room: it may well write.
    expect((await over(b, id)).outcome).toMatchObject({ kind: "model_only_thought" });
    expect(((await learned(store)).reply_tokens_avg as { thinking: object }).thinking).toMatchObject({ avg: 6_000, n: 5 });
  });

  test("a reply taken over keeps what its prompt was worked out at as it was sent, whatever its story has become since", async () => {
    const kept = async (longer: boolean) => {
      const { store, a, id } = await scene(`A baker. ${"She keeps the oven lit through the night. ".repeat(200)}`);
      store.model.queue("run", { pieces: ["Fresh ", "bread."], usage: { prompt: 3_200, completion: 7 }, firstAfter: 30 * SECOND });
      await send(a, id, "Hello.");
      await until(() => store.model.runs.length === 1);
      await vi.advanceTimersByTimeAsync(3 * SECOND);
      a.host.halt();
      const b = await windowOn(store);
      // Not enough for the count of the shorter prompt to be that of no such story.
      if (longer) await b.data.messages.update((await messagesOf(b, id))[1].id, { content: "The night was long. ".repeat(150), active_index: 0 });
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      await until(async () => !(await b.data.turns.state(id)).running);
      return { estimate: ((await lastOf(b, id)).meta.context as { used_tokens: number }).used_tokens, ratio: (await learned(store)).token_ratio };
    };
    const same = await kept(false);
    expect(same.ratio).toBeCloseTo(3_200 / same.estimate, 9);
    expect(await kept(true)).toEqual(same);
  });

  test.each<[string, "send" | "regenerate" | "continue", "stopped" | "failed" | "repeated", string[]]>([
    ["stopped by the person", "send", "stopped", []],
    ["failed midway", "send", "failed", []],
    ["stopped for repeating itself", "send", "repeated", []],
    ["stopped, the last one kept saying another", "send", "stopped", ["first-model"]],
    // The version written over takes its count with it: an earlier reply says, or none does.
    ["stopped, written over the only one that said", "regenerate", "stopped", ["first-model"]],
    ["stopped, written over one after another that says", "regenerate", "stopped", ["early-model", "first-model"]],
    ["stopped, written over one of the same model", "regenerate", "stopped", ["other-model"]],
    ["failed midway, going on with one after another that says", "continue", "failed", ["early-model", "first-model"]],
    ["stopped for repeating itself, written over the only one that said", "regenerate", "repeated", ["first-model"]],
  ])("a reply kept without the model it was served still teaches that it reasons, and the next turn leaves room for its thinking: %s", async (_, mode, how, before) => {
    const { store, a, id } = await scene();
    for (const model of before) {
      store.model.queue("run", { pieces: ["Once."], model, reasons: model === "other-model" });
      await send(a, id, "Hello.");
      await until(() => ended(store, id));
    }
    const sent = store.model.runs.length;
    const words = how === "repeated" ? `She sets the bread down. ${"He called us. He helped us. ".repeat(50)}` : "She sets the bread down.";
    store.model.queue("run", {
      pieces: words.split(" ").map((word) => `${word} `), every: SECOND, reasons: true, model: "other-model",
      ...(how === "failed" ? { fail: { code: "SOMETHING_ELSE", after: 3 } } : {}),
    });
    await a.data.turns.start({ conversation_id: id, mode, ...(mode === "send" ? { content: "More." } : {}) });
    if (how === "stopped") {
      await vi.advanceTimersByTimeAsync(3 * SECOND);
      await a.data.turns.stop(id);
    }
    await until(() => ended(store, id));
    const reply = await lastOf(a, id);
    expect(reply).toMatchObject({ role: "assistant", content: expect.stringContaining("She sets") });
    expect(reply.meta).toHaveProperty(how === "repeated" ? "repeated" : "interrupted");
    expect(reply.meta).not.toHaveProperty("usage");
    expect(await learned(store, "other-model")).toMatchObject({ reasons: 1 });
    store.model.queue("run", { pieces: ["Warm."], reasons: true, model: "other-model" });
    await send(a, id, "And then?");
    await until(() => ended(store, id));
    expect(store.model.runs.slice(sent).map((run) => run.maxTokens)).toEqual([before.includes("other-model") ? ROOM_TO_THINK : 1024, ROOM_TO_THINK]);
  });

  test.each<[string, (w: Win, id: string) => void]>([
    ["refuses to look", (w, id) => {
      w.host.beforeCall = async (call, key) => {
        if (call === "list" && key === `c/${id}`) throw Object.assign(new Error("Refused."), { code: "invalid_path" });
      };
    }],
    ["never answers", (w, id) => {
      w.host.beforeCall = (call, key) => (call === "list" && key === `c/${id}` ? new Promise(() => {}) : Promise.resolve());
    }],
  ])("a regenerate refused with no word is told, and soon, when the store %s for the reply it was about", async (_, hinder) => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["First."] }, { pieces: ["x"], firstAfter: 10 * SECOND, fail: { code: "quota_exceeded", after: 0 } });
    await send(a, id, "Hello.");
    await until(() => ended(store, id));
    await regenerate(a, id);
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    hinder(a, id);
    await until(() => ended(store, id), 40 * SECOND);
    expect((await valueOf<{ last: unknown }>(store, `t/${id}`)).last).toMatchObject({ kind: "model_no_credit", mode: "regenerate" });
  });

  test("a reply whose room ran out before a word, of which the host said nothing, is tried again with room for its thinking", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: [], stop: "maxTokens" }, { pieces: ["At last."] });
    await send(a, id, "Hello.");
    await until(() => ended(store, id));
    expect((await over(a, id)).outcome).toMatchObject({ kind: "model_only_thought" });
    await regenerate(a, id);
    await until(() => ended(store, id));
    expect((await lastOf(a, id)).content).toBe("At last.");
    expect(store.model.runs.map((run) => run.maxTokens)).toEqual([1024, ROOM_TO_THINK]);
  });

  test.each<["send" | "regenerate" | "continue", boolean]>([
    ["send", true], ["regenerate", true], ["continue", true], ["send", false], ["regenerate", false], ["continue", false],
  ])("a %s refused with no word is told only while the message it was about is in the story: cut away meanwhile, %s", async (mode, cutAway) => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["First."] }, { pieces: ["Second."] });
    for (const content of ["Hello.", "More."]) {
      await send(a, id, content);
      await until(() => ended(store, id));
    }
    store.model.queue("run", { pieces: ["x"], firstAfter: 10 * SECOND, fail: { code: "quota_exceeded", after: 0 } });
    await a.data.turns.start({ conversation_id: id, mode, ...(mode === "send" ? { content: "Third." } : {}) });
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    const b = await windowOn(store);
    const read = (await b.story.read(id))!.messages;
    const more = read.find((m) => m.content === "More.")!;
    // Cut back by another window, whose stop did not reach the page in time.
    if (cutAway) await b.story.cut(id, more.id, more.position);
    await until(() => ended(store, id));
    const { last } = await valueOf<{ last: Record<string, unknown> | null }>(store, `t/${id}`);
    if (cutAway) expect(last).toBeNull();
    else expect(last).toMatchObject({ kind: "model_no_credit", mode, unwritten: read.at(-1)!.id });
  });

  test("a reply stopped while a model that showed no thinking wrote it teaches nothing, and the next turn keeps its ceiling", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["She ", "sets ", "the ", "bread ", "down."], every: SECOND, model: "other-model" });
    await send(a, id, "Hello.");
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    await a.data.turns.stop(id);
    await until(() => ended(store, id));
    expect((await lastOf(a, id)).meta).toHaveProperty("interrupted");
    store.model.queue("run", { pieces: ["Warm."], model: "other-model" });
    await send(a, id, "And then?");
    await until(() => ended(store, id));
    expect(store.model.runs.map((run) => run.maxTokens)).toEqual([1024, 1024]);
  });

  test("a pen that only thinks is tried again with room for its thinking though the host serves another model than the one the story names", async () => {
    const { store, a, id } = await scene();
    const press = () => new Promise<unknown>((resolve) => {
      a.data.turns.impersonate(id).then(resolve, resolve);
      void vi.advanceTimersByTimeAsync(MINUTE);
    });
    const usage = { prompt: 500, completion: 300, reasoning: 300 };
    store.model.queue("stream", { pieces: [], stop: "maxTokens", model: "pen-model", usage }, { pieces: ["I nod."], model: "pen-model", usage });
    expect(await press()).toMatchObject({ kind: "model_only_thought" });
    expect(await press()).toEqual({ text: "I nod." });
    expect(store.model.streams.map((call) => call.request.maxTokens ?? null)).toEqual([500, ROOM_TO_THINK]);
  });

  test("a reply taken over by the next window teaches as the one that sent it would have", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["First."], usage: { prompt: 1000, completion: 2 } });
    await send(a, id, "Hello.");
    await until(() => ended(store, id));
    const row = await learned(store);
    expect(row).toMatchObject({ token_ratio_n: 1 });
    store.model.queue("run", { pieces: Array.from({ length: 40 }, (_, i) => `w${i} `), every: 500, usage: { prompt: 1100, completion: 40 } });
    await send(a, id, "Talk.");
    await until(async () => ((await valueOf<{ turn: { partial: string } | null }>(store, `t/${id}`)).turn?.partial ?? "").length > 20);
    a.host.halt();
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    const b = await windowOn(store);
    await until(async () => !(await b.data.turns.state(id)).running, 5 * MINUTE);
    expect(store.model.runs).toHaveLength(2);
    const reply = await lastOf(b, id);
    expect(reply.meta.usage).toMatchObject({ prompt: 1100, model_id: DEFAULT_MODEL });
    // Its prompt read again as the page that sent it built it.
    const context = reply.meta.context as { budget: number; reply_room: number };
    expect(context.budget).toBe(Math.max(512, Math.trunc((HOST_WINDOW - context.reply_room - Math.trunc(HOST_WINDOW * 0.03)) / row.token_ratio!)));
    expect(await learned(store)).toMatchObject({ token_ratio_n: 2 });
  });

  test("a count far under the story, just under a round size, says the story was read from its end and teaches no ratio", async () => {
    const { store, a, id } = await scene("A baker. ".repeat(5_000));
    store.model.queue("run", { pieces: ["Fresh bread."], usage: { prompt: 8_100, completion: 3 } });
    await send(a, id, "Hello.");
    await until(() => ended(store, id));
    const reply = await lastOf(a, id);
    expect((reply.meta.context as { used_tokens: number }).used_tokens).toBeGreaterThan(8_100 / 0.7);
    expect(reply.meta.truncated).toEqual({ read: 8_100, window: HOST_WINDOW, version: 0, model_id: DEFAULT_MODEL, model: DEFAULT_MODEL });
    const row = await learned(store);
    expect(row).toMatchObject({ usage_seen: 1 });
    expect(row).not.toHaveProperty("token_ratio");
  });
});
