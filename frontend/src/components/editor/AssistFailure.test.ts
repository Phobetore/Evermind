import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { I18nProvider } from "@/i18n/I18nProvider";
import { AssistFailure } from "./AssistFailure";

const shown = (props: Parameters<typeof AssistFailure>[0]) =>
  renderToStaticMarkup(createElement(I18nProvider, { initialLocale: "en", children: createElement(AssistFailure, props) }));

test("what a model answered in place of a card is quoted as text, never read as HTML nor as Markdown", () => {
  const said = shown({ text: "It answered in words.", words: "**No.**\n\n<img src=x onerror=alert(1)> # Not this one", choice: true });
  expect(said).toContain("**No.**\n\n&lt;img src=x onerror=alert(1)&gt; # Not this one</blockquote>");
  expect(said).not.toMatch(/<img|<strong|<h1/);
});

test("the sentence is announced, and the words, which may be long, are left to be read", () => {
  const said = shown({ text: "It answered in words.", words: "I would rather not.", choice: true });
  expect(said).toMatch(/<p role="alert"[^>]*>It answered in words\.<\/p><blockquote/);
  expect(said.match(/role="alert"/g)).toHaveLength(1);
});

test("what to do points at the list of the AIs where there is one, and otherwise at where one is added", () => {
  const asked = (choice: boolean) => shown({ text: "It answered in words.", words: "I would rather not.", choice });
  expect(asked(true)).toContain("in the list above");
  expect(asked(true)).not.toContain("My AIs");
  expect(asked(false)).toContain("My AIs");
  expect(asked(false)).not.toContain("in the list above");
});

test("any other failure is its sentence alone", () => {
  expect(shown({ text: "It answered nothing.", choice: true })).toMatch(/^<p role="alert"[^>]*>It answered nothing\.<\/p>$/);
});
