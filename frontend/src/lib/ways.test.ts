import { describe, expect, test } from "vitest";
import { BUILT_IN, LEVELS } from "@/engine";
import deWords from "@/i18n/locales/de.json";
import enWords from "@/i18n/locales/en.json";
import esWords from "@/i18n/locales/es.json";
import frWords from "@/i18n/locales/fr.json";
import { translate } from "@/i18n/translate";
import type { Outlook, OutlookEntry, Way } from "@/types";
import { asked, isFull, lighterSaying, nameOfId, offeredWay, pagesPart, readingLine, sheetRow, wayLabel, wayName, waySummary } from "./ways";

const en = (key: string, vars?: Record<string, string | number>) => translate("en", key, vars);
const fr = (key: string, vars?: Record<string, string | number>) => translate("fr", key, vars);

function way(id: string, over: Partial<Way> = {}): Way {
  return { id, name: null, built_in: id in BUILT_IN, overridden: false, ...(BUILT_IN[id] ?? BUILT_IN.balanced), ...over };
}

function entry(over: Partial<OutlookEntry> = {}): OutlookEntry {
  return {
    model_id: "m1", play_style: "balanced", used_tokens: 9_000, budget: 29_778, context_size: 32_768,
    messages_included: 24, messages_total: 200, history_limit: 24, reply_room: 1_024,
    parts: { card: 1_700, reminders: 600, history: 6_700 }, cap_short: null, ...over,
  };
}

function outlook(current: Partial<OutlookEntry> & { way?: Way & { adjusted: boolean } } = {}, ways: Outlook["ways"] = []): Outlook {
  const { way: own = { ...way("balanced"), adjusted: false }, ...rest } = current;
  return { current: { ...entry(rest), way: own }, models: [], ways };
}

describe("the way's chip", () => {
  test("the chip says adjusted, and rereads n of m when full", () => {
    expect(wayLabel(outlook().current, en)).toEqual({
      text: "Balanced", aria: "Way to play: Balanced. Change.", full: false,
    });
    const adjusted = outlook({ way: { ...way("balanced"), adjusted: true } }).current;
    expect(wayLabel(adjusted, en).text).toBe("Balanced · adjusted");
    const full = outlook({
      play_style: "immersive", way: { ...way("immersive"), adjusted: false },
      history_limit: 60, messages_included: 33,
    }).current;
    expect(wayLabel(full, en)).toEqual({
      text: "Immersive · rereads 33 of 60",
      aria: "Way to play: Immersive. Its reading capacity is full: it rereads 33 messages of 60. Change.",
      full: true,
    });
    expect(wayLabel(full, fr).text).toBe("Immersif · relit 33 sur 60");
    expect(wayLabel(full, (key, vars) => translate("de", key, vars)).text).toBe("Immersiv · liest 33 von 60 erneut");
  });

  test("for an AI whose capacity nobody told, the chip read aloud says what is counted, no more", () => {
    const full = outlook({
      play_style: "immersive", way: { ...way("immersive"), adjusted: false },
      history_limit: 60, messages_included: 33,
    }).current;
    expect(wayLabel(full, en, false).aria).toBe("Way to play: Immersive. It rereads 33 messages of 60. Change.");
    expect(wayLabel({ ...full, messages_included: 1 }, en, false).aria).toBe("Way to play: Immersive. It rereads 1 message of 60. Change.");
    expect(wayLabel(full, fr, false).aria).toBe("Façon de jouer : Immersif. Elle relit 33 messages sur 60. Changer.");
    expect(wayLabel({ ...full, messages_included: 1 }, fr, false).aria).toBe("Façon de jouer : Immersif. Elle relit 1 message sur 60. Changer.");
    expect(wayLabel(full, (key, vars) => translate("de", key, vars), false).aria)
      .toBe("Spielweise: Immersiv. Die KI liest 33 von 60 Nachrichten erneut. Ändern.");
    expect(wayLabel(full, (key, vars) => translate("es", key, vars), false).aria).toBe("Forma de jugar: Inmersivo. Relee 33 mensajes de 60. Cambiar.");
    expect(wayLabel({ ...full, messages_included: 1 }, (key, vars) => translate("es", key, vars), false).aria)
      .toBe("Forma de jugar: Inmersivo. Relee 1 mensaje de 60. Cambiar.");
    // What it shows stays; a way it rereads all of says nothing of a capacity anyway.
    expect(wayLabel(full, en, false).text).toBe("Immersive · rereads 33 of 60");
    expect(wayLabel(outlook().current, en, false).aria).toBe("Way to play: Balanced. Change.");
  });

  test("a built-in and my settings are named in the interface's language", () => {
    expect(wayName(way("light"), fr)).toBe("Léger");
    expect(wayName(way("maximum"), en)).toBe("Maximum");
    expect(wayName(way("mine", { built_in: false }), fr)).toBe("Mes réglages");
    expect(wayName(way("w1", { built_in: false, name: "Long nights" }), fr)).toBe("Long nights");
    // "My settings" renamed is called what it was named.
    expect(wayName(way("mine", { built_in: false, name: "Old ones" }), fr)).toBe("Old ones");
  });

  test("asked counts the whole story when the way rereads all", () => {
    expect(asked(entry({ history_limit: 0, messages_total: 140 }))).toBe(140);
    expect(asked(entry({ history_limit: 24, messages_total: 10 }))).toBe(10);
    expect(asked(entry({ history_limit: 24, messages_total: 140 }))).toBe(24);
    expect(isFull(entry({ history_limit: 0, messages_total: 140, messages_included: 139 }))).toBe(true);
    expect(isFull(entry({ history_limit: 24, messages_total: 10, messages_included: 10 }))).toBe(false);
  });

  test("lighter saying only when light rereads more", () => {
    const light = (included: number) => ({ ...entry({ play_style: "light", messages_included: included, history_limit: 16 }), way: way("light") });
    const small = { play_style: "immersive", history_limit: 60, messages_included: 8, way: { ...way("immersive"), adjusted: false } };
    expect(lighterSaying(outlook(small, [light(14)]), en)).toBe("In Light, it would reread 14.");
    expect(lighterSaying(outlook(small, [light(14)]), fr)).toBe("En Léger, elle en relirait 14.");
    expect(lighterSaying(outlook(small, [light(8)]), en)).toBeNull();
    expect(lighterSaying(outlook(small, []), en)).toBeNull();
  });

  test("a way known by its id alone is named only when the interface names it", () => {
    expect(nameOfId("light", fr)).toBe("Léger");
    expect(nameOfId("mine", en)).toBe("My settings");
    expect(nameOfId("w1", en)).toBeNull();
  });
});

