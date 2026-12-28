import { readFileSync } from "node:fs";
import { describe, expect, test, vi } from "vitest";
import type { CharacterInput, ConversationPatch } from "../types";
import { buildChatPayload } from "@/engine";
import type { Outlook } from "@/types";
import { fakePrepare } from "./fake/media";
import { HOST_WINDOW, hostReply } from "./model";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import { openWindow } from "./fake/window";
import type { StoredMessage } from "./story";

// The names and the values of backend/tests/test_ways_api.py, on the fake host: the ways of
// playing kept in the host's settings, the way of each conversation, and what a conversation
// reads under each way, worked out in the page.

async function windowOn(store: FakeStore) {
  vi.doMock("./media", async (real) => ({ ...(await real<object>()), prepare: fakePrepare }));
  const { data, host } = await openWindow(store);
  const kv = await import("./kv");
  const story = await import("./story");
  const calls: { call: Call; key: string }[] = [];
  host.beforeCall = (call, key) => void calls.push({ call, key });
  return { data, kv, story, calls, host };
}

type Win = Awaited<ReturnType<typeof windowOn>>;

/** What a model that reads more than we count may be sent. */
const WIDE = { window: HOST_WINDOW, output: 131_072 };

const writes = (w: Win) => w.calls.filter((c) => c.call === "set" || c.call === "delete").map((c) => c.key);

function server(store: FakeStore) {
  const { storage } = new FakeHost(store);
  return {
    value: async <T = Record<string, unknown>>(key: string) => {
      const got = await storage.get({ key });
      return got.exists ? (got.value as T) : null;
    },
    put: (key: string, value: unknown) => storage.set({ key, value }),
    drop: (key: string) => storage.delete({ key }),
  };
}

type App = { values: Record<string, unknown>; default_persona: string | null };

/** The settings as the host keeps them, changed by hand. */
async function handWritten(store: FakeStore, change: (values: Record<string, unknown>) => void) {
  const app = (await server(store).value<App>("set/app"))!;
  change(app.values);
  await server(store).put("set/app", app);
}

function card(over: Partial<CharacterInput> = {}): CharacterInput {
  return {
    kind: "character", name: "Vane", tagline: "", description: "", personality: "", scenario: "",
    greeting: "", alternate_greetings: [], example_dialogues: "", system_prompt: "",
    post_history_instructions: "", creator_notes: "", tags: [], creator: "", character_version: "",
    nickname: "", character_note: "", character_note_depth: 4, character_note_role: "system",
    creator_notes_multilingual: {}, card_rules: 2, ...over,
  };
}

async function aCard(over: Partial<CharacterInput> = {}) {
  const store = new FakeStore();
  const w = await windowOn(store);
  const made = await w.data.characters.create(card(over));
  return { store, w, id: made.id };
}

const start = (w: Win, characterId: string, over: { play_style?: string; persona_id?: string | null } = {}) =>
  w.data.conversations.create({ character_id: characterId, persona_id: null, model_id: null, ...over });

const patch = (w: Win, id: string, changes: ConversationPatch) => w.data.conversations.update(id, changes);

const listedWay = async (w: Win, id: string) => (await w.data.ways.list()).ways.find((way) => way.id === id);

const missing = { name: "DataError", kind: "not_found", resource: "way" };
const builtIn = { name: "DataError", kind: "way_built_in", status: 409 };
const refused = { name: "DataError", status: 422 };

