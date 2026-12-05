import { describe, expect, test } from "vitest";
import { BUILT_IN } from "@/engine";
import { translate } from "@/i18n/translate";
import type { Ai, ProbeModel } from "@/types";
import {
  REPLY_GUESS, cheapestKey, estimateOf, estimateOfSent, estimateText, lengthGuessed, pages, readerOfAi, readerOfRow, readingOf,
  replyTokensOf,
} from "./estimate";

const en = (key: string, vars?: Record<string, string | number>) => translate("en", key, vars);
const fr = (key: string, vars?: Record<string, string | number>) => translate("fr", key, vars);

const balanced = BUILT_IN.balanced;

/** Brume 12B as the mockup has it: 32,768 tokens read at once, 0.20 / 0.60 read from the
 *  service, it does not reason, its ceiling left to Evermind, and nothing measured yet. */
function brume(over: Partial<Ai> = {}): Ai {
  return {
    id: "m1",
    service: {
      id: "s1", name: "OpenRouter", family: "openrouter", local: false, loopback: false,
      provider: "openai-compatible", base_url: "https://openrouter.ai/api/v1", api_key_set: true, api_key_hint: "4f2a",
    },
    model: "brume/12b",
    name: "Brume 12B",
    is_default: true,
    context: { own: null, read: 32_768, read_kind: "served", used: 32_768, source: "read" },
    output_read: null,
    reasons: false,
    price: { read_in: 0.2, read_out: 0.6, own_in: null, own_out: null, varies: false },
    free: false,
    per100: null,
    limits_read_at: null,
    reply_cap: { mode: "auto", tokens: null },
    temperature: null,
    top_p: null,
    frequency_penalty: null,
    presence_penalty: null,
    migrated: false,
    notices: [],
    // max(200, 6 % of 32,768): nothing measured yet.
    margin: 1966,
    token_ratio: null,
    reply_tokens: { short: null, medium: null, long: null },
    thinking_allowance: 3072,
    thinking_measured: false,
    thinking_tokens: null,
    usage_seen: null,
    anthropic: false,
    conversation_count: 0,
    speed: null,
    created_at: "2026-11-01T10:00:00Z",
    updated_at: "2026-11-01T10:00:00Z",
    ...over,
  };
}

/** The testers' DeepSeek: 0.051 read and 0.567 written the million, 1 M read at once, nothing
 *  measured yet (a margin of 6 %). */
const deepseek = (over: Partial<Ai> = {}) => brume({
  name: "DeepSeek",
  context: { own: null, read: 1_048_576, read_kind: "served", used: 1_048_576, source: "read" },
  margin: 62_914,
  price: { read_in: 0.051, read_out: 0.567, own_in: null, own_out: null, varies: false },
  ...over,
});

/** Its last replies cost `ratio` times what its price makes of them. */
const paying = (ratio: number, over: Partial<Ai> = {}) => {
  const ai = brume(over);
  return { ...ai, price: { ...ai.price, paid: { ratio, n: 10 } } };
};

function row(over: Partial<ProbeModel> = {}): ProbeModel {
  return {
    id: "vendor/model",
    name: "Model",
    vendor: null,
    created: null,
    context: { served: 32_768, configured: null, max: null },
    max_output: null,
    price: { input: 0.2, output: 0.6, varies: false, cache_read: null, cache_write: null },
    reasons: false,
    ...over,
  };
}

