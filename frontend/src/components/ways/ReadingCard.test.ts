import { BUILT_IN } from "@/engine";
import { I18nProvider } from "@/i18n/I18nProvider";
import type { Ai, WayFields } from "@/types";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { ReadingCard } from "./ReadingCard";

/** An AI that tells what it reads at once (32,768), does not reason, its ceiling left to Evermind. */
function ai(over: Partial<Ai> = {}): Ai {
  return {
    id: "m1",
    service: {
      id: "s1", name: "Local", family: "openai-compatible", local: true, loopback: true,
      provider: "openai-compatible", base_url: "http://127.0.0.1:5000/v1", api_key_set: false, api_key_hint: null,
    },
    model: "aube",
    name: "Aube",
    is_default: true,
    context: { own: null, read: 32_768, read_kind: "served", used: 32_768, source: "read" },
    output_read: null,
    reasons: false,
    price: { read_in: null, read_out: null, own_in: null, own_out: null, varies: false },
    free: true,
    per100: null,
    limits_read_at: null,
    reply_cap: { mode: "auto", tokens: null },
    temperature: null, top_p: null, frequency_penalty: null, presence_penalty: null,
    migrated: false,
    notices: [],
    margin: 1966,
    token_ratio: null,
    reply_tokens: { short: null, medium: null, long: null },
    reply_cached: { short: null, medium: null, long: null },
    cache_silent: { short: false, medium: false, long: false },
    thinking_allowance: 3072,
    thinking_measured: false,
    thinking_tokens: null,
    usage_seen: null,
    anthropic: false,
    conversation_count: 0,
    created_at: "2026-11-01T10:00:00Z",
    updated_at: "2026-11-01T10:00:00Z",
    ...over,
  } as Ai;
}

