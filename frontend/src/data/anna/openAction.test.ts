import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { cutBeforeRepeat, cutRepeat, joinReply } from "@/engine";
import type { TurnEvent } from "@/types";
import type { Script } from "./fake/model";
import { FakeHost, FakeStore } from "./fake/store";
import { openWindow } from "./fake/window";

// A reply cut inside an action, then asked to go on: the action stays in one piece, whether the model opens
// it again, closes it where the reply stopped, or never closes it. What any window is shown while it is
// written is always the start of what is kept.

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const REPLY = "*She walks to the door and";
const WHOLE = `${REPLY} opens it slowly.* "Come in." *She smiles.*`;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 28, 10) });
});
afterEach(() => vi.useRealTimers());

async function windowOn(store: FakeStore, options: Parameters<typeof openWindow>[1] = {}) {
  const { host, data } = await openWindow(store, options);
  return { host, data, story: await import("./story"), clock: await import("./clock") };
}
type Win = Awaited<ReturnType<typeof windowOn>>;

type Root = { turn: { partial: string } | null };
const rootOf = async (store: FakeStore, id: string) => (await new FakeHost(store).storage.get({ key: `t/${id}` })).value as Root;
const ended = async (store: FakeStore, id: string) => (await rootOf(store, id)).turn === null;

async function until(done: () => boolean | Promise<boolean>, most = 10 * MINUTE): Promise<void> {
  for (let ms = 0; ms < most; ms += 100) {
    if (await done()) return;
    await vi.advanceTimersByTimeAsync(100);
  }
  throw new Error("It never came.");
}

const lastOf = async (w: Win, id: string) => (await w.story.read(id))!.messages.at(-1)!;

/** A conversation whose last reply stopped inside an action. */
async function cut() {
  const store = new FakeStore();
  const a = await windowOn(store);
  const card = await a.data.characters.create({ name: "Ana", description: "A baker.", greeting: "Welcome." } as never);
  const { id } = await a.data.conversations.create({ character_id: card.id, persona_id: null, model_id: null });
  store.model.queue("run", { pieces: [REPLY], stop: "maxTokens" });
  await a.data.turns.start({ conversation_id: id, mode: "send", content: "Hello." });
  await until(() => ended(store, id));
  expect((await lastOf(a, id)).content).toBe(REPLY);
  return { store, a, id };
}

/** A text as a model sends it, a word or a mark at a time. */
const pieces = (text: string) => text.match(/\*|[^* ]+ ?| /g)!;

async function more(store: FakeStore, w: Win, id: string, script: Script): Promise<void> {
  store.model.queue("run", script);
  await w.data.turns.start({ conversation_id: id, mode: "continue" });
}

/** Every text window `w` is shown of the turn. */
function shownTo(w: Win, id: string) {
  const seen = { texts: [] as string[], over: false };
  void w.data.turns.follow(id, (e: TurnEvent) => {
    if ("text" in e) seen.texts.push(e.text);
    else if ("delta" in e) seen.texts.push((seen.texts.at(-1) ?? "") + e.delta);
    else if ("end" in e) seen.over = true;
  });
  return seen;
}

/** Each text is the start of the one kept, and none is shorter than the one before it. */
function grows(texts: string[], kept: string): void {
  texts.forEach((text, i) => {
    expect(kept.startsWith(text), text).toBe(true);
    expect(text.length).toBeGreaterThanOrEqual(texts[Math.max(i - 1, 0)].length);
  });
}