describe("what an ai reads of the reference story, and what 100 messages cost", () => {
  test("balanced on brume 12b is the mockup's figure", () => {
    const reading = readingOf(readerOfAi(brume()), balanced);
    // The reply's room: balanced keeps 1,024, which an auto ceiling keeps as it is.
    // budget = 32,768 - 1,024 - 1,966 = 29,778, at a ratio of 1.
    expect(reading.budget).toBe(29_778);
    // The reminders at that budget: facts max(700, 12 % = 3,573) capped at 2,000, lorebook 800,
    // passages 1,500.
    expect(reading.parts.reminders).toBe(4_300);
    // 1,700 for the card, the reminders, 24 messages of 280: 12,720, under the budget.
    expect(reading.used).toBe(12_720);
    expect(reading.parts).toEqual({ card: 1_700, reminders: 4_300, history: 6_720, room: 1_024 });
    // (29,778 - 1,700 - 4,300) / 280 = 84, at most the 24 the way asks for.
    expect(reading.reread).toBe(24);
    expect(reading.asked).toBe(24);
    expect(reading.full).toBe(false);
    // 12,720 / 500 = 25.4 pages.
    expect(reading.pages).toBe(25);

    // A message: 12,720 read at 0.20, 400 written at 0.60 (balanced's medium reply), per million:
    // 2,544 + 240 = 2,784, so 0.2784 for 100 messages.
    const estimate = estimateOf(readerOfAi(brume()), balanced);
    expect(estimate.kind).toBe("amount");
    if (estimate.kind !== "amount") return;
    expect(estimate.per100).toBeCloseTo(0.2784, 10);
    expect(estimate.fuller).toBeNull();
    expect(estimateText(estimate, "en", en)).toBe("≈ $0.28 per 100 messages");
    expect(estimateText(estimate, "fr", fr)).toBe("≈ 0,28 $ les 100 messages");
  });

  test("a model that reasons and has not answered yet gives a floor and a fuller figure", () => {
    const ai = brume({ reasons: true });
    // Its thinking comes out of the reply's room: 1,024 + 3,072 kept, so the budget is 26,706,
    // still above the 12,720 the story takes.
    expect(readingOf(readerOfAi(ai), balanced).budget).toBe(26_706);
    const estimate = estimateOf(readerOfAi(ai), balanced);
    if (estimate.kind !== "amount") throw new Error(estimate.kind);
    expect(estimate.per100).toBeCloseTo(0.2784, 10);
    // 3,072 tokens of thinking at 0.60: 0.18432 more for 100 messages.
    expect(estimate.fuller).toBeCloseTo(0.46272, 10);
    expect(estimateText(estimate, "en", en)).toBe("at least $0.28 per 100 messages (≈ $0.46 with its thinking)");
  });

  test("a measured reply length replaces the guess", () => {
    const ai = brume({ reasons: true, thinking_measured: true, reply_tokens: { short: null, medium: 300, long: null } });
    const estimate = estimateOf(readerOfAi(ai), balanced);
    if (estimate.kind !== "amount") throw new Error(estimate.kind);
    // 12,720 at 0.20 and 300 at 0.60: 2,724 a message. Its thinking is in what was measured.
    expect(estimate.per100).toBeCloseTo(0.2724, 10);
    expect(estimate.fuller).toBeNull();
  });

  test("maximum fills the budget", () => {
    const reading = readingOf(readerOfAi(brume()), BUILT_IN.maximum);
    // 32,768 - 2,048 - 1,966.
    expect(reading.budget).toBe(28_754);
    expect(reading.used).toBe(reading.budget);
    expect(reading.asked).toBeNull();
    expect(reading.full).toBe(true);
    // Facts 3,450, lorebook 1,600, passages 2,875: (28,754 - 1,700 - 7,925) / 280.
    expect(reading.reread).toBe(68);
  });

  test("a small window is full and says how many it rereads", () => {
    const ai = brume({ context: { own: null, read: 8_192, read_kind: "served", used: 8_192, source: "read" }, margin: 491 });
    const reading = readingOf(readerOfAi(ai), BUILT_IN.immersive);
    // 8,192 - 2,048 - 491 = 5,653; reminders 700 + 339 + 565; (5,653 - 1,700 - 1,604) / 280 = 8.
    expect(reading.budget).toBe(5_653);
    expect(reading.used).toBe(5_653);
    expect(reading.reread).toBe(8);
    expect(reading.asked).toBe(60);
    expect(reading.full).toBe(true);
  });

  test("a measured ratio counts in the server's tokens", () => {
    const ai = brume({ token_ratio: 1.25, margin: 983 });
    const reading = readingOf(readerOfAi(ai), balanced);
    // (32,768 - 1,024 - 983) / 1.25 = 24,608.8, in the engine's own tokens.
    expect(reading.budget).toBe(24_608);
    expect(reading.used).toBe(12_720);
    expect(reading.parts).toEqual({ card: 2_125, reminders: 5_375, history: 8_400, room: 1_024 });
    // 15,900 of the server's tokens.
    expect(reading.pages).toBe(32);
    const estimate = estimateOf(readerOfAi(ai), balanced);
    if (estimate.kind !== "amount") throw new Error(estimate.kind);
    // 15,900 at 0.20 and 400 at 0.60.
    expect(estimate.per100).toBeCloseTo(0.342, 10);
  });

  test("free, no price, a price that varies", () => {
    const free = estimateOf(readerOfAi(brume({ free: true })), balanced);
    expect(free).toEqual({ kind: "free" });
    expect(estimateText(free, "en", en)).toBe(en("ai.free"));
    const none = estimateOf(readerOfAi(brume({ price: { read_in: null, read_out: 0.6, own_in: null, own_out: null, varies: false } })), balanced);
    expect(none).toEqual({ kind: "none" });
    expect(estimateText(none, "en", en)).toBe(en("ai.priceNone"));
    const varies = estimateOf(readerOfAi(brume({ price: { read_in: null, read_out: null, own_in: null, own_out: null, varies: true } })), balanced);
    expect(varies).toEqual({ kind: "varies" });
    expect(estimateText(varies, "en", en)).toBe(en("ai.priceVaries"));
    // Read as nothing and nothing, as the price line says it.
    const zero = brume({ price: { read_in: 0, read_out: 0, own_in: null, own_out: null, varies: false } });
    expect(estimateOf(readerOfAi(zero), balanced)).toEqual({ kind: "free" });
  });

  test("under a cent, less than a cent", () => {
    const cheap = brume({ price: { read_in: 0.0001, read_out: 0.0001, own_in: null, own_out: null, varies: false } });
    const estimate = estimateOf(readerOfAi(cheap), balanced);
    expect(estimateText(estimate, "en", en)).toBe("less than $0.01 per 100 messages");
  });

  test("at least under a cent, with its thinking above", () => {
    const cheap = brume({ reasons: true, price: { read_in: 0.001, read_out: 0.1, own_in: null, own_out: null, varies: false } });
    const estimate = estimateOf(readerOfAi(cheap), balanced);
    if (estimate.kind !== "amount") throw new Error(estimate.kind);
    // 12,720 at 0.001 and 400 at 0.1: 52.72 a message, 0.005272 for 100; its 3,072 of thinking
    // at 0.1 add 0.03072, so 0.035992 with them: over a cent, both figures are said.
    expect(estimate.per100).toBeCloseTo(0.005272, 10);
    expect(estimate.fuller).toBeCloseTo(0.035992, 10);
    expect(estimateText(estimate, "en", en)).toBe("at least $0.0053 per 100 messages (≈ $0.036 with its thinking)");
  });

  test("an anthropic ai keeps what anthropic is sent", () => {
    const anthropic = (over: Partial<Ai>) => brume({
      service: { ...brume().service, family: "anthropic", provider: "anthropic" },
      anthropic: true,
      ...over,
    });
    // Balanced's 1,024 is raised to Anthropic's floor: 32,768 - 4,096 - 1,966.
    const balancedRead = readingOf(readerOfAi(anthropic({})), balanced);
    expect(balancedRead.budget).toBe(26_706);
    expect(balancedRead.parts.room).toBe(4_096);
    // A room left open: 4,096 is sent and kept, where another AI of 8,192 would keep a quarter,
    // 2,048. 8,192 - 4,096 - 491 = 3,605.
    const small = { context: { own: null, read: 8_192, read_kind: "served" as const, used: 8_192, source: "read" as const }, margin: 491 };
    const open = { ...balanced, reply_room: null };
    expect(readingOf(readerOfAi(anthropic(small)), open).budget).toBe(3_605);
    expect(readingOf(readerOfAi(brume(small)), open).budget).toBe(5_653);
  });

  test("a measured thinking keeps its own room", () => {
    const ai = brume({ reasons: true, thinking_measured: true, thinking_allowance: 1_500, margin: 983 });
    const reading = readingOf(readerOfAi(ai), balanced);
    // 1,024 for the reply and the 1,500 it was measured to think: 32,768 - 2,524 - 983.
    expect(reading.parts.room).toBe(2_524);
    expect(reading.budget).toBe(29_261);
  });

  test("a window under what the card and the reminders take rereads nothing", () => {
    const window = (used: number) => brume({ context: { own: null, read: used, read_kind: "served", used, source: "read" }, margin: 200 });
    const reading = readingOf(readerOfAi(window(2_048)), BUILT_IN.immersive);
    // Immersive's room, at most half the window: 1,024. 2,048 - 1,024 - 200 = 824; the reminders
    // at 824: facts 700, lorebook 6 % = 49, passages 10 % = 82, 831 in all, over what is left.
    expect(reading.budget).toBe(824);
    expect(reading.reread).toBe(0);
    expect(reading.used).toBe(824);
    // The card takes all there is; the reminders and the story, nothing.
    expect(reading.parts).toEqual({ card: 824, reminders: 0, history: 0, room: 1_024 });
    expect(reading.full).toBe(true);
    // 824 tokens: a page and a half.
    expect(reading.pages).toBe(1.5);
    // 1,024 - 512 - 200 = 312: the engine still gives a prompt its floor.
    const tiny = readingOf(readerOfAi(window(1_024)), BUILT_IN.immersive);
    expect(tiny.budget).toBe(512);
    expect(tiny.parts).toEqual({ card: 512, reminders: 0, history: 0, room: 512 });
  });

  test("an ai whose replies cost three times its price is estimated at three times", () => {
    const estimate = estimateOf(readerOfAi(paying(3)), balanced);
    if (estimate.kind !== "amount") throw new Error(estimate.kind);
    // 0.2784 for 100 messages at the price shown, three times that as they are paid.
    expect(estimate.per100).toBeCloseTo(0.8352, 10);
    expect(estimateText(estimate, "en", en)).toBe("≈ $0.84 per 100 messages");
    // With its thinking too, for a model that reasons and has not answered yet.
    const thinking = estimateOf(readerOfAi(paying(3, { reasons: true })), balanced);
    if (thinking.kind !== "amount") throw new Error(thinking.kind);
    expect(thinking.per100).toBeCloseTo(0.8352, 10);
    expect(thinking.fuller).toBeCloseTo(0.46272 * 3, 10);
    // Less than its price, less than the price shown.
    const less = estimateOf(readerOfAi(paying(0.5)), balanced);
    if (less.kind !== "amount") throw new Error(less.kind);
    expect(less.per100).toBeCloseTo(0.1392, 10);
  });

  test("the price shown is the price used", () => {
    const typed = brume({ price: { read_in: 0.2, read_out: 0.6, own_in: 1, own_out: 2, varies: false } });
    const estimate = estimateOf(readerOfAi(typed), balanced);
    if (estimate.kind !== "amount") throw new Error(estimate.kind);
    // 12,720 at 1 and 400 at 2: 13,520 a message.
    expect(estimate.per100).toBeCloseTo(1.352, 10);
    expect(estimateText(estimate, "en", en)).toBe("≈ $1.40 per 100 messages");
  });
});

