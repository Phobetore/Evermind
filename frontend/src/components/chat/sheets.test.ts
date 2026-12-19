import { createElement } from "react";
import { describe, expect, test } from "vitest";
import { AiSheet } from "./AiSheet";
import { aiOf, conversationOf, drawn, outlookOf, words } from "./sheets.fixture";
import { WaySheet } from "./WaySheet";

const none = () => {};

function aiSheet(props: Partial<Parameters<typeof AiSheet>[0]> & { ais: Parameters<typeof AiSheet>[0]["ais"] }) {
  return drawn(createElement(AiSheet, {
    conversation: conversationOf(), outlook: outlookOf(props.ais),
    onPick: none, onGone: none, onAddOther: none, onClose: none, onCapLifted: none, ...props,
  }));
}

function waySheet(props: Partial<Parameters<typeof WaySheet>[0]> & { ais: Parameters<typeof WaySheet>[0]["ais"] }) {
  return drawn(createElement(WaySheet, {
    conversation: conversationOf(), outlook: outlookOf(props.ais ?? []),
    onPicked: none, onClose: none, onLetEvermind: none, ...props,
  }));
}

const count = (html: string, said: string) => words(html).split(said).length - 1;

const NOW = "At the point this story has reached; the price grows with it.";
const GUESSED = "The length of the replies is assumed until this AI's first replies have measured it.";
const GUESSED_OF_ONE = "For an AI that has not answered yet, the length of the replies is assumed.";

describe("per 100 messages, in a conversation's two sheets", () => {
  test("is said once, under the list, where a row shows an estimate: of this story as it stands, for the ais as for the ways", () => {
    const priced = [aiOf(), aiOf({ id: "m2", name: "Aube" })];
    for (const html of [aiSheet({ ais: priced }), waySheet({ ais: priced })]) {
      expect(count(html, NOW)).toBe(1);
      // Under the rows: after the last row's estimate.
      expect(words(html).indexOf(NOW)).toBeGreaterThan(words(html).lastIndexOf("per 100 messages"));
    }
  });

  test("is not said where no row shows one", () => {
    const free = [aiOf({ free: true, price: { read_in: 0, read_out: 0, own_in: null, own_out: null, varies: false } })];
    expect(count(aiSheet({ ais: free }), NOW)).toBe(0);
    expect(count(aiSheet({ ais: free }), GUESSED_OF_ONE)).toBe(0);
    expect(count(waySheet({ ais: free }), NOW)).toBe(0);
    expect(count(waySheet({ ais: free }), GUESSED)).toBe(0);
    // Before the figures come, the AIs' rows show none.
    expect(count(aiSheet({ ais: [aiOf()], outlook: null }), NOW)).toBe(0);
    // An edition with no AIs of its own prices nothing.
    expect(count(waySheet({ ais: null }), NOW)).toBe(0);
  });
});

