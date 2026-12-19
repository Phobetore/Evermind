import { afterEach, expect, test, vi } from "vitest";
import { FakeStore } from "@/data/anna/fake/store";
import { openWindow } from "@/data/anna/fake/window";

afterEach(() => vi.restoreAllMocks());

test("the sizes fabricated are those the timings are read on", async () => {
  const { FABRIC } = await import("./store");
  expect(FABRIC).toEqual({
    first: 20, cards: 150, conversations: 200, onOneCard: 30, messages: 2_000, bigCardBytes: 7 * 1024 * 1024,
  });
});

test("Fabricate makes cards, conversations, a long story and a large card through the edition, with no model", async () => {
  const store = new FakeStore();
  const { data } = await openWindow(store);
  const { fabricate } = await import("./store");
  const sizes = { first: 3, cards: 5, conversations: 6, onOneCard: 3, messages: 12, bigCardBytes: 300_000 };
  await fabricate("first", sizes);
  expect(await data.characters.list()).toHaveLength(3);
  // Again: nothing more, what was asked for is there.
  await fabricate("first", sizes);
  expect(await data.characters.list()).toHaveLength(3);
  await fabricate("rest", sizes);
  const cards = await data.characters.list();
  // The cards asked for, and the large one beside them.
  expect(cards).toHaveLength(6);
  const conversations = await data.conversations.list();
  expect(conversations).toHaveLength(6);
  // One card holds a number of them of its own, to be removed with them.
  const counts = new Map<string, number>();
  for (const c of conversations) counts.set(c.character_id, (counts.get(c.character_id) ?? 0) + 1);
  expect(Math.max(...counts.values())).toBe(3);
  // One story of so many messages.
  const lengths = await Promise.all(conversations.map(async (c) => (await data.conversations.get(c.id)).messages?.length ?? 0));
  expect(Math.max(...lengths)).toBe(12);
  // The large card, read from a file of its size, kept whole.
  const big = cards.find((c) => c.name === "Probe large card")!;
  const kept = await data.characters.card(big.id);
  expect(kept?.format).toBe("json");
  expect(new TextEncoder().encode(kept!.text).length).toBeGreaterThanOrEqual(300_000);
  expect(JSON.parse(kept!.text)).toMatchObject({ spec: "chara_card_v2" });
  // Again: nothing more.
  await fabricate("rest", sizes);
  expect(await data.characters.list()).toHaveLength(6);
  expect(await data.conversations.list()).toHaveLength(6);
  // No model was asked anything.
  expect([store.model.runs, store.model.completions, store.model.streams]).toEqual([[], [], []]);
});
