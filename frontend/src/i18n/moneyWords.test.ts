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

const sentences = (locale: object) => flatten(locale).filter((entry): entry is [string, string] => typeof entry[1] === "string");

describe("the words of money and of the ais", () => {
  // Words of whoever changed the code: a person never saw what came before, nor how it is "today".
  const before = /comme aujourd['’]hui|comme avant|as before|as today|wie bisher|como antes|como hasta ahora/iu;

  it.each([["en", en], ["fr", fr], ["de", de], ["es", es]])("never compare with what came before, in %s", (_name, locale) => {
    const said = sentences(locale).filter(([, sentence]) => before.test(sentence));
    expect(said.map(([key]) => key)).toEqual([]);
  });

  // An ordinary space is a place to break the line: "0,567" at the end of one, "$" alone on the next.
  it.each([["fr", fr], ["de", de], ["es", es]])("keep an amount and its $ on one line, in %s", (_name, locale) => {
    const loose = sentences(locale).filter(([, sentence]) => /\d \$|\} \$/.test(sentence));
    expect(loose.map(([key]) => key)).toEqual([]);
  });
});
