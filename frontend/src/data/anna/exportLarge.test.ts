import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { expect, test } from "vitest";
import { anew, card, entry, fact, message, picture, rows, texts, told, windowOn, type Win } from "./fake/exports";
import { prng } from "./fake/storm";
import { FakeStore } from "./fake/store";

// A large storage, exported in as many parts as it takes, for the server to import
// (backend/tests/test_import_large.py, which plays this file and names the folder): its files, and the
// print of all there is in each card and each story, as the interface reads them. Not of the ordinary
// suite: some twenty seconds, and some sixty megabytes in that folder.

const FOLDER = process.env.EXPORT_LARGE;
const CARDS = 90, PERSONAS = 10, STORIES = 300, TURNS = 200, VERSIONS = 300, FACTS = 1_000;
const LEFT = "The one that stays";

const random = prng(7);
const below = (n: number) => Math.floor(random() * n);
const WORDS = ("the inn at the end of a causeway keeps a lamp in its window until the tide turns and the road is open again "
  + "for whoever waits by the fire in a wet coat while rain goes on falling over the harbour où Überfahrt mañana 🔑").split(" ");
/** At least so many characters that were written by nobody and that no other text has. */
function prose(least: number): string {
  let text = `${below(1e9).toString(36)} `;
  while (text.length < least) text += WORDS[below(WORDS.length)] + (below(12) ? " " : below(5) ? ". " : ".\n\n");
  return text;
}
const image = () => picture(Buffer.from(Array.from({ length: 100_000 }, () => below(256))).toString("latin1"), "image/webp");

async function seeded(w: Win): Promise<void> {
  for (let n = 0; n < PERSONAS; n++) {
    const { id } = await w.data.personas.create({ name: `Persona ${n}`, description: prose(400), is_default: n === 0 });
    await w.data.personas.uploadAvatar(id, image());
  }
  const cards: string[] = [];
  for (let n = 0; n < CARDS; n++) {
    const fields = card({
      name: `Card ${n}`, description: prose(3_000), scenario: prose(500), greeting: prose(800), alternate_greetings: [prose(800), prose(800)],
    });
    const lore_entries = Array.from({ length: 30 }, (_, k) => entry(k, { content: prose(500) }));
    const file = { text: JSON.stringify(fields), format: "png" as const, other_text: null, read: { ...fields, lore_entries } };
    cards.push((await w.data.characters.create({ ...fields, lore_entries, card: file })).id);
    await w.data.characters.uploadAvatar(cards[n], image());
  }
  const passes = [50, 100, 150, TURNS - 2];
  for (let n = 0; n < STORIES; n++) {
    const facts = Array.from({ length: n === 1 ? FACTS : 25 }, (_, k) => fact(w, prose(100), {
      source_position: k % (TURNS - 2), ...(k % 9 === 8 ? { forgotten_at: "2026-11-12T11:00:00+00:00" } : {}),
    }));
    const messages = Array.from({ length: TURNS }, (_, at) => (at % 2 ? message(w, at, { variants: [prose(160)] }) : message(w, at, {
      variants: Array.from({ length: at % 10 ? 1 : 3 }, () => prose(700)),
      meta: { context: { used_tokens: 9_000, fact_ids: facts.slice(0, 20).map((f) => f.id) }, usage: { prompt: 9_100, completion: 280 } },
    })));
    if (n === 0) messages[100] = message(w, 100, { variants: Array.from({ length: VERSIONS }, () => prose(8_000)), active_index: VERSIONS - 1 });
    const id = await told(w, cards[n % CARDS], messages, { title: `Story ${n}` },
      { facts, rows: rows(...passes), position: passes[3], summary: prose(1_500) }, texts(...passes));
    await w.data.conversations.setWallpaper(id, image());
  }
  // One too large for a file, with a conversation: nothing of it may come, nor keep the rest from coming.
  const lore_entries = Array.from({ length: 60_000 }, (_, n) => entry(n));
  const large = await w.data.characters.create({ ...card({ name: LEFT }), lore_entries });
  await told(w, large.id, [message(w, 0)], { title: LEFT });
  await w.kv.idle();
}

const print = (held: unknown) => createHash("sha256").update(JSON.stringify(held)).digest("hex");
const pictureOf = (address: string | null | undefined) => createHash("sha256").update(Buffer.from(address!.split(",")[1], "base64")).digest("hex");

/** What each thing holds, said in one print: the server's are worked out the same way. */
async function prints(w: Win) {
  const { characters, conversations, memories } = w.data;
  const out = { cards: {} as Record<string, string>, stories: {} as Record<string, string>, pictures: [] as string[] };
  // Those of the personas are shown small in their list: the whole ones are read where they are kept.
  for (const key of await w.s.keys("per/")) {
    const { avatar } = await w.s.value<{ avatar: { media: string } }>(key);
    out.pictures.push(pictureOf(`,${(await w.s.value<{ data: string }>(`media/${avatar.media}`)).data}`));
  }
  for (const { id, name } of await characters.tiles()) {
    if (name === LEFT) continue;
    const { description, scenario, greeting, alternate_greetings, lore_entries, avatar_url } = await characters.get(id);
    const file = await characters.card(id);
    out.cards[name] = print([description, scenario, greeting, alternate_greetings, lore_entries.map((e) => [e.keys, e.content]), file!.text]);
    out.pictures.push(pictureOf(avatar_url));
  }
  for (const { id, title } of await conversations.list()) {
    if (title === LEFT) continue;
    const { summary, wallpaper_url, character } = await conversations.get(id);
    const { messages } = (await w.story.readWhole(id))!;
    const { memory } = (await w.memories.readMemory(id))!;
    const said = await w.memories.textsOf(id, memory.rows);
    const of = (facts: { content: string; source_position: number }[]) => facts.map((f) => [f.content, f.source_position]);
    out.stories[title] = print([
      character!.name, summary, messages.map((m) => [m.position, m.role, m.active_index, m.variants]), of(await memories.list(id)),
      of(await memories.forgotten!(id)), memory.rows.map((row) => [row.p, said.get(row)!.text]),
    ]);
    out.pictures.push(pictureOf(wallpaper_url));
  }
  return out;
}

test.skipIf(!FOLDER)("a large storage is exported in parts, with the print of all it holds", { timeout: 600_000 }, async () => {
  const w = await windowOn(new FakeStore());
  await seeded(w);
  const reader = await anew(w);
  const { parts, counts, too_large } = await reader.data.backup!.prepare(() => {}, new AbortController().signal);
  expect([too_large.characters, too_large.with_character, too_large.conversations].map((left) => left.map((one) => ("title" in one ? one.title : one.name))))
    .toEqual([[LEFT], [LEFT], []]);
  expect(counts).toEqual({
    settings: 1, persona: PERSONAS, character: CARDS, conversation: STORIES, message: STORIES * TURNS, fact: (STORIES - 1) * 25 + FACTS,
    summary: STORIES * 4, image: PERSONAS + CARDS + STORIES,
  });
  expect(parts.length).toBeGreaterThan(1);
  for (const { filename, blob } of parts) writeFileSync(`${FOLDER}/${filename}`, Buffer.from(await blob.arrayBuffer()));
  writeFileSync(`${FOLDER}/prints.json`, JSON.stringify({ counts, ...(await prints(reader)) }));
});
