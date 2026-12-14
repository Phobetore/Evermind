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
    "lorebook.place.namedHint",
  ];
  const sent = { en: /\bsen[dt]\b/iu, fr: /envo(yé|ie)/iu, de: /sendet/iu, es: /enviad|envía/iu };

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

describe("a card's last instructions", () => {
  it.each(languages)("have one name, in the form and in the report of an import, in %s", (_name, locale) => {
    const entries = entriesOf(locale);
    expect(entries.get("cards.report.postHistory")).toBe(entries.get("characters.form.postHistoryLabel"));
  });
});

describe("the words of a card, and of what an AI reads of it", () => {
  // "Context" is how the code calls what an AI reads at once: in Evermind that is its reading
  // capacity. It stays for what a story starts from, and for a person's background in French.
  const context = /context|kontext/iu;
  const ordinary = ["characters.form.startingSituationHint", "personas.descriptionHint"];

  it.each(languages)("never call what an AI reads at once its context, in %s", (_name, locale) => {
    const said = [...entriesOf(locale)].filter(([key, sentence]) =>
      !ordinary.includes(key) && context.test(sentence.replace(/\{\w+(:\w+)?\}/g, "")));
    expect(said.map(([key]) => key)).toEqual([]);
  });

  // A card writes {{char}} and {{user}}: a hint that shows one says whose name it stands for.
  it.each(languages)("say what a mark they show becomes, in %s", (name, locale) => {
    const becomes = {
      en: /\bname|\bis you\b|rules/iu, fr: /\bnom\b|c'est vous|règles/iu, de: /name|sind Sie|regeln/iu, es: /nombre|es usted|reglas/iu,
    };
    const hints = [...entriesOf(locale)].filter(([key, sentence]) =>
      key.startsWith("characters.form.") && key.endsWith("Hint") && sentence.includes("{{"));
    expect(hints.length).toBeGreaterThan(0);
    expect(hints.filter(([, sentence]) => !becomes[name].test(sentence)).map(([key]) => key)).toEqual([]);
  });

  // An entry is put around all the card says of the character or the scenario, not around one field:
  // the one the form of a character calls the description has another name in a scenario's.
  it.each(languages)("tell an entry's places from the card, never from one of its fields, in %s", (name, locale) => {
    const entries = entriesOf(locale);
    const field = new RegExp(`defini|défini|${entries.get("characters.form.descriptionLabel")!}`, "iu");
    const card = { en: /the card\b/iu, fr: /la fiche\b/iu, de: /der Karte\b/iu, es: /la ficha\b/iu };
    const places = [
      "lorebook.place.before", "lorebook.place.after", "lorebook.place.otherHint", "characters.reread.change.order",
      "cards.report.otherPlaces", "cards.report.otherPlaces_one",
    ];
    expect(places.filter((key) => !card[name].test(entries.get(key) ?? "") || field.test(entries.get(key)!))).toEqual([]);
  });

  const ofLore = /^(lorebook|characters\.reread|cards\.report)\./;

  it.each(languages)("say that an entry triggers others, never that it calls them, in %s", (_name, locale) => {
    const said = [...entriesOf(locale)].filter(([key, sentence]) =>
      ofLore.test(key) && /\bcall|\bappel|auf(ge)?ruf|\bruft\b|\bllam/iu.test(sentence));
    expect(said.map(([key]) => key)).toEqual([]);
  });

  // A depth is a figure, and alone it says nothing of what it counts. Only a box's label may.
  it.each(languages)("say what a depth counts, in %s", (name, locale) => {
    const depth = /\bdepth|profondeur|\bTiefe|profundidad/iu;
    const counted = { en: /\bmessages?\b/iu, fr: /\bmessages?\b/iu, de: /\bNachricht(en)?\b/iu, es: /\bmensajes?\b/iu };
    const recalled = /^(cards\.report\.(depthEntries|characterNote)|characters\.form\.noteDepthHint)(_one)?$/;
    const spoken = [...entriesOf(locale)].filter(([key, sentence]) =>
      recalled.test(key) || (depth.test(sentence) && !key.endsWith("DepthLabel") && key !== "lorebook.depthLabel"));
    expect(spoken.length).toBeGreaterThan(6);
    expect(spoken.filter(([, sentence]) => !counted[name].test(sentence)).map(([key]) => key)).toEqual([]);
  });

  // The rule drops the entry as soon as one secondary key is there, not when only one is.
  it.each(languages)("say that an entry asks for none of its secondary keys, in %s", (name, locale) => {
    const none = { en: /\bnone\b/u, fr: /\baucune\b/u, de: /\bkeines\b/u, es: /\bninguna\b/u };
    expect(entriesOf(locale).get("lorebook.logic.2")).toMatch(none[name]);
  });

  // "In der Unterhaltung", chosen in the form, is what the report says too.
  it("have one name for a conversation in German, and one for the character's note", () => {
    const entries = entriesOf(de);
    expect([...entries].filter(([, sentence]) => /gespräch/iu.test(sentence)).map(([key]) => key)).toEqual([]);
    const note = entries.get("characters.form.noteLabel")!;
    const told = ["cards.report.characterNote", "cards.report.characterNote_one", "characters.detail.characterNote"];
    expect(told.filter((key) => !entries.get(key)!.startsWith(note))).toEqual([]);
  });
});