describe("the AIs' sheet of a conversation", () => {
  const ais = [aiOf(), aiOf({ id: "m2", name: "Aube" })];
  const estimates = (html: string) => [...html.matchAll(/data-estimate[^>]*>([^<]*)</g)].map((match) => match[1]);

  test("prices each ai on what this story sends it, the one answering as the ways' sheet does", () => {
    const drawnFrom = outlookOf(ais);
    // Aube reads less at once: it is sent 1,000 where Brume is sent 3,000.
    const outlook = { ...drawnFrom, models: drawnFrom.models.map((entry) => (entry.model_id === "m2" ? { ...entry, used_tokens: 1_000 } : entry)) };
    const [brume, aube] = estimates(aiSheet({ ais, outlook }));
    // 3,000 at 0.20 and a medium reply's 400 at 0.60 the million: 0.084 for 100 messages; Aube 0.044.
    expect(brume).toBe("≈ $0.084 per 100 messages");
    expect(aube).toBe("≈ $0.044 per 100 messages");
    // Balanced, the way played, is the second of the ways' rows.
    expect(estimates(waySheet({ ais, outlook }))[1]).toBe(brume);
  });

  test("counts as much of a story cut short in the cache as the ways' sheet does", () => {
    const seen = { reply_cached: { short: null, medium: 0.9, long: null } };
    const caching = aiOf({ ...seen, price: { ...aiOf().price, read_cache: 0.02 } });
    const outlook = outlookOf([caching]);
    const cut = { messages_included: 5, messages_total: 9 };
    const short = { current: { ...outlook.current, ...cut }, models: outlook.models.map((entry) => ({ ...entry, ...cut })), ways: outlook.ways.map((entry) => ({ ...entry, ...cut })) };
    // 3,000 read, nine tenths of the card's 1,700 at 0.02 and the rest at 0.20, and 400 written at 0.60.
    expect(estimates(aiSheet({ ais: [caching], outlook: short }))).toEqual(["≈ $0.056 per 100 messages"]);
    expect(estimates(waySheet({ ais: [caching], outlook: short }))[1]).toBe("≈ $0.056 per 100 messages");
    // Read whole, nine tenths of it at 0.02.
    expect(estimates(aiSheet({ ais: [caching], outlook }))).toEqual(["≈ $0.035 per 100 messages"]);
  });

  test("an ai never played beside one whose cache is counted: says that it may be priced too high", () => {
    const NOT_PLAYED = "An AI you have not played with in this way lately may be priced too high, until its next replies.";
    const price = { ...aiOf().price, read_cache: 0.02 };
    const seen = (over: Partial<ReturnType<typeof aiOf>> = {}) => aiOf({ price, reply_cached: { short: null, medium: 0.9, long: null }, ...over });
    const twin = aiOf({ id: "m2", name: "Aube", price });
    expect(count(aiSheet({ ais: [seen(), twin] }), NOT_PLAYED)).toBe(1);
    // Nor since the update, for one that answered before it: its length is known, its cache not yet.
    const before = aiOf({ id: "m2", name: "Aube", price, reply_tokens: { short: null, medium: 420, long: null } });
    expect(count(aiSheet({ ais: [seen(), before] }), NOT_PLAYED)).toBe(1);
    // One just played, whose service says nothing of its cache: no reply will say more.
    const silent = aiOf({ ...before, cache_silent: { short: false, medium: true, long: false } });
    expect(count(aiSheet({ ais: [seen(), silent] }), NOT_PLAYED)).toBe(0);
    // It stands under the figures: not while they are on their way.
    expect(count(aiSheet({ ais: [seen(), twin], waiting: true }), NOT_PLAYED)).toBe(0);
    expect(count(aiSheet({ ais: [seen(), seen({ id: "m2", name: "Aube" })] }), NOT_PLAYED)).toBe(0);
    expect(count(aiSheet({ ais: [aiOf({ price }), twin] }), NOT_PLAYED)).toBe(0);
    // One whose service lists no price for its cache has no saving to show.
    expect(count(aiSheet({ ais: [seen(), aiOf({ id: "m2", name: "Aube" })] }), NOT_PLAYED)).toBe(0);
  });

  test("an ai played under another way than the conversation's is not played this way", () => {
    const NOT_PLAYED = "An AI you have not played with in this way lately may be priced too high, until its next replies.";
    const price = { ...aiOf().price, read_cache: 0.02 };
    const both = aiOf({ price, reply_cached: { short: null, medium: 0.9, long: 0.8 } });
    const medium = aiOf({ id: "m2", name: "Aube", price, reply_cached: { short: null, medium: 0.9, long: null } });
    const under = (reply_length: "medium" | "long") => {
      const outlook = outlookOf([both, medium]);
      return { ...outlook, current: { ...outlook.current, way: { ...outlook.current.way, reply_length } } };
    };
    expect(count(aiSheet({ ais: [both, medium], outlook: under("long") }), NOT_PLAYED)).toBe(1);
    expect(count(aiSheet({ ais: [both, medium], outlook: under("medium") }), NOT_PLAYED)).toBe(0);
  });

  test("says the length of the replies is assumed as long as one of those priced has not answered", () => {
    expect(count(aiSheet({ ais }), GUESSED_OF_ONE)).toBe(1);
    const measured = { reply_tokens: { short: null, medium: 420, long: null } };
    expect(count(aiSheet({ ais: [aiOf(measured), ais[1]] }), GUESSED_OF_ONE)).toBe(1);
    expect(count(aiSheet({ ais: [aiOf(measured), aiOf({ ...measured, id: "m2", name: "Aube" })] }), GUESSED_OF_ONE)).toBe(0);
    // An AI that shows no price has no length to assume.
    const free = aiOf({ id: "m2", name: "Aube", free: true, price: { read_in: 0, read_out: 0, own_in: null, own_out: null, varies: false } });
    expect(count(aiSheet({ ais: [aiOf(measured), free] }), GUESSED_OF_ONE)).toBe(0);
  });
});

