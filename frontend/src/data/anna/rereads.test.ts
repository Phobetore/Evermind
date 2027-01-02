import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { useHost } from "./host";
import { FakeHost, FakeStore } from "./fake/store";
import { againShare, priceWith } from "./foreseen";
import { againLesson } from "./learning";
import { NO_USAGE, type Usage } from "./model";
import { BLOCK, countAhead, KEPT_MS, leaves, readAgain } from "./rereads";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const MODEL = "m";
let host: FakeHost;
let names = 0;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2027, 0, 2, 3) });
  useHost((host = new FakeHost(new FakeStore())));
  // What one test sent is of no other's beginning.
  names++;
});
afterEach(() => vi.useRealTimers());

/** A prompt of `system` plain characters, then these: `tail` tells one from another that begins alike. */
const prompt = (system: number, tail = "", contents: string[] = ["And then?"]) =>
  ({ system: `${`story ${"x".repeat(names)} `.repeat(Math.ceil(system / 8)).slice(0, system)}${tail}`, messages: contents.map((content) => ({ content })) });
const sent = (of: ReturnType<typeof prompt>, counted: number | null = null) => leaves(MODEL, of, "turn")({ counted });

describe("what the model reads again of a prompt", () => {
  test("is the beginning it shares with one sent lately, by whole blocks of 1,024 tokens, and never one that is not sure", () => {
    // 10,500 characters, which the host counted 3,000 tokens with the few that follow them.
    const first = prompt(10_500);
    expect(readAgain(MODEL, first, 1)).toEqual({ tokens: 0, holds: Infinity });
    sent(first, 3_000);
    expect(readAgain(MODEL, prompt(10_500, " More of it."), 1).tokens).toBe(2 * BLOCK);
    // Not the whole of the third block, and next to nothing over it.
    expect(readAgain(MODEL, prompt(10_500, " More."), 1).tokens).toBe(2 * BLOCK);
    // 3,074 of these would be in it, two over the third block: as many as the host may put around the text.
    sent(prompt(10_500), 3_080);
    expect(readAgain(MODEL, prompt(10_500, " More."), 1).tokens).toBe(2 * BLOCK);
    sent(prompt(10_500), 3_090);
    expect(readAgain(MODEL, prompt(10_500, " More."), 1).tokens).toBe(3 * BLOCK);
    expect(readAgain(MODEL, prompt(2_000), 1).tokens).toBe(0);
  });

  test("leaves room for what follows it to be denser than it looks: the more of it there is, the more room", () => {
    // 2,100 tokens of 3,100, all of one language: two blocks, by fifty tokens that nobody is sure of.
    const all = prompt(7_350, "x".repeat(3_500));
    sent(all, 3_100);
    expect(readAgain(MODEL, prompt(7_350, " And."), 1).tokens).toBe(BLOCK);
    names++;
    sent(prompt(7_350, "x".repeat(350)), 2_200);
    expect(readAgain(MODEL, prompt(7_350, " And."), 1).tokens).toBe(2 * BLOCK);
  });

  test("stops where the text changes, and no further than it is asked about", () => {
    const first = prompt(10_500, " She waits. ".repeat(600));
    sent(first, 5_060);
    expect(readAgain(MODEL, prompt(10_500, " She waits. ".repeat(600)), 1).tokens).toBe(4 * BLOCK);
    expect(readAgain(MODEL, prompt(10_500, " She waited. ".repeat(600)), 1).tokens).toBe(2 * BLOCK);
    expect(readAgain(MODEL, first, 1, 10_500).tokens).toBe(2 * BLOCK);
    expect(readAgain(MODEL, { ...first, system: `A${first.system}` }, 1).tokens).toBe(0);
    // A system prompt that ends where the other goes on is not the same beginning past that place.
    const [short, long] = [prompt(7_000, "", ["x".repeat(7_000)]), prompt(7_000, "x".repeat(7_000))];
    sent(short, 4_000);
    expect(readAgain(MODEL, long, 1).tokens).toBe(BLOCK);
  });

  test("with words the host may count for more after it than in it, is foreseen for less", () => {
    // Half of the characters sent are shared: of plain letters, they are half of the tokens, and as few as a sixth before others.
    for (const [after, blocks] of [["a", 3], ["\u0436", 2], ["7", 1], ["*", 1], ["\u00e9", 1], ["\u306e", 1], ["\u6d77", 1], ["\ud55c", 1]] as const) {
      sent(prompt(7_300, after.repeat(7_300)), 8_000);
      expect(readAgain(MODEL, prompt(7_300, " And."), 1).tokens, after).toBe(blocks * BLOCK);
      names++;
    }
  });

  test("tells by a few accents a language whose plain letters make more tokens too", () => {
    for (const [after, blocks] of [["la foret etait deja loin derriere elle ", 3], ["la for\u00eat etait deja loin derriere elle ", 2]] as const) {
      sent(prompt(7_300, after.repeat(190).slice(0, 7_300)), 7_000);
      expect(readAgain(MODEL, prompt(7_300, " And."), 1).tokens, after).toBe(blocks * BLOCK);
      names++;
    }
  });

  test("is no less for words of the same kind on both sides, which a tokenizer counts alike whatever it makes of them", () => {
    for (const kind of ["\u306e", "\u6d77", "7", "\u0436"]) {
      const first = { system: kind.repeat(7_300), messages: [] };
      sent({ system: kind.repeat(10_950), messages: [] }, 9_000);
      // Two thirds of it are shared, less the room left for the rest to be denser.
      expect(readAgain(MODEL, first, 1).tokens, kind).toBe(5 * BLOCK);
    }
  });

  test("is of its own model, of this page, and of a prompt the host has read: not one that only left", () => {
    const first = prompt(10_500);
    const read = leaves(MODEL, first, "turn");
    expect(readAgain(MODEL, first, 1).tokens).toBe(0);
    read();
    // Read, and not counted yet: foreseen from the words, with room for what the count may be.
    expect(readAgain(MODEL, first, 1).tokens).toBe(2 * BLOCK);
    expect(readAgain("another", first, 1).tokens).toBe(0);
    read({ counted: 5_200 });
    expect(readAgain(MODEL, first, 1).tokens).toBe(5 * BLOCK);
    // Asked of one, and served by another: it is that one which has read it.
    read({ by: "another" });
    expect(readAgain(MODEL, first, 1).tokens).toBe(0);
    expect(readAgain("another", first, 1).tokens).toBe(5 * BLOCK);
  });

  test("is none of a prompt sent by a plain call, which the platform takes the whole price of, asked again or not", () => {
    const first = prompt(10_500);
    leaves(MODEL, first, "plain")({ counted: 3_000 });
    expect(readAgain(MODEL, first, 1)).toEqual({ tokens: 0, holds: Infinity });
    // What the host counted of it tells of the others all the same.
    expect(countAhead(MODEL, first, 1)).toBeCloseTo(3_000, 9);
  });

  test("of a prompt the host has not counted is foreseen for a little less than its words make, and for less still when it has counted none", () => {
    // 3,500 tokens by the engine's estimate, whatever the host makes of them.
    for (const [ratio, blocks] of [[0.9, 2], [0.95, 3], [1, 2], [1.01, 3]] as const) {
      const first = prompt(12_250, "", []);
      leaves(MODEL, first, "turn")();
      expect(readAgain(MODEL, first, ratio).tokens, `at ${ratio}`).toBe(blocks * BLOCK);
      names++;
    }
  });

  test("is so for four minutes from when it was sent, whenever the host read it, and less a margin for the page to say so again", async () => {
    const first = prompt(10_500);
    const read = leaves(MODEL, first, "turn");
    await vi.advanceTimersByTimeAsync(MINUTE);
    read({ counted: 3_000 });
    expect(readAgain(MODEL, first, 1)).toEqual({ tokens: 2 * BLOCK, holds: 3 * MINUTE });
    await vi.advanceTimersByTimeAsync(3 * MINUTE - 11 * SECOND);
    expect(readAgain(MODEL, first, 1)).toEqual({ tokens: 2 * BLOCK, holds: 11 * SECOND });
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(readAgain(MODEL, first, 1)).toEqual({ tokens: 0, holds: Infinity });
  });

  test("of two that share as much of it, holds as long as the later one", async () => {
    sent(prompt(10_500, " One."), 3_010);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    sent(prompt(10_500, " Two."), 3_010);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(readAgain(MODEL, prompt(10_500, " One, and two."), 1)).toEqual({ tokens: 2 * BLOCK, holds: 3 * MINUTE });
  });

  test("is nothing any more for a device that slept, whichever of its two clocks stood still, or whose clock was set", async () => {
    for (const how of ["mono", "clock"] as const) {
      const first = prompt(10_500, how);
      sent(first, 3_000);
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      if (how === "mono") host.monoLost += 5 * MINUTE;
      else host.skew -= 5 * MINUTE;
      expect(readAgain(MODEL, first, 1).tokens, how).toBe(0);
    }
    const first = prompt(10_500, "set");
    sent(first, 3_000);
    host.skew += KEPT_MS;
    expect(readAgain(MODEL, first, 1).tokens).toBe(0);
  });

  test("keeps the last few prompts, and no more", () => {
    const first = prompt(10_500, "first");
    sent(first, 3_000);
    for (let i = 0; i < 7; i++) sent({ system: `${i}`, messages: [] });
    expect(readAgain(MODEL, first, 1).tokens).toBe(2 * BLOCK);
    sent({ system: "one more", messages: [] });
    expect(readAgain(MODEL, first, 1).tokens).toBe(0);
  });
});

