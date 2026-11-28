import { describe, expect, test } from "vitest";
import type { CharacterInput, PortraitSizes } from "../types";
import { FakeStore } from "./fake/store";
import { openWindow } from "./fake/window";

// What the contract asks for and this edition does not keep yet: each refused with the kind that
// says so, never answered with something made up. And the options of the contract that ask for
// nothing here: taken, and the call does what it does without them.

const unavailable = { name: "DataError", kind: "unavailable" };

function card(over: Partial<CharacterInput> = {}): CharacterInput {
  return {
    kind: "character", name: "Vane", tagline: "", description: "", personality: "", scenario: "",
    greeting: "", alternate_greetings: [], example_dialogues: "", system_prompt: "",
    post_history_instructions: "", creator_notes: "", tags: [], creator: "", character_version: "",
    nickname: "", character_note: "", character_note_depth: 4, character_note_role: "system",
    creator_notes_multilingual: {}, card_rules: 2, ...over,
  };
}

async function aConversation() {
  const store = new FakeStore();
  const { data } = await openWindow(store);
  const made = await data.characters.create(card());
  const conversation = await data.conversations.create({ character_id: made.id, persona_id: null, model_id: null });
  return { store, data, characterId: made.id, conversation };
}

describe("what this edition does not keep yet", () => {
  test("the home page's cards, their search and the portrait's copies are refused as not there yet", async () => {
    const { data, characterId } = await aConversation();
    await expect(data.characters.tiles()).rejects.toMatchObject(unavailable);
    await expect(data.characters.search("Vane")).rejects.toMatchObject(unavailable);
    const sizes: PortraitSizes = { from: "x", grid: new Blob(["g"]), backdrop: new Blob(["b"]) };
    await expect(data.characters.saveSizes(characterId, sizes)).rejects.toMatchObject(unavailable);
  });

  test("a conversation's outlook is refused as not there yet", async () => {
    const { data, conversation } = await aConversation();
    await expect(data.conversations.outlook(conversation.id)).rejects.toMatchObject(unavailable);
    await expect(data.conversations.outlook(conversation.id, { only: "current" })).rejects.toMatchObject(unavailable);
  });

  test("the ways of playing are refused as not there yet", async () => {
    const { data } = await openWindow(new FakeStore());
    await expect(data.ways.list()).rejects.toMatchObject(unavailable);
    await expect(data.ways.update("balanced", { history_limit: 10 })).rejects.toMatchObject(unavailable);
    await expect(data.ways.copy("balanced", "Mine")).rejects.toMatchObject(unavailable);
    await expect(data.ways.remove("mine")).rejects.toMatchObject(unavailable);
    await expect(data.ways.reset("balanced")).rejects.toMatchObject(unavailable);
    await expect(data.ways.setDefault("light")).rejects.toMatchObject(unavailable);
  });

  test("a card says it has no copy of its portrait, rather than one that is not there", async () => {
    const { data, characterId, conversation } = await aConversation();
    const shown = await data.characters.get(characterId);
    expect(shown).toMatchObject({ avatar_thumb_url: null, avatar_backdrop_url: null });
    expect((await data.conversations.get(conversation.id)).character).toMatchObject({
      avatar_thumb_url: null, avatar_backdrop_url: null,
    });
  });

  // Provisional answers, each replaced by the task that keeps the field: the backdrop and its
  // strength (task 2), the way and its adjustments (task 4), the AI (the platform's models, 3e).
  test("a conversation has no AI of its own, plays balanced, the only way offered, and no backdrop of its own", async () => {
    const { data, conversation } = await aConversation();
    const provisional = {
      model_id: null, model_lost: null,
      backdrop: "auto", backdrop_strength: null, play_style: "balanced", play_overrides: null,
    };
    expect(conversation).toMatchObject(provisional);
    const [listed] = await data.conversations.list();
    expect(listed).toMatchObject(provisional);
  });

  test("the edition says what it is, and that it shows no image of another site", async () => {
    const { data } = await openWindow(new FakeStore());
    expect(data.edition).toBe("anna");
    expect(data.remoteImages).toBe(false);
    expect(data.connections).toBeUndefined();
    expect(data.spending).toBeUndefined();
    expect(data.access).toBeUndefined();
    expect(data.updates).toBeUndefined();
  });
});

describe("the options that ask for nothing here", () => {
  test("a card made with the assistant's jobs is the card made without them", async () => {
    const store = new FakeStore();
    const { data } = await openWindow(store);
    const made = await data.characters.create({ ...card(), assist_jobs: ["a".repeat(32)] });
    expect(made).not.toHaveProperty("assist_jobs");
    expect(await data.characters.get(made.id)).toMatchObject({ id: made.id, name: "Vane" });
  });

  test("a change sent to outlive the page is the change", async () => {
    const { data, conversation } = await aConversation();
    const changed = await data.conversations.update(conversation.id, { title: "Night" }, { outlivePage: true });
    expect(changed.title).toBe("Night");
    expect((await data.conversations.get(conversation.id)).title).toBe("Night");
  });

  test("a deletion that forgets the name is the deletion", async () => {
    const { data, characterId, conversation } = await aConversation();
    await data.conversations.remove(conversation.id, { forgetName: true });
    await expect(data.conversations.get(conversation.id)).rejects.toMatchObject({ kind: "not_found" });
    await data.characters.remove(characterId, { forgetName: true });
    await expect(data.characters.get(characterId)).rejects.toMatchObject({ kind: "not_found" });
  });
});
