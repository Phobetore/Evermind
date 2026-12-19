import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { newLoreEntry } from "@/lib/loreEntry";
import type { ExportRecord } from "../exportFormat";
import { anew, card, count, fact, facts, message, picture, rows, scene, taken, texts, told, turns, windowOn, type Win } from "./fake/exports";
import { FakeStore } from "./fake/store";

// A person goes on playing, in another window, while an export reads. Whatever it does, and wherever
// the reading is when it does it, each thing of the file is as it was at one moment: a card with the
// file and the portrait of that moment, a conversation whose memory tells its own story and no more.

// The clock is held: a date is told to the second, and one that passed between two writes of the other
// window would make a moment of neither of the states they are compared with.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 12, 10) });
});
afterEach(() => {
  vi.useRealTimers();
});

/** One card read from a file, with its portrait, one persona and two conversations, the first of which
 *  has a closed page, versions apart, a memory in slices that owes its story, and a backdrop. */
async function storage() {
  const { w, card: id } = await scene();
  await w.data.characters.update(id, {
    description: "From file 1.", lore_entries: [newLoreEntry(["docks"], "Wet.")],
    card: { text: "{\"v\":1}", format: "json", other_text: null, read: { ...card({ name: "Read 1" }), lore_entries: [] } },
  });
  await w.data.characters.uploadAvatar(id, picture("Vane 1"));
  const persona = await w.data.personas.create({ name: "Alex", description: "", is_default: false });
  await w.data.personas.uploadAvatar(persona.id, picture("Alex 1"));
  const long = (n: number) => `Turn ${n}. `.padEnd(45_000, "p");
  const a = await told(w, id, [
    ...turns(w, 4).map((m, n) => ({ ...m, variants: [long(n)] })),
    message(w, 5, { role: "assistant", variants: ["a", "b", "c"].map((letter) => letter.repeat(90_000)), active_index: 2 }),
  ], { persona_id: persona.id }, {
    facts: [...facts(w, 100), fact(w, "Of the fourth turn.", { source_position: 4 })], rows: rows(2, 4), position: 4, summary: "Told to 4.",
  }, texts(2, 4));
  await w.data.conversations.setWallpaper(a, picture("The docks 1"));
  const b = await told(w, id, turns(w, 1));
  const old = (await w.story.read(a))!.messages[3];
  await w.story.edit(a, old.id, 3, (m) => ({ ...m, variants: ["Rewritten."] }));
  await w.kv.idle();
  return { dump: w.store.dump(), ids: { card: id, persona: persona.id, a, b } };
}

type Ids = Awaited<ReturnType<typeof storage>>["ids"];

/** A pass that reads the story as it is, once the memory owes it nothing, and remembers it to its end. */
async function pass(w: Win, id: string) {
  const { story: root, messages } = (await w.story.read(id))!;
  await w.memories.settleOwed(id, root);
  const said = messages.map((m) => m.content.slice(0, 8)).join(" ");
  await w.memories.changeMemory(id, async (now) =>
    w.memories.remembered({ ...now, facts: [...now.facts, fact(w, `Of: ${said}`, { source_position: root.last_position })] }, root.last_position, `To: ${said}`));
}
async function say(w: Win, id: string, position: number) {
  const { position: at, ...next } = message(w, position);
  void at;
  await w.story.append(id, next, next.id);
}
/** The messages of `id`, read as the interface reads them before it acts on one. */
const read = async (w: Win, id: string) => (await w.data.conversations.get(id)).messages!;