describe("a way that rereads all, priced where no conversation is", () => {
  test("is said as a ceiling, its thinking in, never as a floor", () => {
    const estimate = estimateOf(readerOfAi(deepseek({ reasons: true })), BUILT_IN.maximum);
    if (estimate.kind !== "amount") throw new Error(estimate.kind);
    // All it reads: 1,048,576 - (2,048 + 3,072 of thinking) - 62,914 = 980,542 at 0.051, and a long
    // reply's 850 at 0.567, 50,489.592 a message; its thinking, 3,072 at 0.567, adds 1,741.824.
    expect(estimate.per100).toBeCloseTo(5.0489592, 10);
    expect(estimate.fuller).toBeCloseTo(5.2231416, 10);
    expect(estimateText(estimate, "en", en)).toBe("up to $5.20 per 100 messages");
    expect(estimateText(estimate, "fr", fr)).toMatch(/^jusqu'à 5,20\s\$ les 100 messages$/u);
    expect(estimateText(estimate, "en", en)).not.toContain("at least");
    expect(estimateText(estimate, "fr", fr)).not.toContain("au moins");
  });

  test("with nothing to think, up to what it reads at most", () => {
    const estimate = estimateOf(readerOfAi(deepseek()), BUILT_IN.maximum);
    // 1,048,576 - 2,048 - 62,914 = 983,614 at 0.051, and 850 at 0.567: 50,646.264 a message.
    expect(estimate).toMatchObject({ kind: "amount", fuller: null, ceiling: true });
    if (estimate.kind !== "amount") return;
    expect(estimate.per100).toBeCloseTo(5.0646264, 10);
    expect(estimateText(estimate, "en", en)).toBe("up to $5.10 per 100 messages");
  });

  test("a way that rereads a number of messages keeps its estimate", () => {
    const estimate = estimateOf(readerOfAi(deepseek({ reasons: true })), BUILT_IN.immersive);
    expect(estimate).toMatchObject({ kind: "amount", ceiling: false });
    expect(estimateText(estimate, "en", en)).toMatch(/^at least \$\S+ per 100 messages \(≈ \$\S+ with its thinking\)$/);
  });
});

describe("what a way would send now, in a conversation", () => {
  test("is what the server counts for it at the input's price, and a reply of its length at the output's", () => {
    const estimate = estimateOfSent(readerOfAi(brume()), balanced, 3_000);
    // 3,000 at 0.20 and a medium reply's 400 at 0.60: 840 a message.
    expect(estimate).toEqual({ kind: "amount", per100: expect.closeTo(0.084, 10), fuller: null, ceiling: false });
    expect(estimateText(estimate, "en", en)).toBe("≈ $0.084 per 100 messages");
  });

  test("never a ceiling, even for a way that rereads all", () => {
    const estimate = estimateOfSent(readerOfAi(deepseek()), BUILT_IN.maximum, 21_000);
    expect(estimate).toMatchObject({ kind: "amount", ceiling: false });
    // 21,000 at 0.051 and 850 at 0.567: 1,552.95 a message.
    if (estimate.kind === "amount") expect(estimate.per100).toBeCloseTo(0.155295, 10);
    expect(estimateText(estimate, "en", en)).toBe("≈ $0.16 per 100 messages");
  });

  test("with what its replies were charged, a length measured, and its thinking until it is", () => {
    const paid = estimateOfSent(readerOfAi(paying(3)), balanced, 3_000);
    if (paid.kind !== "amount") throw new Error(paid.kind);
    expect(paid.per100).toBeCloseTo(0.252, 10);
    // A medium reply measured at 420, a long one never: 420 × 850 / 400 at 0.60.
    const measured = brume({ reply_tokens: { short: null, medium: 420, long: null } });
    const long = estimateOfSent(readerOfAi(measured), { ...balanced, reply_length: "long" }, 3_000);
    if (long.kind !== "amount") throw new Error(long.kind);
    expect(long.per100).toBeCloseTo((3_000 * 0.2 + ((420 * 850) / 400) * 0.6) / 10_000, 10);
    const thinking = estimateOfSent(readerOfAi(brume({ reasons: true })), balanced, 3_000);
    if (thinking.kind !== "amount") throw new Error(thinking.kind);
    // 3,072 of thinking at 0.60 adds 0.18432 for 100 messages.
    expect(thinking.fuller).toBeCloseTo(0.26832, 10);
  });

  test("free, no price and a price that varies, as everywhere", () => {
    expect(estimateOfSent(readerOfAi(brume({ free: true })), balanced, 3_000)).toEqual({ kind: "free" });
    const none = brume({ price: { read_in: null, read_out: 0.6, own_in: null, own_out: null, varies: false } });
    expect(estimateOfSent(readerOfAi(none), balanced, 3_000)).toEqual({ kind: "none" });
  });
});

describe("the length of a reply", () => {
  test("is guessed as what a model writes when asked for at most 100, 250 and 500 words", () => {
    expect(REPLY_GUESS).toEqual({ short: 110, medium: 400, long: 850 });
    const reader = readerOfAi(brume());
    for (const length of ["short", "medium", "long"] as const) expect(replyTokensOf(reader, length)).toBe(REPLY_GUESS[length]);
    expect(lengthGuessed(reader)).toBe(true);
  });

  test("never measured, is the nearest one measured, scaled as the guesses are", () => {
    const reader = readerOfAi(brume({ reply_tokens: { short: null, medium: 420, long: null } }));
    expect(replyTokensOf(reader, "medium")).toBe(420);
    expect(replyTokensOf(reader, "long")).toBe((420 * 850) / 400);
    expect(replyTokensOf(reader, "short")).toBe((420 * 110) / 400);
    expect(lengthGuessed(reader)).toBe(false);
  });

  test("between two measured, scaled from the shorter one", () => {
    const reader = readerOfAi(brume({ reply_tokens: { short: 100, medium: null, long: 2_000 } }));
    expect(replyTokensOf(reader, "medium")).toBe((100 * 400) / 110);
  });

  test("never measured, is never under a shorter one measured", () => {
    const reader = readerOfAi(brume({ reply_tokens: { short: 500, medium: 200, long: null } }));
    // 200 × 850 / 400 is 425, under the 500 its short replies took.
    expect(replyTokensOf(reader, "long")).toBe(500);
  });

  test("never measured, is never over a longer one measured", () => {
    const reader = readerOfAi(brume({ reply_tokens: { short: 800, medium: null, long: 1_500 } }));
    // 800 × 400 / 110 is 2,909, over the 1,500 its long replies took.
    expect(replyTokensOf(reader, "medium")).toBe(1_500);
  });

  test("of a model that reasons, scales what it writes and keeps what it thinks", () => {
    // 1,900 counted a medium reply, 1,500 of them thinking: 400 written, as a medium reply's guess.
    const reader = readerOfAi(brume({
      reasons: true, thinking_measured: true, thinking_tokens: 1_500, reply_tokens: { short: null, medium: 1_900, long: null },
    }));
    expect(replyTokensOf(reader, "medium")).toBe(1_900);
    // 400 × 110 / 400 written, and the same 1,500 thought.
    expect(replyTokensOf(reader, "short")).toBe(1_610);
    expect(replyTokensOf(reader, "long")).toBe(2_350);
    // Its first short reply, 1,650 counted, moves a light way's figure by what it wrote, no more.
    const after = readerOfAi(brume({
      reasons: true, thinking_measured: true, thinking_tokens: 1_500, reply_tokens: { short: 1_650, medium: 1_900, long: null },
    }));
    const before = estimateOfSent(reader, BUILT_IN.light, 1_250);
    const then = estimateOfSent(after, BUILT_IN.light, 1_250);
    if (before.kind !== "amount" || then.kind !== "amount") throw new Error("no amount");
    expect(then.per100 / before.per100).toBeLessThan(1.05);
  });

  test("of a model that reasons and measured only its thinking, is the guess and what it thinks", () => {
    const reader = readerOfAi(brume({ reasons: true, thinking_measured: true, thinking_tokens: 1_500 }));
    expect(replyTokensOf(reader, "medium")).toBe(400 + 1_500);
    // Its thinking is in the figure, not left out as a fuller one beside it.
    const estimate = estimateOf(reader, balanced);
    if (estimate.kind !== "amount") throw new Error(estimate.kind);
    expect(estimate.per100).toBeCloseTo((12_720 * 0.2 + 1_900 * 0.6) / 10_000, 10);
    expect(estimate.fuller).toBeNull();
  });

  test("a thinking measured over what a length took writes nothing of it, and still thinks", () => {
    const reader = readerOfAi(brume({
      reasons: true, thinking_measured: true, thinking_tokens: 1_500, reply_tokens: { short: 1_200, medium: null, long: null },
    }));
    expect(replyTokensOf(reader, "medium")).toBe(1_500);
  });

  test("measured or not, a longer length is never under a shorter one", () => {
    const at = { short: 800, medium: 1_900, long: 2_600 } as const;
    const lengths = ["short", "medium", "long"] as const;
    for (const thinking of [null, 700, 1_500]) {
      for (let mask = 0; mask < 8; mask++) {
        const reply_tokens = { short: null, medium: null, long: null } as Record<(typeof lengths)[number], number | null>;
        lengths.forEach((length, i) => { if (mask & (1 << i)) reply_tokens[length] = at[length]; });
        const reader = readerOfAi(brume({ reasons: true, thinking_measured: thinking !== null, thinking_tokens: thinking, reply_tokens }));
        const [short, medium, long] = lengths.map((length) => replyTokensOf(reader, length));
        expect(short, `${mask} ${thinking}`).toBeLessThanOrEqual(medium);
        expect(medium, `${mask} ${thinking}`).toBeLessThanOrEqual(long);
      }
    }
  });

  test("in a conversation, balanced is never priced over immersive for what both would send", () => {
    const ai = readerOfAi(brume({ reasons: true, thinking_measured: true, reply_tokens: { short: 800, medium: null, long: 1_500 } }));
    for (const sent of [1_250, 21_000]) {
      const medium = estimateOfSent(ai, balanced, sent);
      const long = estimateOfSent(ai, BUILT_IN.immersive, sent);
      if (medium.kind !== "amount" || long.kind !== "amount") throw new Error("no amount");
      expect(medium.per100).toBeLessThanOrEqual(long.per100);
    }
  });

  test("a long reply never measured never costs less than a medium one measured", () => {
    const ai = readerOfAi(brume({ reply_tokens: { short: null, medium: 1_500, long: null } }));
    const medium = estimateOf(ai, balanced);
    const long = estimateOf(ai, { ...balanced, reply_length: "long" });
    if (medium.kind !== "amount" || long.kind !== "amount") throw new Error("no amount");
    // The same 12,720 read; 1,500 × 850 / 400 = 3,187.5 written at 0.60, against 1,500.
    expect(long.per100).toBeCloseTo((12_720 * 0.2 + 3_187.5 * 0.6) / 10_000, 10);
    expect(long.per100).toBeGreaterThan(medium.per100);
  });
});

describe("pages", () => {
  test("under ten, to the half page, so that twenty tokens apart read alike", () => {
    expect(pages(1_740)).toBe(3.5);
    expect(pages(1_760)).toBe(3.5);
    expect(pages(750)).toBe(1.5);
    expect(pages(4_740)).toBe(9.5);
    expect(pages(4_900)).toBe(10);
    // From ten, whole; from a hundred, to the ten; never under one.
    expect(pages(12_720)).toBe(25);
    expect(pages(16_384)).toBe(33);
    expect(pages(1_048_576)).toBe(2_100);
    expect(pages(200)).toBe(1);
  });
});

describe("a model not added yet", () => {
  test("reads what its line says, and is counted as nothing measured", () => {
    expect(readingOf(readerOfRow(row(), "openrouter"), balanced).budget).toBe(29_778);
    // Nothing said of its size: what Evermind assumes, 16,384, with a margin of 983.
    const untold = row({ context: { served: null, configured: null, max: null } });
    expect(readingOf(readerOfRow(untold, "openrouter"), balanced).budget).toBe(16_384 - 1_024 - 983);
    const most = row({ context: { served: null, configured: null, max: 8_192 } });
    expect(readingOf(readerOfRow(most, "openrouter"), balanced).budget).toBe(8_192 - 1_024 - 491);
    // A size set on the server comes before the most the model can read: 12,000, a margin of 720.
    const configured = row({ context: { served: null, configured: 12_000, max: 32_768 } });
    expect(readingOf(readerOfRow(configured, "openrouter"), balanced).budget).toBe(12_000 - 1_024 - 720);
  });

  test("a row keeps no more than it writes, and anthropic's floor", () => {
    // It writes 600 at most: 600 kept of balanced's 1,024. 32,768 - 600 - 1,966.
    const short = readingOf(readerOfRow(row({ max_output: 600 }), "openrouter"), balanced);
    expect(short.parts.room).toBe(600);
    expect(short.budget).toBe(30_202);
    // On Anthropic, 4,096: 32,768 - 4,096 - 1,966.
    const anthropic = readingOf(readerOfRow(row(), "anthropic"), balanced);
    expect(anthropic.parts.room).toBe(4_096);
    expect(anthropic.budget).toBe(26_706);
  });

  test("cheapest weighs each row under the way it is given", () => {
    // Under balanced, both read the same 12,720: the cheaper to read comes first.
    const wide = row({ id: "wide", context: { served: 131_072, configured: null, max: null } });
    const dear = row({ id: "dear", price: { input: 0.3, output: 0.6, varies: false, cache_read: null, cache_write: null } });
    expect(cheapestKey(wide, "openrouter", balanced)).toBeCloseTo(0.2784, 10);
    expect(cheapestKey(dear, "openrouter", balanced)).toBeCloseTo(0.4056, 10);
    // Under maximum, each fills its budget: 131,072 - 2,048 - 7,864 = 121,160 at 0.20 and 850
    // at 0.60 is 2.4742; 32,768 - 2,048 - 1,966 = 28,754 at 0.30 and 850 at 0.60 is 0.91362.
    expect(cheapestKey(wide, "openrouter", BUILT_IN.maximum)).toBeCloseTo(2.4742, 10);
    expect(cheapestKey(dear, "openrouter", BUILT_IN.maximum)).toBeCloseTo(0.91362, 10);
  });

  test("a row already among the ais is ranked as that ai: measured, else with what it is paid", () => {
    const listed = row({ id: "brume/12b" });
    // Its line in the list says 0.2784, as a model never played.
    expect(cheapestKey(listed, "openrouter", balanced)).toBeCloseTo(0.2784, 10);
    // Its replies cost three times its price: three times.
    expect(cheapestKey(listed, "openrouter", balanced, paying(3))).toBeCloseTo(0.8352, 10);
    // A hundred of them measured: that figure, whatever the price says.
    const measured = paying(3, { per100: { cost: 1.25, n: 40, typed: false } });
    expect(cheapestKey(listed, "openrouter", balanced, measured)).toBe(1.25);
    // A free one is free, however it was measured.
    expect(cheapestKey(listed, "openrouter", balanced, brume({ free: true, per100: { cost: 0, n: 40, typed: false } }))).toBe(0);
  });

  test("cheapest ranks a thinking row on its fuller figure", () => {
    const thinking = row({ reasons: true });
    // Dearer to read, but it does not think: 0.4056 against 0.2784 at least, 0.4627 with thinking.
    const plain = row({ price: { input: 0.3, output: 0.6, varies: false, cache_read: null, cache_write: null } });
    const thinkingKey = cheapestKey(thinking, "openrouter", balanced) as number;
    const plainKey = cheapestKey(plain, "openrouter", balanced) as number;
    expect(thinkingKey).toBeCloseTo(0.46272, 10);
    expect(plainKey).toBeCloseTo(0.4056, 10);
    expect(plainKey).toBeLessThan(thinkingKey);
  });
});