describe("the ways of playing, kept by the host", () => {
  test("ways from anna are stored in the host's settings and survive a reload", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    await w.data.ways.update("balanced", { history_limit: 30 });
    const mine = await w.data.ways.copy("light", "Short nights");
    await w.data.ways.setDefault(mine.id);

    const app = (await server(store).value<App>("set/app"))!;
    // The server's own shape: its settings `play_styles` and `default_play_style`.
    expect(app.values.play_styles).toEqual({
      overrides: { balanced: { history_limit: 30 } },
      custom: [{
        id: mine.id, name: "Short nights", history_limit: 16, reply_length: "short", reply_room: 512,
        facts_cap: 700, max_facts: 60, lore_cap: 400, lore_share: 0.06, passage_cap: 0, passage_share: null,
      }],
    });
    expect(app.values.default_play_style).toBe(mine.id);

    const again = await windowOn(store);
    const listed = await again.data.ways.list();
    expect(listed.default).toBe(mine.id);
    expect(listed.ways.map((way) => way.id)).toEqual(["light", "balanced", "immersive", "maximum", mine.id]);
    expect(listed.ways[1]).toMatchObject({ history_limit: 30, overridden: true });
    expect(listed.ways[4]).toMatchObject({ name: "Short nights", built_in: false, history_limit: 16 });
    // Kept apart from the settings the interface reads and writes.
    expect(await again.data.settings.get()).toEqual({ global_instructions: "", auto_memory: true, update_check: true });
  });

  test("the four ways are listed with their conversations, and no past passage is ever found here", async () => {
    const { w, id } = await aCard();
    const made = [await start(w, id), await start(w, id), await start(w, id), await start(w, id)];
    await patch(w, made[3].id, { play_style: "light" });

    const listed = await w.data.ways.list();

    expect(listed.ways.map((way) => way.id)).toEqual(["light", "balanced", "immersive", "maximum"]);
    expect(listed.ways.find((way) => way.id === "balanced")!.conversations).toBe(3);
    expect(listed.ways.find((way) => way.id === "light")!.conversations).toBe(1);
    expect(listed.default).toBe("balanced");
    expect(listed.passages_available).toBe(false);
    expect(listed.ways[0]).toMatchObject({ history_limit: 16, built_in: true, overridden: false });
  });

  test("two windows changing two ways keep both", async () => {
    const store = new FakeStore();
    const one = await windowOn(store);
    const other = await windowOn(store);
    await Promise.all([
      one.data.ways.update("light", { history_limit: 10 }),
      other.data.ways.update("immersive", { history_limit: 80 }),
    ]);
    expect((await listedWay(one, "light"))!.history_limit).toBe(10);
    expect((await listedWay(one, "immersive"))!.history_limit).toBe(80);
  });

  test("a way removed in another window just after it is copied or changed is not found, never nothing", async () => {
    const store = new FakeStore();
    const one = await windowOn(store);
    const kept = await one.data.ways.copy("light", "Kept");
    // Right after this window writes the settings, another takes the way out of them.
    const removedAfterWrite = (name: string) => {
      one.host.afterCall = async (call, key) => {
        if (call !== "set" || key !== "set/app") return;
        one.host.afterCall = null;
        await handWritten(store, (values) => {
          const styles = values.play_styles as { custom: { name: string }[] };
          styles.custom = styles.custom.filter((way) => way.name !== name);
        });
      };
    };
    removedAfterWrite("Made");
    await expect(one.data.ways.copy("light", "Made")).rejects.toMatchObject(missing);
    removedAfterWrite("Kept");
    await expect(one.data.ways.update(kept.id, { history_limit: 12 })).rejects.toMatchObject(missing);
  });

  test("reset brings back the original values, and a change back to one is not kept", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const changed = await w.data.ways.update("balanced", { history_limit: 30 });
    expect(changed).toMatchObject({ overridden: true, history_limit: 30, conversations: 0 });
    const reset = await w.data.ways.reset("balanced");
    expect(reset).toMatchObject({ overridden: false, history_limit: 24 });
    expect((await server(store).value<App>("set/app"))!.values.play_styles).toEqual({ overrides: {}, custom: [] });

    await w.data.ways.update("light", { history_limit: 30, reply_length: "long" });
    expect(await w.data.ways.update("light", { history_limit: 16 })).toMatchObject({ overridden: true });
    expect(((await server(store).value<App>("set/app"))!.values.play_styles as { overrides: object }).overrides)
      .toEqual({ light: { reply_length: "long" } });
    await expect(w.data.ways.update("light", { name: "Mine" })).rejects.toMatchObject(builtIn);
  });

  test("a custom way is renamed and changed; a way not there is not found", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const mine = await w.data.ways.copy("immersive", "  Long nights  ");
    expect(mine).toMatchObject({ name: "Long nights", built_in: false, history_limit: 60, conversations: 0 });

    const renamed = await w.data.ways.update(mine.id, { name: "Nights", reply_room: null });
    expect(renamed).toMatchObject({ name: "Nights", reply_room: null });
    await expect(w.data.ways.update(mine.id, { name: null } as never)).rejects.toMatchObject(refused);
    expect((await listedWay(w, mine.id))!.name).toBe("Nights");

    await expect(w.data.ways.update("gone", { history_limit: 3 })).rejects.toMatchObject(missing);
    await expect(w.data.ways.copy("gone", "X")).rejects.toMatchObject(missing);
    await expect(w.data.ways.copy("light", "  ")).rejects.toMatchObject(refused);
    await expect(w.data.ways.copy("light", "x".repeat(61))).rejects.toMatchObject(refused);
    await expect(w.data.ways.reset("gone")).rejects.toMatchObject(missing);
    await expect(w.data.ways.setDefault("gone")).rejects.toMatchObject(missing);
    // An id of a key every object has is no way.
    await expect(w.data.ways.setDefault("constructor")).rejects.toMatchObject(missing);
  });

  test("no upper bound, only floors; what is refused writes nothing", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    expect(await w.data.ways.update("balanced", { history_limit: 5000 })).toMatchObject({ history_limit: 5000 });
    w.calls.length = 0;
    for (const wrong of [
      { history_limit: -1 }, { reply_room: 0 }, { lore_share: 1.5 }, { max_facts: 0 }, { facts_cap: -1 },
      { passage_share: -0.1 }, { reply_length: "endless" }, { history_limit: 2 ** 53 }, { history_limit: 2.5 },
      { lore_share: Number.NaN }, { lore_cap: "3" },
      // A null here would be kept and handed to the next turn as its value.
      { history_limit: null }, { reply_length: null },
    ]) {
      await expect(w.data.ways.update("balanced", wrong as never), JSON.stringify(wrong)).rejects.toMatchObject(refused);
    }
    expect(writes(w)).toEqual([]);
    expect(await listedWay(w, "balanced")).toMatchObject({ history_limit: 5000, reply_length: "medium" });
  });

  test("a built-in way cannot be removed", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    await expect(w.data.ways.remove("light")).rejects.toMatchObject(builtIn);
    expect((await w.data.ways.list()).ways.map((way) => way.id)).toContain("light");
    await expect(w.data.ways.remove("gone")).rejects.toMatchObject(missing);
  });

  test("removing a way moves its conversations to the default, which they play whole", async () => {
    const { w, id } = await aCard();
    const mine = await w.data.ways.copy("balanced", "Mine");
    const made = [await start(w, id), await start(w, id), await start(w, id)];
    for (const convo of made) await patch(w, convo.id, { play_style: mine.id });
    await patch(w, made[0].id, { play_overrides: { reply_length: "short", history_limit: 10 } });
    const other = await start(w, id, { play_style: "light" });

    expect(await w.data.ways.remove(mine.id)).toEqual({ moved: 3, to: "balanced" });

    const listed = await w.data.ways.list();
    expect(listed.ways.map((way) => way.id)).not.toContain(mine.id);
    expect(listed.ways.find((way) => way.id === "balanced")!.conversations).toBe(3);
    const played = await Promise.all(made.map((c) => w.data.conversations.get(c.id)));
    expect(played.map((p) => [p.play_style, p.play_overrides])).toEqual([["balanced", null], ["balanced", null], ["balanced", null]]);
    expect((await w.data.conversations.get(other.id)).play_style).toBe("light");
  });

  test("removing the default way offers balanced, and says so in what is kept", async () => {
    const { store, w, id } = await aCard();
    const mine = await w.data.ways.copy("light", "Mine");
    await w.data.ways.setDefault(mine.id);
    expect((await start(w, id)).play_style).toBe(mine.id);

    expect(await w.data.ways.remove(mine.id)).toEqual({ moved: 1, to: "balanced" });
    expect((await w.data.ways.list()).default).toBe("balanced");
    expect((await server(store).value<App>("set/app"))!.values.default_play_style).toBe("balanced");
  });

  test("an unknown way plays the default then balanced", async () => {
    const { store, w, id } = await aCard();
    await w.data.ways.setDefault("light");
    const convo = await start(w, id);
    const root = (await server(store).value<Record<string, unknown>>(`c/${convo.id}`))!;
    await server(store).put(`c/${convo.id}`, { ...root, play_style: "gone" });

    const again = await windowOn(store);
    expect((await again.data.ways.list()).ways.find((way) => way.id === "light")!.conversations).toBe(1);
    expect((await again.data.conversations.outlook(convo.id, { only: "current" })).current)
      .toMatchObject({ play_style: "light", history_limit: 16 });

    await handWritten(store, (values) => void (values.default_play_style = "gone-too"));
    const third = await windowOn(store);
    expect((await third.data.conversations.outlook(convo.id, { only: "current" })).current)
      .toMatchObject({ play_style: "balanced", history_limit: 24 });
    expect((await third.data.ways.list()).default).toBe("balanced");
    expect((await start(third, id)).play_style).toBe("balanced");
  });
});

