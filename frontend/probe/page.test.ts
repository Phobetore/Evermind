import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { ProbePage } from "./Page";

/** The longest placeholder a field shows whole at 320 px: the field is the width of the page. */
const PLACEHOLDER_MAX = 30;

// The page opens inside the edition's shell, whose own <main> holds it, and is used from a phone.
test("the probe's page is a section of the shell's main, its controls a thumb's height, its fields' words whole at 320 px", () => {
  const html = renderToStaticMarkup(createElement(ProbePage));
  expect(html).not.toContain("<main");
  expect(html).toMatch(/^<section[ >]/);
  const controls = [...html.matchAll(/<(button|input)\b[^>]*>/g)].map((match) => match[0]);
  expect(controls.length).toBeGreaterThan(10);
  // 44 px at least, the height the edition gives every control a finger presses.
  expect(controls.filter((control) => !/class="[^"]*\bmin-h-11\b/.test(control))).toEqual([]);
  // A class said once.
  const classes = [...html.matchAll(/class="([^"]*)"/g)].map((match) => match[1].split(/\s+/));
  expect(classes.filter((names) => new Set(names).size !== names.length)).toEqual([]);
  const placeholders = [...html.matchAll(/placeholder="([^"]*)"/g)].map((match) => match[1].replace(/&#x27;/g, "'"));
  expect(placeholders.length).toBeGreaterThan(5);
  expect(placeholders.filter((text) => text.length > PLACEHOLDER_MAX)).toEqual([]);
});
