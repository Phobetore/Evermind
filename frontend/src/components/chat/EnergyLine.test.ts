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

/** What the line says: the note, if any, then what each action takes. */
function both(props: Partial<ComponentProps<typeof EnergyLine>>, locale: "en" | "fr" = "en") {
  const html = renderToString(createElement(I18nProvider, {
    initialLocale: locale,
    children: createElement(EnergyLine, { ahead, text: "", update: null, penSince: null, left: null, ...props }),
  }));
  const part = (name: string) => html.match(new RegExp(`<p[^>]*${name}[^>]*>(.*?)</p>`, "s"))?.[1].replace(/<!-- -->/g, "") ?? null;
  return { note: part("data-energy-note"), line: part("data-energy-line"), blood: html.includes("text-blood") };
}
const said = (...args: Parameters<typeof both>) => both(...args).line;

test("what each action takes is said as being worked out until it is known, then in two figures, rounded up", () => {
  expect(said({ ahead: null })).toBe("Estimated cost: working it out…");
  expect(said({})).toBe(`Estimated cost: reply 0.13 · quill 0.14${NBSP}Energy`);
  expect(said({}, "fr")).toBe(`Coût estimé${NBSP}: réponse 0,13 · plume 0,14${NBSP}Energy`);
});

test("the reply that sets an update of the memory off is said with it, in one amount", () => {
  expect(said({ ahead: withMemory })).toBe(`Estimated cost: reply and memory 0.31 · quill 0.14${NBSP}Energy`);
});

test("a long message typed for the reply is counted as it is typed, for the pen too, which is sent it; a short one moves no reply", () => {
  const figures = (text: string) => said({ text })!.match(/reply ([\d.]+) · quill ([\d.]+)/)!.slice(1).map(Number);
  const [reply, pen] = figures("");
  expect(figures("Hello there.")[0]).toBe(reply);
  const long = figures("word ".repeat(1_000));
  expect(long[0]).toBeGreaterThan(reply + 0.05);
  expect(long[1]).toBeGreaterThan(pen + 0.05);
});

test("an update of the memory is said as it runs and once it is done, and what the next action takes stays", () => {
  expect(both({}).note).toBeNull();
  for (const ahead of [null, withMemory]) {
    const line = said({ ahead });
    expect(both({ ahead, update: { amount: 0.175, over: false } })).toEqual({ note: `Updating the memory: about 0.18${NBSP}Energy…`, line, blood: false });
    expect(both({ ahead, update: { amount: 0.2, over: true } })).toEqual({ note: `Memory updated: 0.20${NBSP}Energy`, line, blood: false });
  }
});

test("a balance that does not cover the most a reply may take is said in red, with that most, and one that does says nothing", () => {
  expect(both({ left: 0.2 })).toEqual({
    note: `You have 0.20${NBSP}Energy left: too little for a reply (0.30${NBSP}Energy).`, line: said({}), blood: true,
  });
  expect(both({ left: 0.3 }).note).toBeNull();
  expect(both({ left: null }).note).toBeNull();
  expect(both({ left: 0, ahead: null }).note).toBeNull();
  // What is typed counts there too; an update of the memory, which a low balance only puts off, does not.
  expect(both({ left: 0.35, text: "word ".repeat(1_000) }).note).toContain("too little");
  expect(both({ left: 0.35, ahead: withMemory }).note).toBeNull();
  // An update under way, which is over in a moment, is said before it.
  expect(both({ left: 0.1, update: { amount: 0.2, over: false } })).toMatchObject({ note: expect.stringContaining("Updating"), blood: false });
});

test("a pen that writes is said from the third second, before anything else, and what the next action takes stays", () => {
  expect(both({ penSince: Date.now() - 2_000 }).note).toBeNull();
  expect(both({ penSince: Date.now() - 4_100, update: { amount: 0.2, over: false }, left: 0.1 })).toEqual({
    note: "The model is writing your line… 4 s", line: said({}), blood: false,
  });
});