describe("the rules of the ways the server keeps", () => {
  test("a built-in way changed back to every value of its own keeps no edit", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    await w.data.ways.update("light", { history_limit: 30, reply_length: "long" });
    expect(await w.data.ways.update("light", { history_limit: 16, reply_length: "short" })).toMatchObject({ overridden: false });
    expect((await server(store).value<App>("set/app"))!.values.play_styles).toEqual({ overrides: {}, custom: [] });
  });

  test("removing a way moves its conversations to the way offered, whichever it is", async () => {
    const { w, id } = await aCard();
    const mine = await w.data.ways.copy("balanced", "Mine");
    const convo = await start(w, id, { play_style: mine.id });
    await w.data.ways.setDefault("light");
    expect(await w.data.ways.remove(mine.id)).toEqual({ moved: 1, to: "light" });
    expect((await w.data.conversations.get(convo.id)).play_style).toBe("light");
  });

  test("during a remove, a conversation another window deletes or moves is left as it is, and not counted", async () => {
    const { store, w, id } = await aCard();
    const mine = await w.data.ways.copy("balanced", "Mine");
    const [kept, gone, moved] = [
      await start(w, id, { play_style: mine.id }), await start(w, id, { play_style: mine.id }), await start(w, id, { play_style: mine.id }),
    ];
    const other = await windowOn(store);
    // Once the conversations to move are listed, and before any is moved.
    let armed = true;
    w.host.afterCall = async (call, key) => {
      if (!armed || call !== "list" || key !== "c/") return;
      armed = false;
      await other.data.conversations.remove(gone.id);
      await patch(other, moved.id, { play_style: "immersive" });
    };

    expect(await w.data.ways.remove(mine.id)).toEqual({ moved: 1, to: "balanced" });
    expect(armed).toBe(false);
    expect((await w.data.conversations.get(kept.id)).play_style).toBe("balanced");
    expect((await w.data.conversations.get(moved.id)).play_style).toBe("immersive");
    await expect(w.data.conversations.get(gone.id)).rejects.toMatchObject({ kind: "not_found" });
  });

  test("a conversation kept from before ways plays balanced, whatever way is offered", async () => {
    const { store, w, id } = await aCard();
    await w.data.ways.setDefault("light");
    const convo = await start(w, id);
    const root = (await server(store).value<Record<string, unknown>>(`c/${convo.id}`))!;
    delete root.play_style;
    delete root.play_overrides;
    await server(store).put(`c/${convo.id}`, root);

    const again = await windowOn(store);
    expect((await again.data.conversations.get(convo.id)).play_style).toBe("balanced");
    expect((await again.data.conversations.list()).find((c) => c.id === convo.id)!.play_style).toBe("balanced");
    expect((await listedWay(again, "balanced"))!.conversations).toBe(1);
  });

  test("what is written by hand among the ways and is no way is left out", async () => {
    const store = new FakeStore();
    // Opened, so that the settings are there to be written over.
    await (await windowOn(store)).data.ways.list();
    await handWritten(store, (values) => void (values.play_styles = {
      overrides: {},
      custom: ["x", null, 3, { id: "", name: "Blank", history_limit: 5, reply_length: "short" },
        { id: "own", name: "Own", history_limit: 5, reply_length: "short" }],
    }));

    const again = await windowOn(store);
    expect((await again.data.ways.list()).ways.map((way) => way.id)).toEqual(["light", "balanced", "immersive", "maximum", "own"]);
  });

  test("a change of the ways that would make the settings too large is refused, and writes nothing", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    await w.data.ways.list();
    // Thirty bytes under the settings' bound, and far under what the host takes.
    await handWritten(store, (values) => void (values.global_instructions = ""));
    const room = 249_970 - w.kv.sizeOf((await server(store).value<App>("set/app"))!);
    await handWritten(store, (values) => void (values.global_instructions = "x".repeat(room)));
    expect(w.kv.sizeOf((await server(store).value<App>("set/app"))!)).toBe(249_970);

    const again = await windowOn(store);
    again.calls.length = 0;
    await expect(again.data.ways.copy("light", "One more")).rejects.toMatchObject({ kind: "value_too_large", resource: "settings" });
    await expect(again.data.ways.update("balanced", { history_limit: 3 })).rejects.toMatchObject({ kind: "value_too_large" });
    expect(writes(again)).toEqual([]);
  });

  test("a summary not saved does not keep the way sent with it from being written", async () => {
    const { store, w, id } = await aCard();
    const made = await start(w, id);
    // A memory taken away by hand, which nothing of this edition does: the summary cannot be saved.
    await w.kv.idle();
    await server(store).drop(`f/${made.id}`);
    await expect(patch(w, made.id, { summary: "Other.", play_style: "light" }))
      .rejects.toMatchObject({ kind: "not_found", resource: "conversation" });
    expect((await server(store).value<Record<string, unknown>>(`c/${made.id}`))!.play_style).toBe("light");
  });
});

