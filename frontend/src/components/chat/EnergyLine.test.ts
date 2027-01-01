import { I18nProvider } from "@/i18n/I18nProvider";
import type { EnergyAhead } from "@/types";
import { createElement, type ComponentProps } from "react";
import { renderToString } from "react-dom/server";
import { expect, test } from "vitest";
import { EnergyLine } from "./EnergyLine";

const NBSP = "\u00a0";
const ahead: EnergyAhead = {
  reply: { likely: 0.125, most: 0.3 }, typing: { price: 0.0001, ratio: 1, room: 5_000, story: 0 },
  memory: null, pen: { likely: 0.14, most: 0.3 }, remember: null, condense: null,
};
const withMemory: EnergyAhead = { ...ahead, memory: { likely: 0.18, most: 0.5 } };

/** What the line says. */
function said(props: Partial<ComponentProps<typeof EnergyLine>>, locale: "en" | "fr" = "en") {
  const html = renderToString(createElement(I18nProvider, {
    initialLocale: locale,
    children: createElement(EnergyLine, { ahead, text: "", ...props }),
  }));
  return html.match(/<p[^>]*data-energy-line[^>]*>(.*?)<\/p>/s)?.[1].replace(/<!-- -->/g, "");
}

test("what each action takes is said as being worked out until it is known, then in two figures, rounded up", () => {
  expect(said({ ahead: null })).toBe("Estimated cost: working it out…");
  expect(said({})).toBe(`Estimated cost: reply 0.13 · quill 0.14${NBSP}Energy`);
  expect(said({}, "fr")).toBe(`Coût estimé${NBSP}: réponse 0,13 · plume 0,14${NBSP}Energy`);
});

test("the reply that sets an update of the memory off is said with it, in one amount", () => {
  expect(said({ ahead: withMemory })).toBe(`Estimated cost: reply and memory 0.31 · quill 0.14${NBSP}Energy`);
});

test("a long message typed for the reply is counted as it is typed, and a short one moves nothing", () => {
  expect(said({ text: "Hello there." })).toBe(said({}));
  expect(said({ text: "word ".repeat(1_000) })).toMatch(/reply 0\.2\d · quill 0\.14/);
});
