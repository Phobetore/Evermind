import { describe, expect, it } from "vitest";
import de from "./locales/de.json";
import en from "./locales/en.json";
import es from "./locales/es.json";
import fr from "./locales/fr.json";

/** The marks either side of a name in a sentence, its spaces aside. */
const around = (sentence: string) => {
  const [before, after] = sentence.split("{name}");
  return [before.trimEnd().at(-1), after.trimStart().at(0)];
};

// The question that deletes a card has a form for each count of its conversations, and one for a
// count that came too late: the same name between other quotes would change with the link's speed.
describe.each([["en", en], ["fr", fr], ["de", de], ["es", es]])("in %s", (_name, locale) => {
  it("the question that deletes a card puts its name between the same quotes in each of its forms", () => {
    const form = locale.characters.form;
    const forms = [form.confirmDelete, form.confirmDeleteWith, form.confirmDeleteWith_one, form.confirmDeleteAlone];
    expect(forms.map(around)).toEqual(forms.map(() => around(form.confirmDelete)));
  });
});
