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

describe("what an AI reads with a reply", () => {
  it.each(languages)("is sent, never injected, in %s", (_name, locale) => {
    const said = [...entriesOf(locale)].filter(([, sentence]) => /inject|injiz|inyect/iu.test(sentence));
    expect(said.map(([key]) => key)).toEqual([]);
  });

  // A pinned fact, the summary, a card's last instructions and its lorebook: one word for what
  // becomes of them, the one the facts' list uses ("Sent with the last reply").
  const keys = [
    "chat.panel.facts.pinTitle", "chat.panel.facts.sentMark", "chat.panel.facts.addedPinned",
    "chat.panel.summary.placeholder", "characters.form.postHistoryHint", "lorebook.description",
    "lorebook.place.named",
  ];
  const sent = { en: /\bsent\b/iu, fr: /envoyé/iu, de: /gesendet/iu, es: /enviad|envía/iu };

  it.each(languages)("is said to be sent wherever it is spoken of, in %s", (name, locale) => {
    const entries = entriesOf(locale);
    expect(keys.filter((key) => !sent[name].test(entries.get(key) ?? ""))).toEqual([]);
  });
});

describe("a card's system prompt", () => {
  it.each(languages)("has one name, in the form and in the report of an import, in %s", (_name, locale) => {
    const entries = entriesOf(locale);
    expect(entries.get("characters.form.systemPromptLabel")!.toLowerCase())
      .toContain(entries.get("cards.report.systemPrompt")!.toLowerCase());
  });

  it.each([["fr", fr], ["de", de], ["es", es]])("is not named in English in %s", (_name, locale) => {
    const said = [...entriesOf(locale)].filter(([, sentence]) => /prompt/iu.test(sentence));
    expect(said.map(([key]) => key)).toEqual([]);
  });
});