describe("what the host will count of a prompt", () => {
  const all = (text: string) => ({ system: text, messages: [] });

  test("is what it is taken for until the host has counted one of this page's for the same model", () => {
    const first = all("x".repeat(7_000 + names));
    expect(countAhead("m2", first, 1_234)).toBe(1_234);
    leaves("m2", first, "plain")();
    expect(countAhead("m2", first, 1_234)).toBe(1_234);
    leaves("m2", first, "plain")({ counted: 2_000 });
    expect(countAhead("m2", first, 1_234)).toBeCloseTo(2_000, 9);
    expect(countAhead("m3", first, 1_234)).toBe(1_234);
  });

  test("is as much for each character as of the same kind before, and as much as a tokenizer may make of the others", () => {
    leaves("m4", all("x".repeat(8_000)), "plain")({ counted: 2_000 });
    expect(countAhead("m4", all("y".repeat(4_000)), 0)).toBeCloseTo(1_000, 9);
    expect(countAhead("m4", all("7".repeat(4_000)), 0)).toBeCloseTo(5_000, 9);
    // By the one that tells it best: of numbers too, none of which is counted for more than it was.
    leaves("m4", all("7".repeat(8_000)), "turn")({ counted: 8_000 });
    expect(countAhead("m4", all("7".repeat(4_000)), 0)).toBeCloseTo(4_000, 9);
    expect(countAhead("m4", all("y".repeat(4_000)), 0)).toBeCloseTo(1_000, 9);
  });
});

