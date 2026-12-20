import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { LargeAmount } from "./LargeAmount";

const drawn = (said: string, currency: string) => renderToStaticMarkup(createElement(LargeAmount, { said, currency }));

test("an amount of money drawn large is its words alone, and one of Energy can leave its unit to the next line", () => {
  expect(drawn("1 213,68\u00a0$", "USD")).toBe("1 213,68\u00a0$");
  expect(drawn("1 213,68\u00a0Energy + 19 appels au prix inconnu", "energy")).toContain(">1 213,68 Energy + 19 appels au prix inconnu<");
  // Where there is no amount, nothing changes of the words.
  expect(drawn("prix inconnu", "energy")).toContain(">prix inconnu<");
});