describe("the ways' sheet of a conversation", () => {
  /** The testers' DeepSeek: 0.051 read and 0.567 written the million, 1 M read at once. */
  const deepseek = aiOf({
    name: "DeepSeek",
    context: { own: null, read: 1_048_576, read_kind: "served", used: 1_048_576, source: "read" },
    margin: 62_914,
    price: { read_in: 0.051, read_out: 0.567, own_in: null, own_out: null, varies: false },
  });
  /** A story of 50 messages: Light and Balanced reread their 16 and 24, Immersive and Maximum all
   *  50, which they send alike, Maximum's reminders a little apart. */
  const fifty = (ai: typeof deepseek) => {
    const outlook = outlookOf([ai]);
    const sent: Record<string, [number, number]> = {
      light: [16, 7_000], balanced: [24, 10_000], immersive: [50, 21_000], maximum: [50, 21_400],
    };
    return {
      ...outlook,
      // Balanced, the way it plays.
      current: { ...outlook.current, messages_included: 24, messages_total: 50, used_tokens: 10_000 },
      ways: outlook.ways.map((entry) => {
        const [read, used] = sent[entry.way.id];
        return { ...entry, messages_included: read, messages_total: 50, used_tokens: used };
      }),
    };
  };
  /** The amount a row of the sheet shows, in dollars. */
  const amountOf = (html: string, name: string) => {
    const row = new RegExp(`<button[^>]*>(?:(?!</button>).)*?${name}(?:(?!</button>).)*?data-estimate[^>]*>[^<]*?\\$([\\d.]+)`, "s").exec(html);
    if (!row) throw new Error(`no amount for ${name}`);
    return Number(row[1]);
  };

  test("prices each way on what it would send of this story: two that reread all of it cost alike", () => {
    const html = waySheet({ ais: [deepseek], outlook: fifty(deepseek) });
    expect(words(html)).toContain("Rereads 50 of the 50 messages");
    const immersive = amountOf(html, "Immersive");
    const maximum = amountOf(html, "Maximum");
    expect(maximum / immersive).toBeLessThan(1.05);
    // 21,000 at 0.051 and a long reply's 850 at 0.567: 0.155 for 100 messages.
    expect(immersive).toBe(0.16);
    expect(amountOf(html, "Light")).toBeLessThan(amountOf(html, "Balanced"));
    expect(amountOf(html, "Balanced")).toBeLessThan(immersive);
  });

  test("a way never played beside one whose cache is counted: says that it may be priced too high", () => {
    const NOT_PLAYED = "A way you have not played lately with this AI may be priced too high, until its next replies.";
    const caching = (reply_cached: typeof deepseek.reply_cached) =>
      aiOf({ ...deepseek, reply_cached, price: { ...deepseek.price, read_cache: 0.005 } });
    const some = caching({ short: null, medium: 0.8, long: null });
    const html = waySheet({ ais: [some], outlook: fifty(some) });
    expect(count(html, NOT_PLAYED)).toBe(1);
    expect(words(html).indexOf(NOT_PLAYED)).toBeGreaterThan(words(html).indexOf(NOW));
    // Its service silent at the two others: it answered there, and they will never be seen.
    const silent = { ...some, cache_silent: { short: true, medium: false, long: true } };
    expect(count(waySheet({ ais: [silent], outlook: fifty(silent) }), NOT_PLAYED)).toBe(0);
    expect(count(waySheet({ ais: [{ ...silent, cache_silent: { ...silent.cache_silent, long: false } }], outlook: fifty(silent) }), NOT_PLAYED)).toBe(1);
    // Every length seen, or none: nothing to set apart.
    for (const ai of [caching({ short: 0, medium: 0.8, long: 0.6 }), caching({ short: null, medium: null, long: null }), deepseek]) {
      expect(count(waySheet({ ais: [ai], outlook: fifty(ai) }), NOT_PLAYED)).toBe(0);
    }
    // The way played counts as the conversation plays it: Balanced adjusted to short replies has not
    // been seen, and no other row plays medium ones.
    const adjusted = fifty(some);
    const played = { ...adjusted.current, way: { ...adjusted.current.way, adjusted: true, reply_length: "short" as const } };
    expect(count(waySheet({ ais: [some], outlook: { ...adjusted, current: played } }), NOT_PLAYED)).toBe(0);
    // Balanced leaves 26 of the 50 messages out: of its 10,000, four fifths of the card's 1,700 are
    // counted in the cache. 8,640 at 0.051, 1,360 at 0.005 and 400 at 0.567: 674.24 a message.
    expect(amountOf(html, "Balanced")).toBe(0.067);
  });

  test("says the length of the replies is assumed until the ai has measured one", () => {
    expect(count(waySheet({ ais: [deepseek], outlook: fifty(deepseek) }), GUESSED)).toBe(1);
    const measured = aiOf({ ...deepseek, reply_tokens: { short: null, medium: 420, long: null } });
    expect(count(waySheet({ ais: [measured], outlook: fifty(measured) }), GUESSED)).toBe(0);
    // After the sentence of the price, under the rows.
    const html = words(waySheet({ ais: [deepseek], outlook: fifty(deepseek) }));
    expect(html.indexOf(GUESSED)).toBeGreaterThan(html.indexOf(NOW));
  });
});