/** The card as Settings draws it, its tags taken away. */
function shown(way: WayFields, ais: Ai[], locale: "en" | "fr" = "en") {
  return renderToStaticMarkup(createElement(I18nProvider, {
    initialLocale: locale,
    children: createElement(ReadingCard, { way, light: BUILT_IN.light as WayFields, ais, hostWindow: null }),
  })).replace(/&#x27;/g, "'").replace(/<[^>]+>/g, "\n");
}

const maximum = BUILT_IN.maximum as WayFields;

describe("what is sent past what the AI reads at once", () => {
  // 900 read at once: the engine's floor of 512 sent, and 450 kept for the reply.
  const small = ai({ context: { own: 900, read: null, read_kind: null, used: 900, source: "own" }, margin: 200 });

  test("is said in place of a full capacity", () => {
    const said = shown(maximum, [small]);
    expect(said).toContain("This AI reads ≈ 2 pages at once: the card and the reminders do not fit there with room for its reply. Choose a lighter way, or an AI that reads more.");
    expect(said).not.toContain("Its reading capacity is full");
  });

  // What is sent alone (≈ 1 page) is under the capacity (≈ 2 pages): only with the reply's room is
  // it over, so a figure of what is sent would read as fitting.
  test("never sets a figure of what is sent beside the capacity it does not fit in", () => {
    expect(shown(maximum, [small])).not.toContain("What is sent");
    expect(shown(maximum, [small], "fr")).toContain("Cette IA lit ≈ 2 pages à la fois : la fiche et les rappels n'y tiennent pas avec la place de sa réponse.");
  });

  test("a capacity full where everything fits says it as before", () => {
    const said = shown(maximum, [ai()]);
    expect(said).toContain("Its reading capacity is full");
    expect(said).not.toContain("What is sent");
  });
});

describe("what 100 messages cost under a way", () => {
  /** Priced 0.20 read and 0.60 written the million. */
  const priced = (over: Partial<Ai> = {}) => ai({
    free: false, price: { read_in: 0.2, read_out: 0.6, own_in: null, own_out: null, varies: false }, ...over,
  });
  const GUESSED = "The length of the replies is assumed until this AI's first replies have measured it.";

  test("for a way that rereads all, is a ceiling, and of a story that fills all the AI reads at once", () => {
    const said = shown(maximum, [priced({ reasons: true })]);
    expect(said).toMatch(/up to \$[\d.]+ per 100 messages/);
    expect(said).not.toContain("at least");
    // What it can read at once, as the line above says it: 32,768 tokens.
    expect(said).toContain("Aube can read ≈ 66 pages at once");
    expect(said).toContain("Once the story fills all the AI reads at once (≈ 66 pages). A shorter story costs less.");
    expect(said).not.toContain("On a long story.");
  });

  test("for another way, is its estimate, of a story of the messages it rereads", () => {
    const said = shown(BUILT_IN.balanced as WayFields, [priced()]);
    // 12,720 read at 0.20 and a medium reply's 400 at 0.60.
    expect(said).toContain("≈ $0.28 per 100 messages");
    expect(said).toContain("For a story of 24 messages or more: what this way rereads.");
    expect(said).not.toContain("On a long story.");
  });

  test("of an ai whose capacity is full first, says the messages it does reread", () => {
    const small = priced({ context: { own: null, read: 8_192, read_kind: "served", used: 8_192, source: "read" }, margin: 491 });
    expect(shown(BUILT_IN.immersive as WayFields, [small])).toContain("For a story of 8 messages or more: what this way rereads.");
  });

  test.each([
    ["en", "For a story of 1 message or more: what this way rereads."],
    ["fr", "Pour une histoire d'au moins 1 message : ce que cette façon relit."],
    ["de", "Für eine Geschichte ab 1 Nachricht: so viel liest diese Spielweise erneut."],
    ["es", "Para una historia de 1 mensaje o más: lo que esta forma relee."],
  ] as const)("of a way that rereads one message, says it as one, in %s", (locale, story) => {
    const one = { ...BUILT_IN.balanced, history_limit: 1 } as WayFields;
    const said = renderToStaticMarkup(createElement(I18nProvider, {
      initialLocale: locale,
      children: createElement(ReadingCard, { way: one, light: BUILT_IN.light as WayFields, ais: [priced()], hostWindow: null }),
    })).replace(/&#x27;/g, "'");
    expect(said).toContain(story);
    // A capacity nobody told says what the way asks, as one too.
    const untold = priced({ context: { own: null, read: null, read_kind: null, used: 16_384, source: "size_untold" } });
    expect(renderToStaticMarkup(createElement(I18nProvider, {
      initialLocale: locale,
      children: createElement(ReadingCard, { way: one, light: BUILT_IN.light as WayFields, ais: [untold], hostWindow: null }),
    })).replace(/&#x27;/g, "'")).toContain(story);
  });

  test("of a way that rereads nothing of the story, says no story, and still that the length is assumed", () => {
    // 2,048 read at once: the card and the reminders leave no message room (as estimate.test.ts counts it).
    const tiny = priced({ context: { own: null, read: 2_048, read_kind: "served", used: 2_048, source: "read" }, margin: 200 });
    const said = shown(BUILT_IN.immersive as WayFields, [tiny]);
    expect(said).toMatch(/≈ \$[\d.]+ per 100 messages/);
    expect(said).toContain("it rereads 0 of the 60 messages asked");
    expect(said).not.toContain("For a story of");
    expect(said).toContain(GUESSED);
  });

  test("of an ai whose capacity nobody told, says no pages", () => {
    const untold = priced({ context: { own: null, read: null, read_kind: null, used: 16_384, source: "size_untold" } });
    const said = shown(maximum, [untold]);
    expect(said).toMatch(/up to \$[\d.]+ per 100 messages/);
    expect(said).toContain("Once the story fills all Evermind sends this AI at once. A shorter story costs less.");
    expect(said).not.toContain("pages");
    expect(shown(BUILT_IN.balanced as WayFields, [untold])).toContain("For a story of 24 messages or more: what this way rereads.");
  });

  test("says the length of the replies is assumed until the ai has measured one, after the story", () => {
    const said = shown(BUILT_IN.balanced as WayFields, [priced()]);
    expect(said.indexOf(GUESSED)).toBeGreaterThan(said.indexOf("For a story of 24 messages"));
    expect(shown(BUILT_IN.balanced as WayFields, [priced({ reply_tokens: { short: null, medium: 420, long: null } })])).not.toContain(GUESSED);
  });

  // 600 read at once: one page, sent and read, and a story that fills it of one page.
  test.each([
    ["en", ["≈ 1 page sent with each message", "Aube can read ≈ 1 page at once", "(≈ 1 page). A shorter story costs less."]],
    ["fr", ["≈ 1 page envoyée à chaque message", "Aube peut en lire ≈ 1 à la fois", "(≈ 1 page). Une histoire plus courte coûte moins."]],
    ["de", ["≈ 1 Seite mit jeder Nachricht gesendet", "Aube kann ≈ 1 Seite auf einmal lesen", "(≈ 1 Seite). Eine kürzere Geschichte kostet weniger."]],
    ["es", ["≈ 1 página enviada con cada mensaje", "Aube puede leer ≈ 1 página de una vez", "(≈ 1 página). Una historia más corta cuesta menos."]],
  ] as const)("of one page says it as one, in %s", (locale, sentences) => {
    const tiny = priced({ context: { own: 600, read: null, read_kind: null, used: 600, source: "own" }, margin: 100 });
    const said = renderToStaticMarkup(createElement(I18nProvider, {
      initialLocale: locale,
      children: createElement(ReadingCard, { way: maximum, light: BUILT_IN.light as WayFields, ais: [tiny], hostWindow: null }),
    })).replace(/&#x27;/g, "'");
    for (const sentence of sentences) expect(said).toContain(sentence);
    expect(said).not.toMatch(/≈ 1 (pages|Seiten|páginas)/u);
  });

  test("of a free ai says it is free, and nothing of a story", () => {
    const said = shown(maximum, [ai()]);
    expect(said).toContain("free");
    expect(said).not.toMatch(/story|assumed/);
  });

  // All it reads, 28,754 at 0.20, and a long reply's 850 at 0.60: 0.63 for 100 messages.
  test.each([
    ["fr", /jusqu'à 0,63\s\$ les 100 messages/u, "Quand l'histoire remplit tout ce que l'IA lit à la fois (≈ 66 pages). Une histoire plus courte coûte moins."],
    ["de", /bis zu 0,63\s\$ pro 100 Nachrichten/u, "Sobald die Geschichte alles füllt, was die KI auf einmal liest (≈ 66 Seiten). Eine kürzere Geschichte kostet weniger."],
    ["es", /hasta 0,63\s\$ cada 100 mensajes/u, "Cuando la historia llena todo lo que la IA lee de una vez (≈ 66 páginas). Una historia más corta cuesta menos."],
  ] as const)("in %s", (locale, upTo, story) => {
    const said = renderToStaticMarkup(createElement(I18nProvider, {
      initialLocale: locale,
      children: createElement(ReadingCard, { way: maximum, light: BUILT_IN.light as WayFields, ais: [priced()], hostWindow: null }),
    })).replace(/&#x27;/g, "'");
    expect(said).toMatch(upTo);
    expect(said).toContain(story);
  });
});

describe("an AI whose reading capacity nobody told", () => {
  const untold = ai({ name: "evermind-demo", context: { own: null, read: null, read_kind: null, used: 16_384, source: "size_untold" } });

  test("is shown no pages, no bar and no capacity: that it does not say, then what the way asks", () => {
    const said = shown(maximum, [untold]);
    expect(said).toContain("evermind-demo does not say how much it reads at once: what it would reread cannot be shown.");
    expect(said).toContain("Rereads the whole story.");
    expect(said).not.toMatch(/pages sent|can read|capacity|limit/);
    expect(renderToStaticMarkup(createElement(I18nProvider, {
      initialLocale: "en",
      children: createElement(ReadingCard, { way: maximum, light: BUILT_IN.light as WayFields, ais: [untold], hostWindow: null }),
    }))).not.toContain("rounded-full bg-ink-700");
    expect(shown(BUILT_IN.balanced as WayFields, [untold])).toContain("Rereads up to 24 messages.");
  });

  test.each([
    ["fr", "evermind-demo ne dit pas combien elle lit à la fois\u00a0: ce qu'elle relirait ne peut pas être montré."],
    ["de", "evermind-demo sagt nicht, wie viel sie auf einmal liest: Was sie erneut lesen würde, lässt sich nicht zeigen."],
    ["es", "evermind-demo no dice cuánto lee de una vez: no se puede mostrar lo que releería."],
  ] as const)("in %s", (locale, sentence) => {
    const html = renderToStaticMarkup(createElement(I18nProvider, {
      initialLocale: locale,
      children: createElement(ReadingCard, { way: maximum, light: BUILT_IN.light as WayFields, ais: [untold], hostWindow: null }),
    })).replace(/&#x27;/g, "'");
    expect(html).toContain(sentence);
  });
});
