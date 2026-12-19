import { BUILT_IN } from "@/engine";
import { I18nProvider } from "@/i18n/I18nProvider";
import type { Ai, ProbeModel, WayFields } from "@/types";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { CostLine, RowCostLine } from "./CostLine";

const balanced = BUILT_IN.balanced as WayFields;

/** Brume 12B on OpenRouter: 32,768 read at once, 0.20 / 0.60, nothing measured yet: 0.2814 for 100
 *  messages under balanced (lib/estimate.test.ts). */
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
    price: { read_in: 0.2, read_out: 0.6, own_in: null, own_out: null, varies: false, paid: null },
    free: false,
    per100: null,
    speed: null,
    reply_cap: { mode: "auto", tokens: null },
    margin: 1966,
    token_ratio: null,
    reply_tokens: { short: null, medium: null, long: null },
    reply_cached: { short: null, medium: null, long: null },
    cache_silent: { short: false, medium: false, long: false },
    thinking_allowance: 3072,
    thinking_measured: false,
    thinking_tokens: null,
    anthropic: false,
    ...over,
  } as Ai;
}

const paying = (ratio: number, over: Partial<Ai> = {}) => {
  const ai = brume(over);
  return { ...ai, price: { ...ai.price, paid: { ratio, n: 6, read: ratio, written: ratio } } };
};

const row: ProbeModel = {
  id: "brume/12b", name: "Brume 12B", vendor: null, created: null,
  context: { served: 32_768, configured: null, max: null }, max_output: null,
  price: { input: 0.2, output: 0.6, varies: false, cache_read: null, cache_write: null }, reasons: false,
};

/** The words drawn, a line for each piece of text. */
const words = (element: ReactElement) =>
  renderToStaticMarkup(createElement(I18nProvider, { initialLocale: "en", children: element }))
    .replace(/&#x27;/g, "'").replace(/<[^>]+>/g, "\n").replace(/\n+/g, "\n").trim();

describe("the cost under an ai's line", () => {
  test("replies charged three times the price: the estimate tripled, and the sentence that says why", () => {
    expect(words(createElement(CostLine, { ai: paying(3), way: balanced }))).toBe([
      "≈ $0.84 per 100 messages",
      "Your last 6 replies cost 3 times this price: \u2068OpenRouter\u2069 had a dearer host answer. The estimates take it into account.",
    ].join("\n"));
  });

  test("most of it read again from the cache: the estimate under what it was, and the sentence that says why, under the price paid's", () => {
    // 12,720 read, half the 1,700 of the card at 0.02 and the rest at 0.20, and 400 written at 0.60.
    const ai = brume({ reply_cached: { short: null, medium: 0.5, long: null } });
    const cached = { ...ai, price: { ...ai.price, read_cache: 0.02 } };
    const sentence = "As long as the AI rereads the whole story, about 50% of what it rereads is charged less, going by your last medium replies. The estimates take it into account.";
    expect(words(createElement(CostLine, { ai: cached, way: balanced }))).toBe(`≈ $0.26 per 100 messages\n${sentence}`);
    const paid = { ...cached, price: { ...cached.price, paid: { ratio: 3, n: 6, read: 3, written: 3 } } };
    expect(words(createElement(CostLine, { ai: paid, way: balanced })).split("\n").slice(1)).toEqual([
      "Your last 6 replies cost 3 times this price: \u2068OpenRouter\u2069 had a dearer host answer. The estimates take it into account.",
      sentence,
    ]);
    // Its line measured, the sentence still: the estimates of its other ways count it.
    const measured = { ...cached, per100: { cost: 1.2, n: 40, typed: false } };
    expect(words(createElement(CostLine, { ai: measured, way: balanced })).split("\n").at(-1)).toBe(sentence);
    // Under a way whose estimate counts none, the estimate alone.
    expect(words(createElement(CostLine, { ai: cached, way: BUILT_IN.light as WayFields }))).not.toContain(sentence);
  });

  test("within 15 % of the price: the estimate alone", () => {
    expect(words(createElement(CostLine, { ai: paying(1.1), way: balanced }))).toBe("≈ $0.31 per 100 messages");
  });
});

describe("a row of a service's list", () => {
  test("is a model never played, at the price it lists", () => {
    expect(words(createElement(RowCostLine, { row, ai: null, family: "openrouter", way: balanced }))).toBe("≈ $0.28 per 100 messages");
  });

  test("already among the ais, is read as that ai: what it is paid, and its measured figure", () => {
    expect(words(createElement(RowCostLine, { row, ai: paying(3), family: "openrouter", way: balanced })))
      .toContain("≈ $0.84 per 100 messages");
    const measured = paying(3, { per100: { cost: 1.2, n: 40, typed: false } });
    expect(words(createElement(RowCostLine, { row, ai: measured, family: "openrouter", way: balanced })))
      .toContain("$1.20 per 100 messages, from your last 40 replies");
  });
});
