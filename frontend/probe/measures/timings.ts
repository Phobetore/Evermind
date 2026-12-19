/** How long the everyday gestures take on a store the size of months of play, on what Fabricate made:
 *  each gesture is what the edition's page asks of its modules, timed by the monotonic clock. What
 *  was not made yet is said, and the rest timed. Then ten messages are added to one story without a
 *  model, each in the place it was given: two windows doing so at once must leave twenty in twenty. */
import { cardForExport } from "@/lib/cards/export";
import { readCardJson } from "@/lib/cards/read";
import { stamp } from "@/data/anna/characters";
import { serverNow } from "@/data/anna/clock";
import { connect, type AnnaHost } from "@/data/anna/host";
import { data } from "@/data/anna/index";
import { id32 } from "@/data/anna/kv";
import * as story from "@/data/anna/story";
import { sweep } from "@/data/anna/sweep";
import { PAGE } from "@/data/anna/turnRoot";
import { LARGE, LONG } from "../store";
import type { PlainStep } from "../steps";

export const SEARCHED = "long story";
export const ADDED = 10;

const kindOf = (error: unknown) => (error as { kind?: unknown } | null)?.kind ?? null;

/** The time a gesture took, and what it gave. */
async function timed<T>(host: AnnaHost, work: () => Promise<T>): Promise<{ ms: number; got: T }> {
  const started = host.mono();
  const got = await work();
  return { ms: Math.round(host.mono() - started), got };
}

/** A gesture that failed says so in its place: the others are timed all the same. */
async function part<T>(work: () => Promise<T>): Promise<T | { failed: { kind: unknown; message: string } }> {
  try {
    return await work();
  } catch (error) {
    return { failed: { kind: kindOf(error), message: error instanceof Error ? error.message : String(error) } };
  }
}

/** The page's own load, as the browser timed it: none in a page that was not loaded by one. */
function opening() {
  const entries = typeof performance.getEntriesByType === "function" ? performance.getEntriesByType("navigation") : [];
  const load = entries[0] as PerformanceNavigationTiming | undefined;
  return load
    ? { domContentLoadedMs: Math.round(load.domContentLoadedEventEnd), loadMs: Math.round(load.loadEventEnd), transferBytes: load.transferSize }
    : null;
}

export const timingsStep: PlainStep = {
  name: "timings",
  input: "Conversation id for the ten messages (default: the long story)",
  run: async (input?: string) => {
    const host = await connect();
    const home = await timed(host, () => data.characters.tiles());
    const conversations = await timed(host, () => data.conversations.list());
    const long = conversations.got.find((c) => c.title === LONG) ?? null;
    const large = home.got.find((c) => c.name === LARGE) ?? null;
    const appendTo = input?.trim() || long?.id || null;

    const storyRead = long && await part(async () => {
      const first = await timed(host, () => data.conversations.get(long.id));
      const second = await timed(host, () => data.conversations.get(long.id));
      return { conversation: long.id, messages: first.got.messages?.length ?? null, firstMs: first.ms, secondMs: second.ms };
    });
    const search = await part(async () => {
      // The first search reads every story; the second, what the first left in memory.
      const first = await timed(host, () => data.conversations.search(SEARCHED));
      const second = await timed(host, () => data.conversations.search(SEARCHED));
      return { text: SEARCHED, found: first.got.length, firstMs: first.ms, secondMs: second.ms };
    });
    const swept = await part(async () => {
      const at = await serverNow();
      const { ms, got } = await timed(host, () => sweep(at));
      return { removed: got, ms };
    });

    const exportCard = large && await part(async () => {
      const { ms, got } = await timed(host, async () => {
        const [character, stored] = await Promise.all([data.characters.get(large.id), data.characters.card(large.id)]);
        const card = cardForExport(character, stored, new Date());
        return JSON.stringify(card.json === "v3" ? card.v3 : card.v2, null, 2);
      });
      return { bytes: new TextEncoder().encode(got).length, ms };
    });
    const importCard = large && await part(async () => {
      const stored = await data.characters.card(large.id);
      if (!stored) throw new Error("The large card keeps no file.");
      const bytes = new TextEncoder().encode(stored.text);
      // As a file is installed: its bytes read, the card read from them, the character made.
      const { ms, got } = await timed(host, async () => {
        const text = new TextDecoder().decode(bytes);
        const read = readCardJson(JSON.parse(text), text, "json");
        if (!read) throw new Error("The large card did not read as a card.");
        return data.characters.create({ ...read.character, card: { ...read.original, read: read.character } });
      });
      // The copy is the measure's, not part of what Fabricate made: it goes, untimed.
      await data.characters.remove(got.id);
      return { bytes: bytes.length, ms };
    });

    // The ten messages before the removal: the card removed must not be the story's.
    const appends = appendTo && await part(async () => {
      const ms: number[] = [];
      const positions: number[] = [];
      for (let n = 0; n < ADDED; n++) {
        const id = id32();
        const { ms: took, got } = await timed(host, () => story.append(appendTo, {
          id, role: "user", variants: [`Probe message ${n + 1} of page ${PAGE}.`], active_index: 0, meta: {}, created_at: stamp(),
        }, id));
        ms.push(took);
        positions.push(got.position);
      }
      return { conversation: appendTo, ms, positions };
    });

    // The card holding the most conversations, but not the one the messages went to.
    const kept = new Set([appendTo, long?.id]);
    const byCard = new Map<string, number>();
    for (const c of conversations.got) {
      if (!kept.has(c.id)) byCard.set(c.character_id, (byCard.get(c.character_id) ?? 0) + 1);
    }
    for (const c of conversations.got) if (kept.has(c.id)) byCard.delete(c.character_id);
    const [card, held] = [...byCard].sort((a, b) => b[1] - a[1])[0] ?? [null, 0];
    const removeCard = card && held > 1 ? await part(async () => {
      const { ms } = await timed(host, () => data.characters.remove(card));
      return { conversations: held, ms };
    }) : null;

    return {
      opening: opening(),
      home: { cards: home.got.length, ms: home.ms },
      conversations: { count: conversations.got.length, ms: conversations.ms },
      story: storyRead, search, sweep: swept, exportCard, importCard, removeCard, appends,
    };
  },
};
