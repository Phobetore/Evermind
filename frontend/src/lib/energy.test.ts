import { describe, expect, it } from "vitest";
import { translatorFor } from "@/i18n/variant";
import type { EnergyAhead, LoreEntry } from "@/types";
import { energyNumber, energyText, penWith, replyWith, TYPED } from "./energy";

// What an action will take is said before it is asked for: never less than what it is foreseen to take.
describe("an amount of Energy said ahead", () => {
  it("is rounded up to two figures", () => {
    const said: [number, string][] = [
      [0.1787, "0.18"], [0.125, "0.13"], [0.13, "0.13"], [0.1301, "0.14"], [0.14, "0.14"], [0.28, "0.28"], [0.55, "0.55"], [0.07, "0.07"], [0.0451, "0.046"], [0.29, "0.29"], [0.57, "0.57"],
      [0.995, "1.00"], [1.01, "1.10"], [1.234, "1.30"], [9.91, "10"], [21.64, "22"], [58.49, "59"], [120.5, "130"],
    ];
    for (const [value, text] of said) expect(energyNumber(value, "en"), String(value)).toBe(text);
  });

  it("is never less than a hundredth, and nothing is nothing", () => {
    expect(energyNumber(0.0001, "en")).toBe("0.01");
    expect(energyNumber(0.0099, "en")).toBe("0.01");
    expect(energyNumber(0, "en")).toBe("0");
  });

  it("is never under what it says, whatever the amount", () => {
    for (let n = 1; n < 4_000; n++) {
      const value = n / 997;
      const said = Number(energyNumber(value, "en"));
      expect(said, String(value)).toBeGreaterThanOrEqual(value);
      if (value > 0.01) expect(said, String(value)).toBeLessThanOrEqual(value * 1.1 + 1e-9);
    }
  });

  it("is written as its language writes a number, with the name of its unit", () => {
    expect(energyNumber(0.1787, "fr")).toBe("0,18");
    expect(energyText(0.1787, "fr", translatorFor("fr", "anna"))).toBe("0,18\u00a0Energy");
    expect(energyText(0.1787, "en", translatorFor("en", "anna"))).toBe("0.18\u00a0Energy");
  });
});

