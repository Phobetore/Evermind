import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { Said } from "./Said";

const drawn = (children: string) => renderToStaticMarkup(createElement(Said, { children })).replace(/&#x27;/g, "'");

test("each amount of Energy of a sentence is a box of its own, which parts at its space alone, with what ends it", () => {
  const box = (words: string) => `<span class="inline-block max-w-full">${words}</span>`;
  expect(drawn("Un message prenait 8,06\u00a0Energy au début\u202f; il prend 1\u202f213,68\u00a0Energy maintenant."))
    .toBe(`Un message prenait ${box("8,06 Energy")} au début\u202f; il prend ${box("1\u202f213,68 Energy")} maintenant.`.replace(/^.*$/, "<span>$&</span>"));
  expect(drawn("A message took 8.06\u00a0Energy at the start; it took 130,000.00\u00a0Energy.")).toContain(`it took ${box("130,000.00 Energy.")}`);
  expect(drawn("jetzt 8,06\u00a0Energy; dann 0\u00a0Energy")).toBe(`<span>jetzt ${box("8,06 Energy;")} dann ${box("0 Energy")}</span>`);
  expect(drawn("moins de 0,0001\u00a0Energy\u202f; puis")).toBe(`<span>moins de ${box("0,0001 Energy\u202f;")} puis</span>`);
});

test("a sentence of money is its words alone", () => {
  for (const said of ["Un message coûtait 0,30\u00a0$ au début.", "price not given", "$1,213.68 + 2 calls without a price", "Renewable Energy"]) {
    expect(drawn(said)).toBe(said);
  }
});
