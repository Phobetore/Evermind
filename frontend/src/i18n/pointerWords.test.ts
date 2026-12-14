import { describe, expect, it } from "vitest";
import de from "./locales/de.json";
import en from "./locales/en.json";
import es from "./locales/es.json";
import fr from "./locales/fr.json";

const flatten = (obj: object, prefix = ""): [string, unknown][] =>
  Object.entries(obj).flatMap(([key, value]) =>
    value && typeof value === "object"
      ? flatten(value, `${prefix}${key}.`)
      : [[`${prefix}${key}`, value] as [string, unknown]],
  );

// Evermind is played on a phone first, where nothing is clicked: a button is pressed, whatever
// presses it. The same words for a finger, a mouse and a keyboard.
describe("no sentence speaks of a mouse", () => {
  const mouse = /cliqu|click|klick|clic/iu;

  it.each([["en", en], ["fr", fr], ["de", de], ["es", es]])("in %s", (_name, locale) => {
    const said = flatten(locale).filter(([, sentence]) => mouse.test(String(sentence)));
    expect(said.map(([key]) => key)).toEqual([]);
  });
});