describe("the way of a conversation", () => {
  test("a conversation keeps the way it was made with, and one made with a way gone plays the way offered", async () => {
    const { w, id } = await aCard();
    const before = await start(w, id);
    await w.data.ways.setDefault("immersive");
    const after = await start(w, id);
    expect([before.play_style, before.play_overrides]).toEqual(["balanced", null]);
    expect(after.play_style).toBe("immersive");

    const mine = await w.data.ways.copy("light", "Mine");
    await w.data.ways.remove(mine.id);
    const late = await start(w, id, { play_style: mine.id });
    expect([late.play_style, late.play_overrides]).toEqual(["immersive", null]);
    expect((await w.data.conversations.list()).find((c) => c.id === late.id)).toMatchObject({ play_style: "immersive" });
  });

  test("picking another way clears the overrides; a way not there is not found and writes nothing", async () => {
    const { w, id } = await aCard();
    const convo = await start(w, id);
    expect((await patch(w, convo.id, { play_overrides: { reply_length: "long" } })).play_overrides).toEqual({ reply_length: "long" });

    const picked = await patch(w, convo.id, { play_style: "light" });
    expect([picked.play_style, picked.play_overrides]).toEqual(["light", null]);
    const listed = (await w.data.conversations.list()).find((c) => c.id === convo.id)!;
    expect([listed.play_style, listed.play_overrides]).toEqual(["light", null]);
    const before = await w.data.conversations.get(convo.id);
    await expect(patch(w, convo.id, { title: "x", play_style: "gone" })).rejects.toMatchObject(missing);
    expect(await w.data.conversations.get(convo.id)).toEqual(before);
  });

  test("an override equal to the way is not kept", async () => {
    const { w, id } = await aCard();
    const convo = (await start(w, id)).id;
    expect((await patch(w, convo, { play_overrides: { history_limit: 24, reply_length: "long" } })).play_overrides)
      .toEqual({ reply_length: "long" });
    expect((await patch(w, convo, { play_overrides: { history_limit: 24 } })).play_overrides).toBeNull();
    expect((await patch(w, convo, { play_overrides: { reminders: "rich" } })).play_overrides).toEqual({ reminders: "rich" });
    expect((await patch(w, convo, { play_overrides: { reminders: "normal" } })).play_overrides).toBeNull();
    expect((await patch(w, convo, { play_overrides: { history_limit: 3 } })).play_overrides).toEqual({ history_limit: 3 });
    expect((await patch(w, convo, { play_overrides: null })).play_overrides).toBeNull();
    for (const wrong of [{ history_limit: -1 }, { reply_length: "endless" }, { reminders: "some" }, "long"]) {
      await expect(patch(w, convo, { play_overrides: wrong as never }), JSON.stringify(wrong)).rejects.toMatchObject(refused);
    }
    // A change of the AI stays the host's.
    await expect(patch(w, convo, { model_id: "e".repeat(32) })).rejects.toMatchObject({ kind: "unavailable" });
  });

  test("a branch keeps its way and its overrides", async () => {
    const { w, id } = await aCard({ greeting: "Hello." });
    const convo = await start(w, id, { play_style: "immersive" });
    await patch(w, convo.id, { play_overrides: { history_limit: 12 } });
    const opened = await w.data.conversations.get(convo.id);
    const branch = await w.data.messages.branch(opened.messages![0].id);
    expect([branch.play_style, branch.play_overrides]).toEqual(["immersive", { history_limit: 12 }]);
  });
});

