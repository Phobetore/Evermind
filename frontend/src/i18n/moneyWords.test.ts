import { describe, expect, it } from "vitest";
import de from "./locales/de.json";
import en from "./locales/en.json";
import es from "./locales/es.json";
import fr from "./locales/fr.json";
import { translate } from "./translate";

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

  // The same of a speed: "119" at the end of a line, "t/s" alone on the next.
  it.each([["en", en], ["fr", fr], ["de", de], ["es", es]])("keep a speed and its t/s on one line, in %s", (_name, locale) => {
    const loose = sentences(locale).filter(([, sentence]) => /\d t\/s|\} t\/s/.test(sentence));
    expect(loose.map(([key]) => key)).toEqual([]);
  });
});

describe("the screens of the ais say what a person sees, not what the code does", () => {
  const languages = [["en", en], ["fr", fr], ["de", de], ["es", es]] as const;

  // "The size it loads" reads as the model's size on a disk; "what it counts" says nothing at all.
  const codeWords = /size it loads|taille qu['’]il charge|Größe er lädt|tamaño que carga|what it counts|ce qu['’]il compte|was er zählt|lo que cuenta/iu;

  it.each(languages)("speak of what an ai reads at once and of what a reply read, in %s", (_name, locale) => {
    const said = sentences(locale).filter(([, sentence]) => codeWords.test(sentence));
    expect(said.map(([key]) => key)).toEqual([]);
  });

  it.each(languages)("say the figure Evermind counts in its unit, in %s", (_name, locale) => {
    const entries = new Map(sentences(locale));
    const keys = ["ai.list.sizeUntold", "ai.list.sizeUnknownHint", "ai.page.sizeUntold", "ai.page.assumed"];
    expect(keys.filter((key) => !/\{(size|tokens):grouped\} tokens/i.test(entries.get(key) ?? ""))).toEqual([]);
  });

  // The AIs just added are offered in each conversation's sheet, not in the list of conversations.
  it.each(languages)("send the person to the conversations to choose an ai just added, in %s", (_name, locale) => {
    const entries = new Map(sentences(locale));
    const list = /list of your conversations|liste de vos conversations|Liste Ihrer Unterhaltungen|lista de sus conversaciones/iu;
    expect(["ai.add.doneHint", "ai.add.doneHint_one"].filter((key) => list.test(entries.get(key) ?? ""))).toEqual([]);
  });

  // A speed test is paid, and counted in Spending: the line of what is not a reply names it.
  it.each(languages)("name the speed tests among what is not a reply, by their name in Spending, in %s", (_name, locale) => {
    const entries = new Map(sentences(locale));
    expect(entries.get("spending.outside")!.toLowerCase()).toContain(entries.get("spending.use.speed")!.toLowerCase());
  });
});

describe("the section of the ais in settings", () => {
  const languages = [["en", en], ["fr", fr], ["de", de], ["es", es]] as const;
  // The sentences that send the person there, to add an AI or change one of its settings.
  const sending = [
    "chat.ai.manage", "chat.modelSilent.settingsLink", "chat.unreplied.thoughtFixed",
    "cards.startChatModal.noConnectionWarning", "errors.briefTooLong", "errors.cardTooLong",
    "errors.contextTooSmall", "errors.noConnection", "errors.modelUnreachable", "errors.modelOnlyThought",
    "errors.modelAuthRefused", "errors.modelNotFound", "errors.modelNoCredit",
  ];

  it.each(languages)("is named, wherever a sentence sends the person to it, as its heading names it, in %s", (_name, locale) => {
    const entries = new Map(sentences(locale));
    const heading = entries.get("ai.mine")!.toLowerCase();
    expect(sending.filter((key) => !(entries.get(key) ?? "").toLowerCase().includes(heading))).toEqual([]);
  });

  // "MEINE KIS", in the capitals of the heading, reads as a word of its own: the section is
  // "KI-Modelle", in the heading and in every sentence.
  it("keeps one German name, which capitals do not change", () => {
    expect(sentences(de).filter(([, sentence]) => /Meine KIs/u.test(sentence)).map(([key]) => key)).toEqual([]);
  });
});

describe("in French", () => {
  // French says none in the singular too: a form for one with its "1" written out would say one for none.
  it("says none of what Spending can count none of, and writes a 1 out only where there is always one", () => {
    // A free AI that never replied, or read less than half a page; a history cleared elsewhere meanwhile.
    for (const key of ["spending.free.replies", "spending.free.pages", "spending.cleared"]) {
      expect(translate("fr", key, { count: 0 }), key).toMatch(/(^|[^\d])0 /);
      expect(translate("fr", key, { count: 1 }), key).toMatch(/(^|[^\d])1 /);
    }
    expect(translate("fr", "spending.free.pages", { count: 0 })).toBe("≈ 0 page lue");
    // Said of a line or a period that has some, or only once there is one to say.
    const always = [
      "money.measured", "spending.calls", "spending.clear.count", "spending.freeCalls", "spending.money.withUnpriced",
      "spending.previous", "spending.repriced", "spending.rest", "spending.retried",
    ];
    const written = sentences(fr).filter(([key, said]) => /^(money|spending)\..*_one(@|$)/.test(key) && !said.includes("{count"));
    expect([...new Set(written.map(([key]) => key.replace(/_one(@\w+)?$/, "")))].sort()).toEqual(always);
  });

  // "de OpenAI" is wrong and "d'OpenAI" right, so a name is never put after a word that drops its
  // vowel before one, unless the sentence has a twin for names that begin with a vowel.
  it("puts no name after a word that would lose its vowel before it", () => {
    const said = sentences(fr);
    const keys = new Set(said.map(([key]) => key));
    const unelided = /\b(de|que|le|la|ne|se|ce|je|me|te|jusque|lorsque|puisque) \{(service|name|host|creator|label|title|user)\}/iu;
    const wrong = said.filter(([key, sentence]) => unelided.test(sentence) && !keys.has(`${key}Vowel`));
    expect(wrong.map(([key]) => key)).toEqual([]);
  });

  // A "fiche" is a character's: an AI's settings are on its page, as in the other languages.
  it("calls an ai's page its page, never its fiche", () => {
    const fiche = /fiche de l['’]IA|fiche de \{name\}|sa fiche, sous/iu;
    expect(sentences(fr).filter(([, sentence]) => fiche.test(sentence)).map(([key]) => key)).toEqual([]);
  });
});