describe("a reply with what is typed for it", () => {
  /** A text of that many tokens, as the engine estimates them. */
  const text = (tokens: number) => "x".repeat(Math.max(0, Math.round((tokens - 1) * 3.5)));
  const ahead = { reply: { likely: 0.2, most: 0.4 }, typing: { price: 0.0001, ratio: 0.5, room: 1_000, story: 3_000 } };
  /** What it adds, in tokens as the host counts them. */
  const added = (tokens: number, a = ahead) => Math.round((replyWith(a, text(tokens)).likely - 0.2) / 0.0001);

  it("adds nothing for as much as a person most often types", () => {
    expect(replyWith(ahead, "")).toEqual(ahead.reply);
    expect(added(TYPED / 0.5)).toBe(0);
  });

  it("adds each token past that, as the host counts them, to what it takes and to the most it may", () => {
    expect(added(1_000)).toBe(500 - TYPED);
    const { likely, most } = replyWith(ahead, text(1_000));
    expect(most - 0.4).toBeCloseTo(likely - 0.2, 9);
  });

  it("adds no more once the prompt is full, as older words leave it, until none is left to", () => {
    expect(added(2_140)).toBe(1_000);
    expect(added(6_000)).toBe(1_000);
    // Always sent whole, though it takes the place of the whole story.
    expect(added(10_140)).toBe(2_000);
    expect(added(4_000, { ...ahead, typing: { ...ahead.typing, room: 0 } })).toBe(0);
  });

  /** A lorebook whose one entry of 400 tokens is called by a word, and how many times it was read for it. */
  const book = () => {
    let reads = 0;
    const entry = { keys: ["harbour"], enabled: true, get content() { return (reads++, text(400)); } } as unknown as LoreEntry;
    const typing: EnergyAhead["typing"] = {
      ...ahead.typing, lore: { entries: [entry], recent: [], rules: 2, budget: 1_000, char: "Ana", user: "Leo", held: 0 },
    };
    return { ahead: { ...ahead, typing }, reads: () => reads };
  };

  it("adds the entries of the lorebook it calls, in the room there is, and only once it calls them", () => {
    const { ahead: with1 } = book();
    const more = (said: string, a: Pick<EnergyAhead, "reply" | "typing"> = with1) => Math.round((replyWith(a, said).likely - 0.2) / 0.0001);
    expect(more("To the har")).toBe(0);
    expect(more("To the harbour")).toBe(200);
    expect(more("To the harbourside")).toBe(0);
    expect(more("")).toBe(0);
    expect(more("harbour", { ...with1, typing: { ...with1.typing, room: 50 } })).toBe(50);
    // What the prompt carries of it already is not counted again.
    expect(more("harbour", { ...with1, typing: { ...with1.typing, lore: { ...with1.typing.lore!, held: 300 } } })).toBe(50);
  });

  it("loses what was spared by the model reading again what it has just read, where the prompt changes before the end of it", () => {
    const again = { lore: 0.05, older: 0.08 };
    const likely = (said: string, typing: object = {}) => replyWith({ reply: ahead.reply, typing: { ...ahead.typing, again, ...typing } }, said).likely - 0.2;
    // Typed after all the rest, a message changes nothing of it.
    expect(likely(text(1_000))).toBeCloseTo((500 - TYPED) * 0.0001, 9);
    // Until older words of the story leave, so that all that follows them moves.
    expect(likely(text(2_001))).toBeCloseTo(0.08 + (1_001 - TYPED) * 0.0001, 3);
    expect(likely("", { room: 0 })).toBe(0);
    const { lore } = book().ahead.typing;
    expect(likely("To the har", { lore })).toBe(0);
    expect(likely("To the harbour", { lore })).toBeCloseTo(0.05 + 200 * 0.0001, 9);
    // An entry that takes the place of another, in a book that has no room for both, adds no word and changes the prompt.
    const entry = (id: string) => ({ id, keys: [id], enabled: true, content: text(400) }) as unknown as LoreEntry;
    const full = { ...lore!, entries: [entry("harbour"), entry("lamp")], budget: 500, held: 400, recent: [{ role: "user" as const, variants: ["The lamp."], active_index: 0, position: 1 }] };
    expect(likely("The lamp again.", { lore: full })).toBe(0);
    expect(likely("To the harbour.", { lore: full })).toBeCloseTo(0.05, 9);
    expect(replyWith({ reply: ahead.reply, typing: { ...ahead.typing, again, lore } }, "To the harbour").most).toBeCloseTo(0.4 + 200 * 0.0001, 9);
  });

  it("reads the lorebook again only as a word that may call an entry comes or goes, never at each key", () => {
    const { ahead: with1, reads } = book();
    const line = "We go down to the harbour, and then we wait there for her to come back.";
    for (let i = 1; i <= line.length; i++) replyWith(with1, line.slice(0, i));
    const first = reads();
    for (let i = line.length; i > 0; i--) replyWith(with1, line.slice(0, i));
    expect(reads()).toBe(first);
    expect(first).toBeLessThan(12);
  });
});

describe("the pen with what is typed", () => {
  const ahead = { pen: { likely: 0.1, most: 0.15 }, typing: { price: 0.0001, ratio: 2, room: 1_000, story: 3_000, pen: { begun: 44, again: 0.05 } } };

  it("takes each word of it, as the host counts them, in the instruction it goes with, and reads the story that follows anew", () => {
    const { likely, most } = penWith(ahead, "I take the lamp, and");
    expect(likely).toBeCloseTo(0.1 + (6 + 44) * 2 * 0.0001 + 0.05, 9);
    expect(most).toBeCloseTo(0.15 + (6 + 44) * 2 * 0.0001, 9);
    // As much as the whole of it, however little room a reply would have.
    expect(penWith({ ...ahead, typing: { ...ahead.typing, room: 0 } }, "x".repeat(3_500)).likely).toBeCloseTo(0.1 + (1_001 + 44) * 2 * 0.0001 + 0.05, 9);
  });

  it("takes nothing more for blanks, which are not sent", () => {
    for (const text of ["", "  ", " \n\t "]) expect(penWith(ahead, text)).toBe(ahead.pen);
  });
});
