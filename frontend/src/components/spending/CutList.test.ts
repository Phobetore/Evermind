import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { I18nProvider } from "@/i18n/I18nProvider";
import type { Spending } from "@/types";
import { CutList } from "./CutList";

test("what a name alone does not say is a word apart from it, for whoever hears the line", () => {
  const summary = {
    currency: "USD", cards_rest: null,
    cards: [["gone", "Serana", "scenario", 1.5, 2, 0, 0, 0, false, true]],
  } as unknown as Spending;
  const html = renderToStaticMarkup(createElement(I18nProvider, {
    initialLocale: "en", children: createElement(CutList, { summary, cut: "card", onOpen: () => {} }),
  }));
  // Its marks taken away, the text is what the name of the button is made of.
  expect(html.replace(/<[^>]+>/g, "")).toContain("Serana Scenario deleted");
});
