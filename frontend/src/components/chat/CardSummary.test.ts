import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { afterEach, expect, test, vi } from "vitest";
import { CardSummary } from "@/components/chat/CardSummary";
import { I18nProvider } from "@/i18n/I18nProvider";
import type { Character } from "@/types";

afterEach(() => vi.unstubAllGlobals());

const character = {
  id: "c1", name: "Ilse", kind: "character", tagline: "{{user}} meets {{char}} at the lighthouse.",
  description: "", card_rules: 2, creator_notes: "", creator_notes_multilingual: {}, tags: [],
} as unknown as Character;

/** The card in short as a conversation played as `personaName` opens it, in French. */
function drawn(personaName: string | null): string {
  vi.stubGlobal("document", { activeElement: null, documentElement: {} });
  vi.stubGlobal("getComputedStyle", () => ({ fontSize: "16px" }));
  const element = createElement(CardSummary, { character, personaName, onClose: () => {} });
  return renderToStaticMarkup(
    createElement(MemoryRouter, null, createElement(I18nProvider, { initialLocale: "fr", children: element })),
  );
}

test("a conversation played as no persona names the player User in its card, as the model reads it", () => {
  expect(drawn(null)).toContain("User meets Ilse at the lighthouse.");
});

test("a conversation played as a persona names the player by it", () => {
  expect(drawn("Corvin")).toContain("Corvin meets Ilse at the lighthouse.");
});