describe("the AIs' sheet while its figures are on their way", () => {
  const ais = [aiOf(), aiOf({ id: "m2", name: "Aube" })];
  /** The rows drawn: one button for each AI, named first by it. */
  const rows = (html: string) => ais.filter((ai) => new RegExp(`<button[^>]*>(?:(?!</button>).)*${ai.name}`, "s").test(html)).length;

  test("draws no row, the spinner in their place, as the ways' sheet does", () => {
    const html = aiSheet({ ais, outlook: null, waiting: true });
    expect(rows(html)).toBe(0);
    expect(html).toMatch(/aria-busy="true"[^>]*>\s*<svg[^>]*animate-spin/);
    // What leads elsewhere stays in reach.
    expect(words(html)).toContain("Other model…");
  });

  test("draws its rows once, with their figures when they came, without when they could not be read", () => {
    const came = aiSheet({ ais, waiting: false });
    expect(rows(came)).toBe(2);
    expect(words(came)).toContain("per 100 messages");
    const failed = aiSheet({ ais, outlook: null, waiting: false });
    expect(rows(failed)).toBe(2);
    expect(words(failed)).not.toContain("per 100 messages");
  });

  test("not told it waits, it draws its rows at once, as before", () => {
    expect(rows(aiSheet({ ais, outlook: null }))).toBe(2);
  });
});

describe("a row of either sheet", () => {
  test("is a button in a list, the one in use marked current, none a radio button", () => {
    const ais = [aiOf(), aiOf({ id: "m2", name: "Aube" })];
    for (const html of [aiSheet({ ais }), waySheet({ ais })]) {
      expect(html).not.toMatch(/role="radio/);
      expect(html).toMatch(/<ul aria-label="[^"]+"[^>]*>\s*<li><button type="button" (?:aria-current="true" )?aria-busy/);
      expect(html.match(/aria-current="true"/g)).toHaveLength(1);
    }
    // The AI answering, and the way played.
    expect(aiSheet({ ais })).toMatch(/aria-current="true"[^>]*>(?:(?!<\/button>).)*Brume/s);
    expect(waySheet({ ais: [] })).toMatch(/aria-current="true"[^>]*>(?:(?!<\/button>).)*Balanced/s);
  });
});