describe("what a token read again costs, beside one that is read", () => {
  const price = { price_in: 57.47, price_out: 180.08 };
  const usage = (more: Partial<Usage>): Usage => ({ ...NO_USAGE, input: 3_447, output: 9, cached: 2_048, credits: 0.0943, ...more });

  test("is told by what a reply took of which a part was read again", () => {
    // As the platform took on 2 January 2027: 6.0 Energy a million, for 57.47.
    expect(againLesson(usage({}), price, 2_048).again_share).toBeCloseTo(0.1, 1);
    expect(againLesson(usage({ credits: ((3_447 - 2_048) * 57.47 + 2_048 * 6 + 9 * 180.08) / 1e6 }), price, 0).again_share).toBeCloseTo(6 / 57.47, 6);
    // A host that counts a cache and takes as much for it, its last digit rounded.
    expect(againLesson(usage({ credits: 0.1998 }), price, 2_048)).toEqual({ again_share: 1 });
  });

  test("is all of it where a prompt that should have been read again was not, or where the host says nothing of any cache", () => {
    for (const cached of [0, null]) {
      expect(againLesson(usage({ cached }), price, 2_048)).toEqual({ again_share: 1 });
      // Nothing was expected to be.
      expect(againLesson(usage({ cached }), price, 0)).toEqual({});
    }
  });

  test("is not told by an amount that no price of it makes, or that nobody said", () => {
    for (const more of [{ credits: null }, { credits: 0.9 }, { credits: 0.001 }, { input: null }, { output: null }]) {
      expect(againLesson(usage(more), price, 2_048), JSON.stringify(more)).toEqual({});
    }
    expect(againLesson(usage({}), null, 2_048)).toEqual({});
  });

  test("is not told by a model that thought, whose thinking may be at a price of its own, and whose miss is one all the same", () => {
    expect(againLesson(usage({ reasoning: 40 }), price, 2_048)).toEqual({});
    expect(againLesson(usage({ reasoning: 40, cached: 0 }), price, 2_048)).toEqual({ again_share: 1 });
  });

  test("is as the platform took for our model until one says otherwise, and as much as any for a model nothing is known of", () => {
    expect(againShare(null, "qwen3.8-flash")).toBeCloseTo(6 / 57.47, 9);
    expect(againShare({}, "maker/qwen3.8-flash")).toBeCloseTo(6 / 57.47, 9);
    expect(againShare({ again_share: 1 }, "qwen3.8-flash")).toBe(1);
    expect(againShare({ again_share: 0.25 }, "maker/other")).toBe(0.25);
    for (const row of [null, {}, { again_share: -1 }, { again_share: NaN }]) expect(againShare(row, "maker/other")).toBe(1);
    expect(priceWith({ price_in: 200, price_out: 300 }, { again_share: 0.25 }, "maker/other")).toEqual({ price_in: 200, price_out: 300, price_again: 50 });
  });
});
