import { BUILT_IN } from "@/engine";
import { I18nProvider } from "@/i18n/I18nProvider";
import type { Ai, Ways } from "@/types";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, test } from "vitest";
import { WaysList } from "./WaysList";

/** The testers' DeepSeek, the default AI: 0.051 read and 0.567 written the million, 1 M read at
 *  once, a model that reasons and has measured nothing yet. */
const deepseek = {
  id: "m1",
  service: {
    id: "s1", name: "OpenRouter", family: "openrouter", local: false, loopback: false,
    provider: "openai-compatible", base_url: "https://openrouter.ai/api/v1", api_key_set: true, api_key_hint: "4f2a",
  },
  model: "deepseek/flash",
  name: "DeepSeek",
  is_default: true,
  context: { own: null, read: 1_048_576, read_kind: "served", used: 1_048_576, source: "read" },
  output_read: null,
  reasons: true,
  price: { read_in: 0.051, read_out: 0.567, own_in: null, own_out: null, varies: false },
  free: false,
  per100: null,
  limits_read_at: null,
  reply_cap: { mode: "auto", tokens: null },
  temperature: null, top_p: null, frequency_penalty: null, presence_penalty: null,
  migrated: false,
  notices: [],
  margin: 62_914,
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
} as Ai;

const ways: Ways = {
  default: "balanced",
  passages_available: false,
  ways: ["light", "balanced", "immersive", "maximum"].map((id) => ({
    id, name: null, built_in: true, overridden: false, conversations: 0, ...BUILT_IN[id],
  })),
};

/** Each way's line as Settings draws it, its tags taken away, by the way's id. */
function lines(ais: Ai[]): Record<string, string> {
  const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(I18nProvider, {
    initialLocale: "en",
    children: createElement(WaysList, { ways, ais }),
  })));
  const found: Record<string, string> = {};
  for (const [, id, inner] of html.matchAll(/href="\/settings\/way\/(\w+)"[^>]*>(.*?)<\/a>/gs)) {
    found[id] = inner.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  }
  return found;
}

describe("settings' list of the ways", () => {
  test("says what maximum costs at most, never at least, and the others their estimate", () => {
    const said = lines([deepseek]);
    // Its thinking in: what it reads at most, a long reply and 3,072 tokens of thinking.
    expect(said.maximum).toMatch(/up to \$5\.20 per 100 messages/);
    expect(said.maximum).not.toContain("at least");
    // The others, of the messages they reread, until a reply has measured its thinking.
    expect(said.balanced).toMatch(/at least \$[\d.]+ per 100 messages \(≈ \$[\d.]+ with its thinking\)/);
    expect(lines([{ ...deepseek, reasons: false }]).balanced).toMatch(/≈ \$[\d.]+ per 100 messages/);
  });
});
