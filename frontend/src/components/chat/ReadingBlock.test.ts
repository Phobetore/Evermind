import { I18nProvider } from "@/i18n/I18nProvider";
import { BUILT_IN } from "@/engine";
import type { Outlook, OutlookEntry, Way } from "@/types";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { ReadingBlock } from "./ReadingBlock";

const balanced: Way = { id: "balanced", name: null, built_in: true, overridden: false, ...BUILT_IN.balanced };

function entry(over: Partial<OutlookEntry> = {}): Outlook["current"] {
  return {
    model_id: "m1", play_style: "balanced", used_tokens: 9_000, budget: 29_778, context_size: 32_768,
    messages_included: 24, messages_total: 200, history_limit: 24, reply_room: 1_024,
    parts: { card: 1_700, reminders: 600, history: 6_700 }, cap_short: null,
    ...over, way: { ...balanced, adjusted: false },
  };
}

/** The block as the sheet draws it whole, its tags taken away. */
function shown(current: Outlook["current"], name: string | null = "Aube") {
  const outlook: Outlook = { current, models: [], ways: [] };
  return renderToStaticMarkup(createElement(I18nProvider, {
    initialLocale: "en",
    children: createElement(ReadingBlock, { entry: current, name, outlook, compact: false, part: "whole" }),
  })).replace(/<[^>]+>/g, "\n");
}

/** The width the bar gives the room kept for the reply, its last part. */
function roomWidth(current: Outlook["current"]) {
  const outlook: Outlook = { current, models: [], ways: [] };
  const html = renderToStaticMarkup(createElement(I18nProvider, {
    initialLocale: "en",
    children: createElement(ReadingBlock, { entry: current, name: "Aube", outlook, compact: false, part: "whole" }),
  }));
  return [...html.matchAll(/<i [^>]*width:([\d.]+)%/g)].map((m) => Number(m[1])).at(-1);
}

describe("the room kept for the reply", () => {
  test("is what the turn keeps when the server says it", () => {
    // An AI that reasons: the way's room of 1,024, and 4,096 kept with its thinking.
    const reasons = entry({ reply_room: 1_024, reply_kept: 4_096 });
    expect(shown(reasons)).toContain("room for the reply 4,096");
    expect(roomWidth(reasons)).toBeCloseTo((4_096 / 32_768) * 100, 1);
    // Light with an AI sent no ceiling: 1,024 kept for a room of 512.
    expect(shown(entry({ reply_room: 512, reply_kept: 1_024 }))).toContain("room for the reply 1,024");
    // An AI fixed at 300: 300 kept for a room of 1,024.
    const fixed = entry({ reply_room: 1_024, reply_kept: 300 });
    expect(shown(fixed)).toContain("room for the reply 300 ");
    expect(roomWidth(fixed)).toBeCloseTo((300 / 32_768) * 100, 1);
  });

  test("is the way's room from a server that does not say what it keeps", () => {
    const old = entry({ reply_room: 1_024 });
    expect(shown(old)).toContain("room for the reply 1,024");
    expect(roomWidth(old)).toBeCloseTo((1_024 / 32_768) * 100, 1);
  });
});

describe("what is sent past what the AI reads at once", () => {
  // An AI told to read 4,096, a card of about 3,600, way Maximum: 7,392 sent.
  const over = { context_size: 4_096, used_tokens: 7_392, messages_included: 0, messages_total: 40, history_limit: 0 };
  // No count of what is sent: "≈ 7 pages" against "≈ 8 pages" read as if it fitted.
  const TOO_MUCH = "This AI reads ≈ 8 pages at once: the card and the reminders do not fit there with room for its reply. Choose a lighter way, or an AI that reads more.";

  test("is said in place of a full capacity, with the pages it reads", () => {
    const said = shown(entry({ ...over, reply_room: 2_048, reply_kept: 2_048 }));
    expect(said).toContain(TOO_MUCH);
    expect(said).not.toContain("Its reading capacity is full");
  });

  test("counts the room kept for the reply with what is sent", () => {
    const said = shown(entry({ context_size: 4_096, used_tokens: 3_500, messages_included: 3, history_limit: 24, reply_kept: 1_024 }));
    expect(said).toContain(TOO_MUCH);
  });

  test("from a server that does not say what it keeps, only what is sent alone counts", () => {
    expect(shown(entry({ ...over, reply_room: 2_048 }))).toContain(TOO_MUCH);
    // The room squeezed for the reply, no more: the sentence of a full capacity.
    const squeezed = shown(entry({ context_size: 4_096, used_tokens: 3_500, messages_included: 3, history_limit: 24, reply_room: 2_048 }));
    expect(squeezed).toContain("Its reading capacity is full (≈ 8 pages): ≈ 7 pages sent, the rest is kept for its reply.");
    expect(squeezed).not.toContain("do not fit");
  });

  test.each([
    ["fr", "Cette IA lit ≈ 8 pages à la fois\u00a0: la fiche et les rappels n'y tiennent pas avec la place de sa réponse. Choisissez une façon plus légère, ou une IA qui lit davantage."],
    ["de", "Diese KI liest ≈ 8 Seiten auf einmal: Karte und Erinnerungen passen mit dem Platz für ihre Antwort nicht hinein. Wählen Sie eine leichtere Spielweise oder eine KI, die mehr liest."],
    ["es", "Esta IA lee ≈ 8 páginas de una vez: la ficha y los recordatorios no caben con el espacio para su respuesta. Elija una forma más ligera, o una IA que lea más."],
  ] as const)("in %s", (locale, sentence) => {
    const current = entry({ ...over, reply_kept: 2_048 });
    const html = renderToStaticMarkup(createElement(I18nProvider, {
      initialLocale: locale,
      children: createElement(ReadingBlock, { entry: current, name: "Aube", outlook: { current, models: [], ways: [] }, compact: false, part: "whole" }),
    }));
    expect(html.replace(/&#x27;/g, "'")).toContain(sentence);
  });
});