describe("the reading line", () => {
  test("says the pages sent and the messages reread, all of those asked", () => {
    expect(readingLine(entry(), "Aube", en)).toBe("What Aube reads: ≈ 18 pages · rereads 24 messages, all it was asked");
    expect(readingLine(entry({ messages_total: 10, messages_included: 10 }), "Brume", fr))
      .toBe("Ce que Brume lit : ≈ 18 pages · relit 10 messages, tous ceux demandés");
  });

  test("french elides before a vowel, the other languages say it as they always do", () => {
    expect(readingLine(entry(), "Aube", fr)).toBe("Ce qu'Aube lit : ≈ 18 pages · relit 24 messages, tous ceux demandés");
    expect(readingLine(entry(), "élan", fr)).toBe("Ce qu'élan lit : ≈ 18 pages · relit 24 messages, tous ceux demandés");
    // A "y" before a consonant is said as a vowel (Yves), before a vowel as a consonant (Yann).
    expect(readingLine(entry(), "Yves", fr)).toBe("Ce qu'Yves lit : ≈ 18 pages · relit 24 messages, tous ceux demandés");
    expect(readingLine(entry(), "Yvonne", fr)).toMatch(/^Ce qu'Yvonne lit/);
    expect(readingLine(entry(), "Yann", fr)).toBe("Ce que Yann lit : ≈ 18 pages · relit 24 messages, tous ceux demandés");
    expect(readingLine(entry(), "yasmine", fr)).toMatch(/^Ce que yasmine lit/);
    expect(readingLine(entry(), "Aube", (key, vars) => translate("de", key, vars))).toBe("Was Aube liest: ≈ 18 Seiten · liest 24 Nachrichten erneut, alle verlangten");
  });

  test("a full capacity says what it rereads of what was asked", () => {
    const full = entry({ history_limit: 60, messages_included: 33, used_tokens: 3_400 });
    expect(readingLine(full, "Obsidienne", fr)).toBe("Ce qu'Obsidienne lit : ≈ 7 pages · relit 33 des 60 demandés");
    expect(readingLine(full, "Small", en)).toBe("What Small reads: ≈ 7 pages · rereads 33 of the 60 asked");
  });

  test("with no ai or no size said, the messages alone", () => {
    expect(readingLine(entry(), null, en)).toBe("Rereads 24 messages, all it was asked");
    expect(readingLine(entry({ history_limit: 60, messages_included: 33 }), null, fr)).toBe("Relit 33 des 60 demandés");
  });

  // A story of none or one message, and a prompt of about one page.
  const none = entry({ messages_total: 0, messages_included: 0, used_tokens: 400 });
  const one = entry({ messages_total: 1, messages_included: 1, used_tokens: 400 });
  test.each([
    ["en", "What Brume reads: ≈ 1 page · no message to reread yet", "What Brume reads: ≈ 1 page · rereads the story's only message",
      "No message to reread yet", "Rereads the story's only message"],
    ["fr", "Ce que Brume lit : ≈ 1 page · aucun message à relire pour l'instant", "Ce que Brume lit : ≈ 1 page · relit le seul message de l'histoire",
      "Aucun message à relire pour l'instant", "Relit le seul message de l'histoire"],
    ["de", "Was Brume liest: ≈ 1 Seite · noch keine Nachricht zu lesen", "Was Brume liest: ≈ 1 Seite · liest die einzige Nachricht der Geschichte erneut",
      "Noch keine Nachricht zu lesen", "Liest die einzige Nachricht der Geschichte erneut"],
    ["es", "Lo que Brume lee: ≈ 1 página · aún no hay mensajes que releer", "Lo que Brume lee: ≈ 1 página · relee el único mensaje de la historia",
      "Aún no hay mensajes que releer", "Relee el único mensaje de la historia"],
  ] as const)("in %s says none and one message, and one page, as they are", (locale, lineNone, lineOne, aloneNone, aloneOne) => {
    const said = (key: string, vars?: Record<string, string | number>) => translate(locale, key, vars);
    expect(readingLine(none, "Brume", said)).toBe(lineNone);
    expect(readingLine(one, "Brume", said)).toBe(lineOne);
    expect(readingLine(none, null, said)).toBe(aloneNone);
    expect(readingLine(one, null, said)).toBe(aloneOne);
  });

  // A way of one's own may ask for a single message: of a longer story, it is not the only one.
  test.each([
    ["en", "What Brume reads: ≈ 1 page · rereads 1 message, all it was asked", "Rereads 1 message, all it was asked"],
    ["fr", "Ce que Brume lit : ≈ 1 page · relit 1 message, le seul demandé", "Relit 1 message, le seul demandé"],
    ["de", "Was Brume liest: ≈ 1 Seite · liest 1 Nachricht erneut, mehr ist nicht verlangt", "Liest 1 Nachricht erneut, mehr ist nicht verlangt"],
    ["es", "Lo que Brume lee: ≈ 1 página · relee 1 mensaje, el único pedido", "Relee 1 mensaje, el único pedido"],
  ] as const)("in %s says one message asked of a longer story as the one asked", (locale, line, alone) => {
    const said = (key: string, vars?: Record<string, string | number>) => translate(locale, key, vars);
    const asked = entry({ messages_total: 5, messages_included: 1, history_limit: 1, used_tokens: 400 });
    expect(readingLine(asked, "Brume", said)).toBe(line);
    expect(readingLine(asked, null, said)).toBe(alone);
  });

  test.each([
    ["en", "What Brume reads: ≈ 18 pages · rereads 24 messages, all it was asked", "What Small reads: ≈ 7 pages · rereads 1 of the 60 asked"],
    ["fr", "Ce que Brume lit : ≈ 18 pages · relit 24 messages, tous ceux demandés", "Ce que Small lit : ≈ 7 pages · relit 1 des 60 demandés"],
    ["de", "Was Brume liest: ≈ 18 Seiten · liest 24 Nachrichten erneut, alle verlangten", "Was Small liest: ≈ 7 Seiten · liest 1 der 60 verlangten erneut"],
    ["es", "Lo que Brume lee: ≈ 18 páginas · relee 24 mensajes, todos los pedidos", "Lo que Small lee: ≈ 7 páginas · relee 1 de los 60 pedidos"],
  ] as const)("in %s says more messages and pages as before, and what it rereads of what was asked", (locale, many, some) => {
    const said = (key: string, vars?: Record<string, string | number>) => translate(locale, key, vars);
    expect(readingLine(entry(), "Brume", said)).toBe(many);
    expect(readingLine(entry({ history_limit: 60, messages_included: 1, used_tokens: 3_400 }), "Small", said)).toBe(some);
  });
});

describe("a way's row in a sheet", () => {
  test.each([
    ["en", "No message to reread yet", "Rereads the only message", "Rereads 3 of the 40 messages", "≈ 1 page sent", "≈ 18 pages sent"],
    ["fr", "Aucun message à relire pour l'instant", "Relit le seul message", "Relit 3 des 40 messages", "≈ 1 page envoyée", "≈ 18 pages envoyées"],
    ["de", "Noch keine Nachricht zu lesen", "Liest die einzige Nachricht erneut", "Liest 3 der 40 Nachrichten erneut", "≈ 1 Seite gesendet", "≈ 18 Seiten gesendet"],
    ["es", "Aún no hay mensajes que releer", "Relee el único mensaje", "Relee 3 de los 40 mensajes", "≈ 1 página enviada", "≈ 18 páginas enviadas"],
  ] as const)("in %s says none, the only one and the others, then the pages sent", (locale, nothing, only, some, page, many) => {
    const said = (key: string, vars?: Record<string, string | number>) => translate(locale, key, vars);
    expect(sheetRow(0, 0, null, said)).toBe(nothing);
    expect(sheetRow(1, 1, null, said)).toBe(only);
    expect(sheetRow(3, 40, null, said)).toBe(some);
    expect(sheetRow(0, 0, 400, said)).toBe(`${nothing} · ${page}`);
    expect(sheetRow(1, 1, 400, said)).toBe(`${only} · ${page}`);
    expect(sheetRow(3, 40, 9_000, said)).toBe(`${some} · ${many}`);
  });

  test("a single message not reread is said as before", () => {
    expect(sheetRow(0, 1, null, en)).toBe("Rereads 0 of the 1 messages");
  });

  test("two ways that send twenty tokens apart say the same pages", () => {
    // On a story of its greeting alone, as Light and Balanced send it.
    expect(sheetRow(1, 1, 1_740, en)).toBe("Rereads the only message · ≈ 3.5 pages sent");
    expect(sheetRow(1, 1, 1_760, en)).toBe(sheetRow(1, 1, 1_740, en));
  });
});

describe("half a page", () => {
  test.each([
    ["en", "≈ 1 page", "≈ 1.5 pages", "≈ 3.5 pages sent"],
    ["fr", "≈ 1 page", "≈ 1,5 pages", "≈ 3,5 pages envoyées"],
    ["de", "≈ 1 Seite", "≈ 1,5 Seiten", "≈ 3,5 Seiten gesendet"],
    ["es", "≈ 1 página", "≈ 1,5 páginas", "≈ 3,5 páginas enviadas"],
  ] as const)("in %s takes the plural past one", (locale, one, more, sent) => {
    const said = (key: string, vars?: Record<string, string | number>) => translate(locale, key, vars);
    expect(pagesPart(500, said)).toBe(one);
    expect(pagesPart(750, said)).toBe(more);
    expect(pagesPart(1_740, said, true)).toBe(sent);
  });
});

describe("a count beside its noun", () => {
  test("a full capacity's line on a way's page says one message as one", () => {
    expect(fr("ways.card.fullAll", { read: 1, count: 1 })).toContain("elle relit 1 message, tout ce qui tient");
    expect(fr("ways.card.full", { read: 1, count: 1, asked: 24 })).toContain("elle relit 1 message sur les 24 demandés");
    expect(fr("ways.card.full", { read: 0, count: 0, asked: 24 })).toContain("elle relit 0 message sur les 24 demandés");
    expect(en("ways.card.fullAll", { read: 1, count: 1 })).toContain("it rereads 1 message, all that fits");
    expect(en("ways.card.fullAll", { read: 0, count: 0 })).toContain("it rereads 0 messages, all that fits");
    expect(en("ways.card.askedOnly", { count: 1 })).toBe("Rereads up to 1 message.");
  });

  test("a full capacity's chip, read aloud, says one message as one", () => {
    const full = outlook({ history_limit: 60, messages_included: 1 }).current;
    expect(wayLabel(full, en).aria).toBe("Way to play: Balanced. Its reading capacity is full: it rereads 1 message of 60. Change.");
    expect(wayLabel(full, fr).aria).toContain("elle relit 1 message sur 60");
  });

  test("a full capacity in the conversation's sheet says one page as one", () => {
    expect(en("ways.reading.full", { capacity: pagesPart(400, en), sent: pagesPart(400, en, true) }))
      .toBe("Its reading capacity is full (≈ 1 page): ≈ 1 page sent, the rest is kept for its reply.");
    expect(fr("ways.reading.full", { capacity: pagesPart(32_768, fr), sent: pagesPart(9_000, fr, true) }))
      .toBe("Sa capacité de lecture est pleine (≈ 66 pages) : ≈ 18 pages envoyées, le reste est gardé pour sa réponse.");
  });
});

describe("the way offered", () => {
  test("is the default's figures, and balanced's when the list lacks it", () => {
    const listed = (id: string, over: Partial<Way> = {}) => ({ ...way(id, over), conversations: 0 });
    const ways = [listed("balanced"), listed("immersive", { history_limit: 80, overridden: true })];
    expect(offeredWay({ default: "immersive", passages_available: false, ways }).history_limit).toBe(80);
    expect(offeredWay({ default: "gone", passages_available: false, ways: [] })).toEqual(BUILT_IN.balanced);
  });
});

describe("a way's sentence in settings", () => {
  const de = (key: string, vars?: Record<string, string | number>) => translate("de", key, vars);
  const es = (key: string, vars?: Record<string, string | number>) => translate("es", key, vars);

  test("a built-in at its own values keeps its own sentence", () => {
    for (const id of ["light", "balanced", "immersive", "maximum"]) {
      expect(waySummary(way(id), fr)).toEqual({ text: fr(`ways.summary.${id}`), modified: false });
    }
  });

  test("a built-in changed is marked and says its values, balanced no longer its original figures", () => {
    const changed = way("balanced", { history_limit: 16, overridden: true });
    expect(waySummary(changed, fr)).toEqual({
      text: "Réponses moyennes, relit les 16 derniers messages, rappels normaux.",
      modified: true,
    });
    expect(waySummary(changed, fr).text).not.toContain("chiffre pour chiffre");
    const all = way("light", { history_limit: 0, reply_length: "long", overridden: true });
    expect(waySummary(all, en).text).toBe("Long replies, rereads the whole story, reminders kept to the essentials.");
  });

  test("a copy and a way of one's own say their values, unmarked", () => {
    const copy = way("w-1", { name: "Nuit", history_limit: 60, reply_length: "short", built_in: false, facts_cap: 1 });
    expect(waySummary(copy, fr)).toEqual({
      text: "Réponses courtes, relit les 60 derniers messages, rappels sur mesure.",
      modified: false,
    });
    expect(waySummary(way("mine", { built_in: false, history_limit: 1 }), fr).text)
      .toBe("Réponses moyennes, relit le dernier message, rappels normaux.");
  });

  test("every level and every length is said in the four languages", () => {
    const levels = [{}, LEVELS.essential, LEVELS.rich, LEVELS.all, { facts_cap: 1 }];
    for (const t of [en, fr, de, es]) {
      const said = new Set<string>();
      for (const reply_length of ["short", "medium", "long"] as const) {
        for (const level of levels) {
          const text = waySummary(way("own", { built_in: false, reply_length, ...level }), t).text;
          expect(text).not.toMatch(/[{}]|ways\./);
          said.add(text);
        }
      }
      expect(said.size).toBe(15);
    }
  });

  test("a length is worded as the built-in sentences word it, side by side in Settings", () => {
    for (const t of [en, fr, de, es]) {
      // Each built-in at its own values says its length first: a way made of the same values says it alike.
      for (const id of ["light", "immersive"]) {
        const made = waySummary(way(id, { overridden: true }), t).text;
        const own = t(`ways.summary.${id}`);
        expect(made.split(",")[0], id).toBe(own.split(",")[0]);
      }
    }
  });
});

describe("the counts the ways say", () => {
  const ungrouped = (block: object, prefix = "ways."): string[] =>
    Object.entries(block).flatMap(([key, value]) =>
      value && typeof value === "object"
        ? ungrouped(value, `${prefix}${key}.`)
        : /\{(count|read|asked|total)\}/.test(String(value)) ? [`${prefix}${key}`] : []);

  // A story of 3476 messages is said "3 476" in French, as its pages are: never as a code.
  test.each([["en", enWords], ["fr", frWords], ["de", deWords], ["es", esWords]] as const)("are grouped as the language writes them, in %s", (_name, words) => {
    expect(ungrouped(words.ways)).toEqual([]);
  });

  test("of a long story, set its thousands apart", () => {
    expect(fr("ways.card.fullAll", { read: 3476, count: 3476 })).toMatch(/elle relit 3\s476 messages/u);
    expect(en("ways.reading.rereadSome", { read: 1200, asked: 3476 })).toBe("rereads 1,200 of the 3,476 asked");
  });
});
