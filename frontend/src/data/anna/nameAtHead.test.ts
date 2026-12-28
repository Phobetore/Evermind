import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { TurnEvent } from "@/types";
import type { Script } from "./fake/model";
import { FakeHost, FakeStore } from "./fake/store";
import { openWindow } from "./fake/window";

// A prompt here is told as a script, "Name: what they say", and a model often answers in kind. The end of the
// reply takes the character's name off its head: no window is ever shown it before.

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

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

async function scene() {
  const store = new FakeStore();
  const a = await windowOn(store);
  const card = await a.data.characters.create({ name: "Juno Alcott", description: "A baker.", greeting: "Welcome." } as never);
  const { id } = await a.data.conversations.create({ character_id: card.id, persona_id: null, model_id: null });
  return { store, a, id };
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

async function asked(store: FakeStore, w: Win, id: string, script: Script, mode: "send" | "continue" = "send") {
  store.model.queue("run", script);
  await w.data.turns.start({ conversation_id: id, mode, ...(mode === "send" ? { content: "Hello." } : {}) });
}

describe("the character's name at the head of a reply being written", () => {
  test("is never shown, neither where it is written, nor in another window, nor to one that takes it over", async () => {
    const { store, a, id } = await scene();
    const b = await windowOn(store);
    await asked(store, a, id, { pieces: ["Juno Al", "cott", ":", " *She ", "glances ", "up.*", " Yes?", " She waits."], every: 10 * SECOND });
    const [seenA, seenB] = [shownTo(a, id), shownTo(b, id)];
    // Some of its name is in the root: what a window that opens then reads.
    await until(async () => (await rootOf(store, id)).turn?.partial === "Juno Alcott");
    const c = await windowOn(store);
    expect(await c.data.turns.state(id)).toMatchObject({ running: true, text: "" });
    await until(() => seenA.texts.includes("*She "));
    a.host.halt();
    await b.clock.serverTime();
    await until(async () => {
      const now = await b.data.turns.state(id);
      if (now.running) expect("*She glances up.* Yes? She waits.".startsWith(now.text), now.text).toBe(true);
      return !now.running;
    });
    expect((await lastOf(b, id)).content).toBe("*She glances up.* Yes? She waits.");
    for (const { texts } of [seenA, seenB]) for (const text of texts) expect("*She glances up.* Yes? She waits.".startsWith(text), text).toBe(true);
  });

  test("a word that only begins like it is shown as soon as it differs, and another's name stays", async () => {
    const { store, a, id } = await scene();
    for (const [pieces, first] of [[["Juno", "n", ": hers.", " No."], "Junon"], [["Warden", ": halt."], "Warden"], [["Juno Alcott", " smiles."], "Juno Alcott smiles."]] as const) {
      await asked(store, a, id, { pieces: [...pieces], every: 2 * SECOND });
      const seen = shownTo(a, id);
      await until(() => ended(store, id));
      expect(seen.texts.find(Boolean)).toBe(first);
      expect(seen.texts.at(-1)).toBe(pieces.join(""));
      expect((await lastOf(a, id)).content).toBe(pieces.join(""));
    }
  });

  test("words held when the reply ends, or is stopped, are shown and kept", async () => {
    const { store, a, id } = await scene();
    await asked(store, a, id, { pieces: ["Juno ", "Alcott"], every: SECOND });
    const whole = shownTo(a, id);
    await until(() => ended(store, id));
    expect(whole.texts.at(-1)).toBe("Juno Alcott");
    expect((await lastOf(a, id)).content).toBe("Juno Alcott");

    await asked(store, a, id, { pieces: ["Juno ", "Al", "cott: yes"], every: 20 * SECOND });
    const cut = shownTo(a, id);
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(cut.texts.filter(Boolean)).toEqual([]);
    void a.data.turns.stop(id);
    await until(() => ended(store, id));
    expect(cut.texts.at(-1)?.trim()).toBe("Juno");
    expect((await lastOf(a, id)).content).toBe("Juno");
  });

  test("nor is it at the head of more of a reply, whose end it says again behind it", async () => {
    const { store, a, id } = await scene();
    await asked(store, a, id, { pieces: ["She counts her coins, one by one, and says nothing"] });
    await until(() => ended(store, id));
    const b = await windowOn(store);
    await asked(store, a, id, { pieces: ["Juno Alcott", ": one by one, and ", "says nothing", " more. ", "Then she leaves."], every: 8 * SECOND }, "continue");
    const [seenA, seenB] = [shownTo(a, id), shownTo(b, id)];
    await until(() => ended(store, id));
    const kept = (await lastOf(a, id)).content;
    expect(kept).toBe("She counts her coins, one by one, and says nothing more. Then she leaves.");
    expect(seenA.texts.at(-1)).toBe(kept);
    for (const { texts } of [seenA, seenB]) for (const text of texts) expect(kept.startsWith(text), text).toBe(true);
  });
});
