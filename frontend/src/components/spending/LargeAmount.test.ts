import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { LargeAmount } from "./LargeAmount";

const drawn = (said: string, currency: string) => renderToStaticMarkup(createElement(LargeAmount, { said, currency }));
/** The figures of an amount, as they are kept whole. */
const whole = (figures: string) => new RegExp(`<span style="font-size:min\\(1em, calc\\(100cqi / [\\d.]+\\)\\)">${figures}</span>`);

test("an amount of money drawn large keeps its words, its figures whole, and one of Energy can leave its unit to the next line", () => {
  expect(drawn("1\u202f213,68\u00a0$", "USD")).toMatch(whole("1\u202f213,68"));
  expect(drawn("1\u202f213,68\u00a0$", "USD")).toMatch(/<\/span>\u00a0\$$/);
  // A sign written against the figures stays with them.
  expect(drawn("$1,234,567.89", "USD")).toMatch(whole("\\$1,234,567\\.89"));
  const energy = drawn("1\u202f213,68\u00a0Energy + 19 appels à prix inconnu", "energy");
  expect(energy).toMatch(whole("1\u202f213,68"));
  expect(energy).toContain("</span> Energy + 19 appels à prix inconnu</span><wbr/>");
  // Where there is no amount, nothing changes of the words.
  expect(drawn("prix inconnu", "energy")).toContain(">prix inconnu<");
  expect(drawn("price not given", "USD")).toBe("price not given");
});

test("longer figures are given a smaller size where their box is narrow, never a larger one", () => {
  const ems = (said: string) => Number(drawn(said, "USD").match(/100cqi \/ ([\d.]+)/)![1]);
  expect(ems("1.234.567,89\u00a0$")).toBeGreaterThan(ems("4,20\u00a0$"));
  // The widest digit of the display font is 0.62 em: twelve of them hold in the estimate.
  expect(ems("000000000000")).toBeGreaterThanOrEqual(12 * 0.62);
});
