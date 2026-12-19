import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { afterEach, expect, test, vi } from "vitest";
import { StartChatModal } from "@/components/cards/StartChatModal";
import { I18nProvider } from "@/i18n/I18nProvider";
import { translatorFor } from "@/i18n/variant";
import type { Character } from "@/types";

afterEach(() => {
  vi.unstubAllGlobals();
});

const t = translatorFor("en", "http");
const character = { id: "c1", name: "Lysandre" } as Character;

/** The window as drawn in a router, in English, starting on the second opening of `count`. */
function drawn(count: number): string {
  vi.stubGlobal("document", { activeElement: null, documentElement: {} });
  vi.stubGlobal("getComputedStyle", () => ({ fontSize: "16px" }));
  const element = createElement(StartChatModal, { character, opening: { rank: 1, index: Math.min(2, count), count }, onClose: () => {} });
  return renderToStaticMarkup(
    createElement(MemoryRouter, null, createElement(I18nProvider, { initialLocale: "en", children: element })),
  ).replace(/&#x27;/g, "'");
}

test("the window says which opening the story starts on, where there is a choice", () => {
  expect(drawn(3)).toContain(t("cards.startChatModal.openingShown", { index: 2, count: 3 }));
  expect(drawn(1)).not.toContain(t("cards.startChatModal.openingShown", { index: 1, count: 1 }));
});
