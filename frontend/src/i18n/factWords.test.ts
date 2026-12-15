import { describe, expect, it } from "vitest";
import de from "./locales/de.json";
import en from "./locales/en.json";
import es from "./locales/es.json";
import fr from "./locales/fr.json";

const languages = [["en", en], ["fr", fr], ["de", de], ["es", es]] as const;

// What the panel says of the facts, in the words a person uses of a story: its messages. A turn is
// the code's word for one, and a canon a reader's of fiction.
const SENTENCES = ["description", "messageBadge", "correctedBadge", "consolidateTitle", "extractTitle"] as const;
const theirs = /(?<!\p{L})(turns?|tours?|runden?|zug|züge[n]?|turnos?|canon|kanon)(?!\p{L})/iu;
const message = { en: /message/iu, fr: /message/iu, de: /Nachricht/u, es: /mensaje/iu };

describe("the facts' panel", () => {
  it.each(languages)("speaks of messages, never of turns nor of a canon, in %s", (name, locale) => {
    const facts = locale.chat.panel.facts as Record<string, string>;
    const said = SENTENCES.filter((key) => theirs.test(facts[key]));
    expect(said).toEqual([]);
    expect(SENTENCES.filter((key) => !message[name].test(facts[key]))).toEqual([]);
  });

  it("gives a fact the number of its message as the word and the number alone", () => {
    expect(languages.map(([, locale]) => locale.chat.panel.facts.messageBadge))
      .toEqual(["message {number}", "message {number}", "Nachricht {number}", "mensaje {number}"]);
  });

  it("and the words that only hold the same letters are let through", () => {
    const said = (words: string[]) => words.filter((word) => theirs.test(word));
    const turns = ["turn", "Turns", "tour", "tours", "Runde", "Zug", "Züge", "turno", "turnos", "canon", "Kanon"];
    expect(said(turns)).toEqual(turns);
    expect(said(["return", "toujours", "autour", "Anzug", "Zugang", "nocturno", "canonical"])).toEqual([]);
  });
});
