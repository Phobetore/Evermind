import { describe, expect, test } from "vitest";
import type { CharacterInput } from "../types";
import { FakeStore } from "./fake/store";
import { openWindow } from "./fake/window";

// What the contract asks for and this edition does not keep yet: never answered with something
// made up. And the options of the contract that ask for nothing here: taken, and the call does what
// it does without them.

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
  // Provisional answers, replaced once the field is kept: the AI, which the platform's
  // models will bring.
  test("a conversation has no AI of its own", async () => {
    const { data, conversation } = await aConversation();
    const provisional = { model_id: null, model_lost: null };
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