describe("more of a reply that stopped inside an action", () => {
  test.each([
    ["opened again", '*opens it slowly.* "Come in." *She smiles.*'],
    ["closed too early", '* opens it slowly. "Come in." *She smiles.*'],
    ["never closed", 'opens it slowly. "Come in." *She smiles.*'],
    ["closed by the model", 'opens it slowly.* "Come in." *She smiles.*'],
    ["said again", '"*She walks to the door and*" opens it slowly. "Come in." *She smiles.*'],
  ])("is one action, %s, kept and shown, where it is written and in another window", async (_, said) => {
    const { store, a, id } = await cut();
    const b = await windowOn(store);
    await more(store, a, id, { pieces: pieces(said), every: 2 * SECOND });
    const [seenA, seenB] = [shownTo(a, id), shownTo(b, id)];
    await until(() => seenA.over && seenB.over);
    expect((await lastOf(a, id)).content).toBe(WHOLE);
    expect(seenA.texts.at(-1)).toBe(WHOLE);
    for (const { texts } of [seenA, seenB]) {
      expect(texts.length).toBeGreaterThan(2);
      grows(texts, WHOLE);
    }
  });

  test("holds an ellipsis before a small letter, and what is shown never goes back", async () => {
    const { store, a, id } = await cut();
    const b = await windowOn(store);
    await more(store, a, id, { pieces: pieces('*hesitates… then opens it. She waits.* "Come in."'), every: 2 * SECOND });
    const [seenA, seenB] = [shownTo(a, id), shownTo(b, id)];
    await until(() => seenA.over && seenB.over);
    const kept = `${REPLY} hesitates… then opens it. She waits.* "Come in."`;
    expect((await lastOf(a, id)).content).toBe(kept);
    for (const { texts } of [seenA, seenB]) grows(texts, kept);
  });

  test("is shown closed by the window that takes it over, as it is kept", async () => {
    const { store, a, id } = await cut();
    const b = await windowOn(store);
    await more(store, a, id, { pieces: pieces('* opens it slowly. "Come in." *She smiles.*'), every: 10 * SECOND });
    const [seenA, seenB] = [shownTo(a, id), shownTo(b, id)];
    // What follows the action is on its way, and held: it could still be in it.
    await until(async () => (await rootOf(store, id)).turn?.partial.includes("Come") === true);
    const c = await windowOn(store);
    expect(await c.data.turns.state(id)).toMatchObject({ running: true, text: `${REPLY} opens it slowly.` });
    a.host.halt();
    await b.clock.serverTime();
    await until(async () => {
      const now = await b.data.turns.state(id);
      if (now.running) grows([now.text], WHOLE);
      return !now.running;
    });
    expect((await lastOf(b, id)).content).toBe(WHOLE);
    for (const { texts } of [seenA, seenB]) grows(texts, WHOLE);
    // One run for the reply, and one for more of it: the takeover asked for none.
    expect(store.model.runs).toHaveLength(2);
  });

  test("shows the mark that closes it once nothing more comes", async () => {
    const { store, a, id } = await cut();
    await more(store, a, id, { pieces: pieces("opens it slowly."), every: SECOND });
    const seen = shownTo(a, id);
    await until(() => seen.over);
    expect((await lastOf(a, id)).content).toBe(`${REPLY} opens it slowly.*`);
    expect(seen.texts.slice(-2)).toEqual([`${REPLY} opens it slowly.`, `${REPLY} opens it slowly.*`]);
  });

  test("stays open when it is stopped before its sentence ends, and goes on as one through another", async () => {
    const { store, a, id } = await cut();
    await more(store, a, id, { pieces: ["*opens it slowly, and ", "Later."], every: 5 * MINUTE });
    const seen = shownTo(a, id);
    await until(async () => (await rootOf(store, id)).turn?.partial.includes("and") === true);
    // Held until its sentence ends, as another mark could come first; a stop shows what arrived.
    expect(seen.texts).toEqual([REPLY]);
    void a.data.turns.stop(id);
    await until(() => seen.over);
    const reply = await lastOf(a, id);
    expect(reply.content).toBe(`${REPLY} opens it slowly, and`);
    expect(reply.meta.interrupted).toEqual([0]);
    expect(seen.texts.at(-1)).toBe(reply.content);

    await more(store, a, id, { pieces: pieces("*looks out.* Nobody."), every: SECOND });
    const then = shownTo(a, id);
    await until(() => then.over);
    const kept = `${REPLY} opens it slowly, and looks out.* Nobody.`;
    expect((await lastOf(a, id)).content).toBe(kept);
    grows(then.texts, kept);
  });

  test("keeps and shows what was held after it when it is stopped", async () => {
    const { store, a, id } = await cut();
    await more(store, a, id, { pieces: ["* opens it slowly. Come in, ", "Later."], every: 5 * MINUTE });
    const seen = shownTo(a, id);
    await until(async () => (await rootOf(store, id)).turn?.partial.includes("in,") === true);
    expect(seen.texts.at(-1)).toBe(`${REPLY} opens it slowly.`);
    void a.data.turns.stop(id);
    await until(() => seen.over);
    const { content } = await lastOf(a, id);
    expect(content).toBe(`${REPLY} opens it slowly.* Come in,`);
    grows(seen.texts, content);
    expect(seen.texts.at(-1)).toBe(content);
  });

  // The person rewrites the reply in another window meanwhile: what comes was written for the words before.
  test.each([
    ["opened again", '*opens it slowly. She waits.* "Come in."', "He sits.", 'He sits. *opens it slowly. She waits.* "Come in."'],
    ["never closed", 'opens it slowly. "Come in." *She smiles.*', "He sits.", 'He sits. opens it slowly. "Come in." *She smiles.*'],
    ["still open once rewritten", '*opens it slowly.* "Come in."', "*He walks to the gate and", '*He walks to the gate and opens it slowly.* "Come in."'],
    ["said again", '*She walks to the door and opens it slowly.* "Come in."', "*He walks to the gate and", '*He walks to the gate and opens it slowly.* "Come in."'],
  ])("is joined to the reply as it was rewritten by hand meanwhile, %s", async (_, said, rewritten, kept) => {
    const { store, a, id } = await cut();
    await more(store, a, id, { pieces: pieces(said), every: 2 * SECOND });
    const b = await windowOn(store);
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    await b.data.messages.update((await lastOf(b, id)).id, { content: rewritten });
    await until(() => ended(store, id));
    expect((await lastOf(a, id)).content).toBe(kept);
  });

  test("is joined to the reply as it was rewritten meanwhile, and cut where it repeats itself", async () => {
    const { store, a, id } = await cut();
    const said = `*opens it slowly.* ${"She called us. She helped us. ".repeat(60)}`.trimEnd();
    await more(store, a, id, { pieces: said.match(/[\s\S]{1,20}/g)!, every: 50 });
    const b = await windowOn(store);
    await b.data.messages.update((await lastOf(b, id)).id, { content: "He sits." });
    await until(() => ended(store, id));
    expect((await lastOf(a, id)).content).toBe("He sits. *opens it slowly.* She called us. She helped us.");
  });

  test("stays closed when what follows it repeats itself and is stopped", async () => {
    const { store, a, id } = await cut();
    const said = `* opens it slowly. ${"She called us. She helped us. ".repeat(60)}`.trimEnd();
    await more(store, a, id, { pieces: said.match(/[\s\S]{1,20}/g)!, every: 50 });
    const seen = shownTo(a, id);
    await until(() => seen.over);
    const whole = joinReply(REPLY, said);
    const reply = await lastOf(a, id);
    expect(reply.content).toBe(cutRepeat(whole));
    expect(reply.content.startsWith(`${REPLY} opens it slowly.* She called us.`)).toBe(true);
    expect((reply.meta.repeated as Record<string, { sent: string }>)["0"].sent).toBe(cutBeforeRepeat(whole));
    expect(seen.texts.at(-1)).toBe(reply.content);
  });
});
