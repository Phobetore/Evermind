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

describe("per 100 messages, in a conversation's two sheets", () => {
  test("is said once, under the list, where a row shows an estimate: of a long story for the ais, of this one for the ways", () => {
    const priced = [aiOf(), aiOf({ id: "m2", name: "Aube" })];
    const ais = aiSheet({ ais: priced });
    expect(count(ais, "On a long story.")).toBe(1);
    // Under the rows: after the last row's estimate.
    const text = words(ais);
    expect(text.indexOf("On a long story.")).toBeGreaterThan(text.lastIndexOf("per 100 messages"));
    const ways = waySheet({ ais: priced });
    expect(count(ways, NOW)).toBe(1);
    expect(count(ways, "On a long story.")).toBe(0);
    expect(words(ways).indexOf(NOW)).toBeGreaterThan(words(ways).lastIndexOf("per 100 messages"));
  });

  test("is not said where no row shows one", () => {
    const free = [aiOf({ free: true, price: { read_in: 0, read_out: 0, own_in: null, own_out: null, varies: false } })];
    expect(count(aiSheet({ ais: free }), "On a long story.")).toBe(0);
    expect(count(waySheet({ ais: free }), NOW)).toBe(0);
    expect(count(waySheet({ ais: free }), GUESSED)).toBe(0);
    // Before the figures come, the AIs' rows show none.
    expect(count(aiSheet({ ais: [aiOf()], outlook: null }), "On a long story.")).toBe(0);
    // An edition with no AIs of its own prices nothing.
    expect(count(waySheet({ ais: null }), NOW)).toBe(0);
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