// Two cases recorded from the server (backend/tests/cases/outlook.json), kept here as they were
// recorded: the same story told to the host, then read back in the page.
type Case = { name: string; input: { story: Record<string, any>; conversation: Record<string, any>; only_current: boolean; passages: boolean; window: number }; expected: unknown }; // eslint-disable-line @typescript-eslint/no-explicit-any
const recorded = (JSON.parse(readFileSync(new URL("../../../../backend/tests/cases/outlook.json", import.meta.url), "utf8")) as { cases: Case[] })
  .cases;

/** An outlook without what the server never says: the Energy each action takes, which is this edition's own. */
function asTheServers({ current: { energy, ...current }, ...rest }: Outlook) {
  expect(energy).toBeDefined();
  return { current, ...rest };
}

describe("what a conversation reads, worked out in the page", () => {
  for (const name of ["a short story, its own way alone", "a short story, every way"]) {
    test(`the outlook computed in the page equals the server's on the same story: ${name}`, async () => {
      const c = recorded.find((r) => r.name === name)!;
      const { story: told, conversation } = c.input;
      const { w, id } = await aCard({
        name: told.character.name, description: told.character.description, personality: told.character.personality,
        scenario: told.character.scenario, example_dialogues: told.character.example_dialogues,
        card_rules: told.character.card_rules, greeting: told.messages[0].variants[0],
      });
      const persona = await w.data.personas.create({ ...told.persona, is_default: false });
      const convo = await start(w, id, { persona_id: persona.id });
      await patch(w, convo.id, { summary: conversation.summary });
      for (const message of told.messages.slice(1) as StoredMessage[]) {
        const messageId = w.kv.id32();
        await w.story.append(convo.id, { ...message, id: messageId, created_at: "2026-11-28T10:00:00+00:00" }, messageId);
      }

      expect(asTheServers(await w.data.conversations.outlook(convo.id, c.input.only_current ? { only: "current" } : undefined)))
        .toStrictEqual(c.expected);
    });
  }

  // The page builds the story it hands to the engine: facts, lorebook, the persona marked when the
  // conversation has none, the instructions for every conversation, and ways written by hand.
  for (const name of ["a short story under ways changed and made, every way", "a full story, its way adjusted, every way, no passages"]) {
    test(`the outlook computed in the page reads what the server reads: ${name}`, async () => {
      const c = recorded.find((r) => r.name === name)!;
      const { story: told, conversation } = c.input;
      expect([c.input.passages, c.input.window]).toEqual([false, 16_384]);
      const { store, w, id } = await aCard({
        name: told.character.name, description: told.character.description, personality: told.character.personality,
        scenario: told.character.scenario, example_dialogues: told.character.example_dialogues,
        card_rules: told.character.card_rules, greeting: told.messages[0].variants[0], lore_entries: told.lore_entries,
      } as Partial<CharacterInput>);
      // Made before any persona: its own is none, and the one marked later is read in its place.
      const convo = await start(w, id);
      expect(convo.persona_id).toBeNull();
      await w.data.personas.create({ ...told.persona, is_default: true });
      await w.data.settings.update({ global_instructions: told.settings.global_instructions });
      await handWritten(store, (values) => {
        values.play_styles = told.settings.play_styles;
        values.default_play_style = told.settings.default_play_style;
      });
      for (const message of told.messages.slice(1) as StoredMessage[]) {
        const messageId = w.kv.id32();
        await w.story.append(convo.id, { ...message, id: messageId, created_at: "2026-11-28T10:00:00+00:00" }, messageId);
      }
      const memory = (await server(store).value<{ facts: unknown[] }>(`f/${convo.id}`))!;
      memory.facts = (told.memories as { id: string; content: string; is_pinned: boolean; source: string; source_position: number }[])
        .map((fact, at) => ({
          ...fact, id: w.kv.id32(), created_at: `2026-11-28T10:${String(at).padStart(2, "0")}:00+00:00`,
          previous_content: null, corrected_at: null,
        }));
      await server(store).put(`f/${convo.id}`, memory);

      const again = await windowOn(store);
      await patch(again, convo.id, {
        summary: conversation.summary, play_style: conversation.play_style, play_overrides: conversation.play_overrides,
      });
      expect(asTheServers(await again.data.conversations.outlook(convo.id, c.input.only_current ? { only: "current" } : undefined)))
        .toStrictEqual(c.expected);
    });
  }

  test("a conversation not there, or whose card is gone, has no outlook", async () => {
    const { w, id } = await aCard();
    const convo = await start(w, id);
    await expect(w.data.conversations.outlook("f".repeat(32))).rejects.toMatchObject({ kind: "not_found", resource: "conversation" });
    await w.data.characters.remove(id);
    await expect(w.data.conversations.outlook(convo.id)).rejects.toMatchObject({ kind: "not_found", resource: "conversation" });
  });

  test("a conversation's adjustments and the window the host is counted at are what the outlook reads", async () => {
    const { w, id } = await aCard({ description: "A keeper." });
    const convo = await start(w, id);
    await patch(w, convo.id, { play_overrides: { history_limit: 3 } });
    const read = await w.data.conversations.outlook(convo.id);
    expect(read.current).toMatchObject({ model_id: null, play_style: "balanced", history_limit: 3, context_size: 16_384 });
    expect(read.current.way).toMatchObject({ id: "balanced", adjusted: true, history_limit: 3 });
    expect(read.models).toEqual([]);
    expect(read.ways.map((entry) => entry.play_style)).toEqual(["light", "balanced", "immersive", "maximum"]);
    // Every way as it is, without the adjustments of this conversation.
    expect(read.ways[1]).toMatchObject({ history_limit: 24 });
  });

  test("what a conversation is said to read under each way is what its turn's prompt keeps and sends", async () => {
    const { w, id } = await aCard({ description: "A keeper." });
    const convo = await start(w, id);
    const read = await w.data.conversations.outlook(convo.id);
    for (const entry of [read.current, ...read.ways]) {
      // The prompt a turn builds, on the connection the turn is given under that way.
      const given = hostReply(entry.way.reply_room, null, WIDE);
      const prompt = buildChatPayload({
        character: { name: "Vane" }, persona: null, conversation: null, messages: [], connection: given.connection,
      });
      expect(prompt.stats.budget).toBe(entry.budget);
      expect(given.connection.max_tokens).toBe(entry.reply_kept);
    }
  });

  test("the turn sends the way's room as its ceiling, at most half the window, and what its prompt keeps for a way that leaves it", () => {
    expect(hostReply(1024, null, WIDE).sent).toBe(1024);
    expect(hostReply(12_000, null, WIDE).sent).toBe(8192);
    expect(hostReply(null, null, WIDE)).toMatchObject({ sent: 4096, connection: { max_tokens: 4096, context_size: 16_384 } });
  });
});
