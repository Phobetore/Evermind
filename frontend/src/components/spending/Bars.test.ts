import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { I18nProvider } from "@/i18n/I18nProvider";
import type { Spending } from "@/types";
import { Bars } from "./Bars";

type Point = Spending["series"]["points"][number];

/** What is said under the bars, of the last of them, which is the one chosen at first. */
const said = (...last: Point) => renderToStaticMarkup(createElement(I18nProvider, {
  initialLocale: "en", children: createElement(Bars, { series: { step: "day", points: [["2026-11-23", 1, 0, 0], last] }, currency: "USD" }),
})).match(/data-bars-legend[^>]*>(.*?)<\/p>/)![1].replace(/<[^>]+>/g, "");

test("a day says the calls it could not price as the total of the page does, and nothing spent only when nothing was", () => {
  const day = /^November 24(, \d+)?: /;
  expect(said("2026-11-24", 0.5, 0.25, 0).replace(day, "")).toBe("$0.75");
  expect(said("2026-11-24", 0.5, 0.25, 3).replace(day, "")).toBe("$0.75 + 3 calls without a price");
  expect(said("2026-11-24", 0, 0, 2).replace(day, "")).toBe("price not given");
  expect(said("2026-11-24", 0, 0, 0).replace(day, "")).toBe("$0");
});
