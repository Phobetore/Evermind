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
  // "clic" begins its word, and "cliché" is none of a mouse's: a story is full of them.
  const mouse = /(?<!\p{L})clic(?!h)|cliqu|click|klick/iu;

  it.each([["en", en], ["fr", fr], ["de", de], ["es", es]])("in %s", (_name, locale) => {
    const said = flatten(locale).filter(([, sentence]) => mouse.test(String(sentence)));
    expect(said.map(([key]) => key)).toEqual([]);
  });

  it("and the words that only hold the same letters are let through", () => {
    const said = (words: string[]) => words.filter((word) => mouse.test(word));
    const pointers = ["cliquez", "un clic", "double-clic", "haga clic", "clics", "clicar", "click", "Mausklick", "anklicken"];
    expect(said(pointers)).toEqual(pointers);
    expect(said(["cliché", "clichés", "déclic", "cíclico", "cyclic", "bicicleta"])).toEqual([]);
  });
});
