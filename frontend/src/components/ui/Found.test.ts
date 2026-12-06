import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { Found, foundParts, foundSpan } from "./Found";

const found = (text: string, words: string) =>
  foundParts(text, words).filter((part) => part.found).map((part) => part.text);

test("the words are found whatever their case and their accents, as the search found them", () => {
  expect(foundParts("La lettre d'Éloïse.", "eloise")).toEqual([
    { text: "La lettre d'", found: false }, { text: "Éloïse", found: true }, { text: ".", found: false },
  ]);
  expect(found("Un cœur de pierre.", "COEUR")).toEqual(["cœur"]);
  expect(found("Die Straße.", "strasse")).toEqual(["Straße"]);
});

test("an accent written apart from its letter is found with it", () => {
  expect(found("Ele\u0301onore arrive.", "eleonore")).toEqual(["Ele\u0301onore"]);
  expect(found("un cafe\u0301 noir", "cafe")).toEqual(["cafe\u0301"]);
});

test("an apostrophe typed straight finds one written curly, and the other way round", () => {
  expect(found("Elle s’approche.", "s'approche")).toEqual(["s’approche"]);
  expect(found("Elle s'approche.", "S’APPROCHE")).toEqual(["s'approche"]);
});

test("each place the words are is found, and nothing where they are not", () => {
  expect(found("The bell, a Bell, the BELL.", "bell")).toEqual(["bell", "Bell", "BELL"]);
  expect(foundParts("Nothing here.", "bell")).toEqual([{ text: "Nothing here.", found: false }]);
  // Words that fold to nothing find nothing.
  expect(foundParts("e\u0301", "\u0301")).toEqual([{ text: "e\u0301", found: false }]);
  expect(foundParts("text", "")).toEqual([{ text: "text", found: false }]);
});

test("where the words are first found is said in the text's own units, an accent after them with them", () => {
  expect(foundSpan("La lettre d'Éloïse.", "eloise")).toEqual([12, 18]);
  expect(foundSpan("un café noir, un cafe noir", "cafe")).toEqual([3, 8]);
  // An emoji before them takes two units.
  expect(foundSpan("🌙 la lune", "LUNE")).toEqual([6, 10]);
  expect(foundSpan("Nothing here.", "bell")).toBeNull();
  expect(foundSpan("é", "́")).toBeNull();
});

test("the words found are marked, and the text is never read as HTML", () => {
  const drawn = renderToStaticMarkup(createElement(Found, { text: "<b>Éloïse</b> waits", words: "eloise" }));
  expect(drawn).toContain(">Éloïse</mark>");
  expect(drawn).toContain("&lt;b&gt;");
  expect(drawn).not.toContain("<b>");
});
