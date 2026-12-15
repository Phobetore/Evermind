import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { afterEach, expect, test, vi } from "vitest";
import { StartChatModal } from "@/components/cards/StartChatModal";
import { I18nProvider } from "@/i18n/I18nProvider";
import { translatorFor } from "@/i18n/variant";
import type { Character } from "@/types";

// The self-hosted edition's source, named as either edition.
const edition = vi.hoisted(() => ({ name: "http" as "http" | "anna" }));

vi.mock("@/data", async (real) => {
  const actual = await real<typeof import("@/data")>();
  return {
    ...actual,
    data: new Proxy(actual.data, {
      get: (target, key) => (key === "edition" ? edition.name : Reflect.get(target, key)),
    }),
  };
});

afterEach(() => {
  edition.name = "http";
  vi.unstubAllGlobals();
});

const t = translatorFor("en", "http");
const character = { id: "c1", name: "Lysandre" } as Character;

/** The window as drawn in a router, in English, starting on the second of three openings. */
function drawn(): string {
  vi.stubGlobal("document", { activeElement: null, documentElement: {} });
  vi.stubGlobal("getComputedStyle", () => ({ fontSize: "16px" }));
  const element = createElement(StartChatModal, { character, opening: { rank: 1, index: 2, count: 3 }, onClose: () => {} });
  return renderToStaticMarkup(
    createElement(MemoryRouter, null, createElement(I18nProvider, { initialLocale: "en", children: element })),
  ).replace(/&#x27;/g, "'");
}

test("the window says which opening the story starts on where the conversation starts there", () => {
  expect(drawn()).toContain(t("cards.startChatModal.openingShown", { index: 2, count: 3 }));
});

test("the browser edition, which starts every story on the first opening, says nothing of which", () => {
  edition.name = "anna";
  expect(drawn()).not.toContain(t("cards.startChatModal.openingShown", { index: 2, count: 3 }));
});
