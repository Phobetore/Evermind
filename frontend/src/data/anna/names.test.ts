import { describe, expect, test, vi } from "vitest";
import type { CharacterInput } from "../types";
import { fakePrepare } from "./fake/media";
import { FakeStore } from "./fake/store";
import { openWindow } from "./fake/window";

// A name and a title are one line of text, here as on the server (backend/tests/test_names_one_line.py):
// what would break the line is a space where it is written, and a name without it is kept as typed.

const FAMILY = "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}";
const SENT = `Ana\x00Bel\tCy\nDee\x85Eve\u2028Flo ${FAMILY}`;
const KEPT = `Ana Bel Cy Dee Eve Flo ${FAMILY}`;
const ONLY_BREAKS = "\x00\t\n\x85\u2028";
const AS_TYPED = ["Ana  María", " Zoë ", "שלום", FAMILY, "\u200fRTL", "A\u00a0B"];

async function windowOn(store = new FakeStore()) {
  vi.doMock("./media", async (real) => ({ ...(await real<object>()), prepare: fakePrepare }));
  return (await openWindow(store)).data;
}

const card = (over: Partial<CharacterInput> = {}): CharacterInput => ({ name: "Ren", ...over }) as CharacterInput;
const empty = { kind: "text_too_short", status: 422 };

describe("a name and a title are one line", () => {
  test("a character's name and nickname", async () => {
    const data = await windowOn();
    const made = await data.characters.create(card({ name: SENT, nickname: SENT }));
    expect([made.name, made.nickname]).toEqual([KEPT, KEPT]);
    const got = await data.characters.get(made.id);
    expect([got.name, got.nickname]).toEqual([KEPT, KEPT]);
    const changed = await data.characters.update(made.id, { name: `\n${SENT}`, nickname: SENT });
    expect([changed.name, changed.nickname]).toEqual([KEPT, KEPT]);
  });

  test("a character named by breaks alone has no name, and a nickname of them is none", async () => {
    const data = await windowOn();
    await expect(data.characters.create(card({ name: ONLY_BREAKS }))).rejects.toMatchObject(empty);
    const made = await data.characters.create(card());
    await expect(data.characters.update(made.id, { name: ONLY_BREAKS })).rejects.toMatchObject(empty);
    expect((await data.characters.update(made.id, { nickname: ONLY_BREAKS })).nickname).toBe("");
  });

  test("a name with no break is kept as it was typed", async () => {
    const data = await windowOn();
    for (const name of AS_TYPED) {
      const made = await data.characters.create(card({ name }));
      expect((await data.characters.get(made.id)).name).toBe(name);
      expect((await data.personas.create({ name, description: "", is_default: false })).name).toBe(name);
    }
  });

  test("a card read from a file with a break in its name is still imported", async () => {
    const data = await windowOn();
    const made = await data.characters.create(card({
      name: SENT, card: { text: '{"name": "x"}', format: "json", read: card({ name: SENT }) },
    } as Partial<CharacterInput>));
    expect(made.name).toBe(KEPT);
    expect((await data.characters.card(made.id))?.read.name).toBe(KEPT);
  });

  test("a persona's name", async () => {
    const data = await windowOn();
    const made = await data.personas.create({ name: SENT, description: "", is_default: false });
    expect(made.name).toBe(KEPT);
    expect((await data.personas.update(made.id, { name: `${SENT}\n` })).name).toBe(KEPT);
    await expect(data.personas.create({ name: ONLY_BREAKS, description: "", is_default: false })).rejects.toMatchObject(empty);
    await expect(data.personas.update(made.id, { name: ONLY_BREAKS })).rejects.toMatchObject(empty);
  });

  test("a way's name", async () => {
    const data = await windowOn();
    const way = await data.ways.copy("balanced", SENT);
    expect(way.name).toBe(KEPT);
    expect((await data.ways.update(way.id, { name: `\n${SENT}\n` })).name).toBe(KEPT);
    await expect(data.ways.update(way.id, { name: ONLY_BREAKS })).rejects.toMatchObject(empty);
    await expect(data.ways.copy("balanced", ONLY_BREAKS)).rejects.toMatchObject(empty);
  });

  test("a conversation's title, cut to the bound of a name rather than refused", async () => {
    const data = await windowOn();
    const character = await data.characters.create(card());
    const convo = await data.conversations.create({ character_id: character.id, persona_id: null, model_id: null });
    expect((await data.conversations.update(convo.id, { title: SENT })).title).toBe(KEPT);
    expect((await data.conversations.update(convo.id, { title: ONLY_BREAKS })).title).toBe("");
    expect((await data.conversations.update(convo.id, { title: "é".repeat(500) })).title).toBe("é".repeat(200));
    expect((await data.conversations.get(convo.id)).title).toBe("é".repeat(200));
  });
});