/** What the other window does. */
const DOES: Record<string, (w: Win, ids: Ids) => Promise<unknown>> = {
  "says one more message, which a pass reads": async (w, { a }) => {
    await say(w, a, 6);
    await pass(w, a);
  },
  "rewrites an old message, and a pass reads on": async (w, { a }) => {
    await w.data.messages.update((await read(w, a))[1].id, { content: "Rewritten too." });
    await pass(w, a);
  },
  "cuts the story, goes on otherwise, and a pass reads it": async (w, { a }) => {
    await w.data.messages.removeFrom((await read(w, a))[2].id);
    for (let n = 2; n < 8; n++) await say(w, a, n);
    await pass(w, a);
  },
  "types the summary": async (w, { a }) => {
    await w.data.conversations.update(a, { summary: "Mine.", summary_was: (await w.data.conversations.get(a)).summary });
  },
  "shows another version of the reply": async (w, { a }) => {
    await w.data.messages.update((await read(w, a))[5].id, { active_index: 0 });
  },
  "chooses another backdrop": (w, { a }) => w.data.conversations.setWallpaper(a, picture("The docks 2")),
  "gives the card another portrait": (w, ids) => w.data.characters.uploadAvatar(ids.card, picture("Vane 2")),
  "gives the persona another portrait": (w, ids) => w.data.personas.uploadAvatar(ids.persona, picture("Alex 2")),
  "reads the card again from another file": (w, ids) => w.data.characters.update(ids.card, {
    description: "From file 2.", lore_entries: [newLoreEntry(["tide"], "High.")],
    card: { text: "{\"v\":2}", format: "json", other_text: null, read: { ...card({ name: "Read 2" }), lore_entries: [] } },
  }),
  "deletes the conversation": (w, { a }) => w.data.conversations.remove(a),
  "deletes the card": (w, ids) => w.data.characters.remove(ids.card),
};

/** The lines of each persona, card and conversation, with those that are under it. */
function things(lines: readonly ExportRecord[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of lines) {
    if (line.kind === "image" || line.kind === "settings") continue;
    const of = "conversation" in line ? line.conversation : line.id;
    out.set(of, `${out.get(of) ?? ""}${JSON.stringify(line)}\n`);
  }
  return out;
}

describe("an export, at any moment of which another window", () => {
  test.each(Object.keys(DOES))("%s", { timeout: 60_000 }, async (name) => {
    const { dump, ids } = await storage();
    // The storage after each write of it, and what an export reads then.
    const states = [dump];
    const other = await windowOn(FakeStore.load(dump));
    other.host.afterCall = (call) => {
      if (call === "set" || call === "delete") states.push(other.store.dump());
    };
    await DOES[name](other, ids);
    await other.kv.idle();
    const w = await windowOn(FakeStore.load(dump));
    const known = new Map(Object.values(ids).map((id) => [id, new Set<string | undefined>()]));
    for (const state of new Set(states)) {
      w.store.replaceFrom(state);
      const read = things((await taken(w)).lines);
      for (const [id, seen] of known) seen.add(read.get(id));
    }

    // All of it between two calls, or one write of it at each call from then on.
    let moments = 0;
    for (const step of [states.length, 1]) {
      for (let at = 0; ; at++) {
        w.store.replaceFrom(dump);
        let calls = 0;
        w.hook = () => {
          const state = Math.min(states.length - 1, (calls++ - at + 1) * step);
          if (state > 0) w.store.replaceFrom(states[state]);
        };
        const { lines, said } = await taken(w);
        w.hook = null;
        if (at >= calls) break;
        moments++;
        const told = things(lines);
        const odd = [...known].filter(([id, seen]) => !seen.has(told.get(id))).map(([id]) => `${told.get(id)?.slice(0, 900)}`);
        expect(odd, `at call ${at}, ${step === 1 ? "one write a call" : "all at once"}`).toEqual([]);
        // Nothing is missing from a storage that has it all.
        expect([said.images_missing, said.incomplete, said.unread]).toEqual(
          [0, { characters: [], conversations: [] }, { personas: [], characters: [], conversations: [] }]);
      }
    }
    expect(moments).toBeGreaterThan(40);
  });

  test("makes a card, then a conversation with it: none that is listed is left out without a word", async () => {
    const { w: first, card: id } = await scene();
    await told(first, id, turns(first, 0));
    const other = await anew(first);
    for (const listing of ["c/", "per/", "char/", "t/"]) {
      const w = await anew(first);
      let done = false;
      w.host.afterCall = async (call, key) => {
        if (done || call !== "list" || key !== listing) return;
        done = true;
        const made = await other.data.characters.create(card({ name: `Made after ${listing}` }));
        await told(other, made.id, turns(other, 0));
      };
      const { steps, said } = await taken(w);
      expect(done, listing).toBe(true);
      expect(steps.at(-1)!.total, listing).toBe(said.counts.character + said.counts.conversation);
      expect(count(w, "get", /^c\//), listing).toBe(said.counts.conversation);
    }
  });
});
