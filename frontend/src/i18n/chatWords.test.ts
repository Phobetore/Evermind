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

const languages = [["en", en], ["fr", fr], ["de", de], ["es", es]] as const;
const entriesOf = (locale: object) => new Map(flatten(locale).map(([key, said]) => [key, String(said)]));

describe("the two buttons of the facts", () => {
  // By the start of the button's word, the rest changing with the sentence: "Condense", "condensed".
  it.each(languages)("are named in what is said of them, done or failed, in %s", (_name, locale) => {
    const entries = entriesOf(locale);
    const said = [
      ["consolidateButton", "consolidated"], ["consolidateButton", "consolidateError"], ["extractButton", "extractError"],
    ].filter(([button, sentence]) =>
      !entries.get(`chat.panel.facts.${sentence}`)!.toLowerCase().includes(entries.get(`chat.panel.facts.${button}`)!.toLowerCase().slice(0, 4)));
    expect(said.map(([, sentence]) => sentence)).toEqual([]);
  });
});

describe("what an AI reads each time", () => {
  const always = { en: /every reply/iu, fr: /chaque réponse/iu, de: /jeder Antwort/iu, es: /cada respuesta/iu };

  it.each(languages)("is sent with every reply, on the card's page as in the panel, in %s", (name, locale) => {
    const entries = entriesOf(locale);
    const keys = ["chat.panel.summary.placeholder", "characters.detail.modelReadsHint"];
    expect(keys.filter((key) => !always[name].test(entries.get(key)!))).toEqual([]);
    // A turn is what a fact is dated by, not what the sending is told from.
    const said = [...entries].filter(([, sentence]) => /(every|each) turn|chaque tour|jeder Runde|jedem Zug|cada turno/iu.test(sentence));
    expect(said.map(([key]) => key)).toEqual([]);
  });
});

describe("a mode of the text box", () => {
  // The title of its button, the row folded on a small phone, the button that opens the row and the
  // reminder of the panel.
  it.each(languages)("has one name wherever it is spoken of, in %s", (_name, locale) => {
    const entries = entriesOf(locale);
    const plain = (key: string) => entries.get(`chat.${key}`)!.toLowerCase().replaceAll("-", " ");
    const name = (mode: string) => plain(`input.modes.${mode}.short`);
    for (const mode of ["say", "narrate", "ooc"]) {
      expect.soft(plain(`input.modes.${mode}.label`)).toContain(name(mode));
      expect.soft(plain("input.more")).toContain(name(mode));
    }
    for (const mode of ["say", "narrate"]) expect.soft(plain("writing.modes")).toContain(name(mode));
  });
});
