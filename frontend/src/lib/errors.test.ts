import { describe, expect, test } from "vitest";
import { DataError } from "@/data/errors";
import de from "@/i18n/locales/de.json";
import en from "@/i18n/locales/en.json";
import es from "@/i18n/locales/es.json";
import fr from "@/i18n/locales/fr.json";
import { translate } from "@/i18n/translate";
import { translatorFor } from "@/i18n/variant";
import { describeError, describeFailure, isAdvice } from "./errors";

/** A translator that shows which key and which values it was asked for, so that
 *  a test says what the person would be told without depending on the wording. */
const t = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key} ${JSON.stringify(vars)}` : key;

describe("an error the server named", () => {
  test.each([
    ["locked", "errors.locked"],
    ["wrong_password", "errors.wrongPassword"],
    ["too_large", "errors.tooLarge"],
    ["cross_origin", "errors.crossOrigin"],
    ["unknown_host", "errors.unknownHost"],
    ["png_without_card", "errors.pngWithoutCard"],
    ["card_too_large", "errors.cardTooLarge"],
    ["unrecognized_card_file", "errors.unrecognizedCardFile"],
    ["card_file_damaged", "errors.cardFileDamaged"],
    ["png_card_damaged", "errors.pngCardDamaged"],
    ["variant_out_of_range", "errors.variantOutOfRange"],
    ["fact_exists", "errors.factExists"],
    ["fact_empty", "errors.factEmpty"],
    ["memory_busy", "errors.memoryBusy"],
    ["facts_changed", "errors.factsChanged"],
    ["conversation_changed", "errors.conversationChanged"],
    ["too_few_facts", "errors.tooFewFacts"],
    ["file_too_large", "errors.fileTooLarge"],
    ["unsupported_image", "errors.unsupportedImage"],
    ["conversation_empty", "errors.conversationEmpty"],
    ["no_connection", "errors.noConnection"],
    ["model_connection_lost", "errors.modelNetworkError"],
    ["model_no_text", "errors.modelNoText"],
    ["model_empty", "errors.modelEmpty"],
    ["model_unreadable", "errors.modelUnreadable"],
    ["model_no_card", "errors.modelNoCard"],
    ["model_only_thought", "errors.modelOnlyThought"],
    ["model_thinks_too_long", "errors.modelThinksTooLong"],
    ["model_none_listed", "errors.modelNoneListed"],
    ["empty_message", "errors.emptyMessage"],
    ["nothing_to_regenerate", "errors.nothingToRegenerate"],
    ["nothing_to_continue", "errors.nothingToContinue"],
    ["reply_repeats", "errors.replyRepeats"],
    ["key_needed", "errors.keyNeeded"],
    ["service_in_use", "errors.serviceInUse"],
    ["bad_period", "errors.badPeriod"],
  ])("%s is said as %s", (kind, key) => {
    expect(describeError(new DataError("English words", { kind, status: 400 }), t)).toBe(
      `${key} {"message":"English words"}`,
    );
  });

  test.each([
    ["unreachable", "errors.modelUnreachable"],
    ["model_auth_refused", "errors.modelAuthRefused"],
    ["model_not_found", "errors.modelNotFound"],
    ["model_rate_limited", "errors.modelRateLimited"],
    ["model_error", "errors.modelError"],
    ["model_no_credit", "errors.modelNoCredit"],
  ])("%s is %s, which quotes what the server said", (kind, key) => {
    const error = new DataError("Incorrect key.", { kind, status: 502 });
    expect(describeError(error, t)).toBe(`${key} {"message":"Incorrect key."}`);
  });

  test.each(["modelUnreachable", "modelAuthRefused", "modelNotFound", "modelRateLimited", "modelError",
    "modelNoCredit"] as const)("errors.%s has a place for the server's words in every language", (key) => {
    for (const locale of [en, fr, de, es]) expect(locale.errors[key]).toContain("{message}");
  });

  // What failed inside Evermind is a line of its database or of its code, in English: it is in the
  // server's log, never on the page. One sentence: the banner it stands in offers to try again.
  test.each(["en", "fr", "de", "es"] as const)("an internal error says not a word of what failed, in %s", (locale) => {
    const say = (k: string, vars?: Record<string, string | number>) => translate(locale, k, vars);
    const plain = translate(locale, "errors.internal");
    expect(plain).toMatch(/^[^.]+\.$/);
    const outcome = describeFailure({ kind: "internal", message: "database is locked" }, say);
    const refusal = describeError(new DataError("database is locked", { kind: "internal", status: 500 }), say);
    for (const said of [outcome, refusal]) {
      expect(said).toBe(plain);
      expect(said).not.toMatch(/database|locked|\{message\}/);
    }
  });

  test.each([
    [90, 2], [60, 1], [1, 1], [0, 1], [901, 16], [undefined, 1],
  ])("too many attempts, retry after %j s, says %j min", (retryAfter, minutes) => {
    const error = new DataError("Too many attempts.", { kind: "rate_limited", status: 429, retryAfter });
    expect(describeError(error, t)).toBe(`errors.rateLimited {"minutes":${minutes}}`);
  });
});

describe("what the storage of the Anna edition refuses", () => {
  test.each([
    ["value_too_large", "errors.valueTooLarge"],
    ["storage_full", "errors.storageFull"],
    ["conflict", "errors.conflict"],
    ["schema", "errors.schema"],
    ["unavailable", "errors.unavailable"],
  ])("%s is said as %s, in every language", (kind, key) => {
    expect(describeError(new DataError("English words", { kind }), t)).toBe(`${key} {"message":"English words"}`);
    const name = key.slice("errors.".length) as "valueTooLarge" | "storageFull" | "conflict" | "schema" | "unavailable";
    for (const locale of [en, fr, de, es]) expect(locale.errors[name]).toEqual(expect.any(String));
  });

  // About a kilobyte a call, kept with no end: a busy year of Spending weighs as much as a long story.
  test("a full storage names the history of Spending among what can be deleted, by the name of its page, in every language", () => {
    for (const locale of [en, fr, de, es]) expect(locale.errors.storageFull).toContain(locale.spending.title);
  });

  test.each([
    "card", "portrait", "lore_entry", "message", "memory", "conversation", "story", "persona", "settings",
  ] as const)(
    "a refusal for size says what is too large, in every language: %s",
    (resource) => {
      const error = new DataError("English words", { kind: "value_too_large", resource });
      expect(describeError(error, t)).toBe(`errors.tooLargeToKeep.${resource}`);
      for (const locale of [en, fr, de, es]) {
        const said = locale.errors.tooLargeToKeep[resource];
        expect(said).toEqual(expect.any(String));
        expect(said).not.toBe(locale.errors.valueTooLarge);
        // Each says its own thing, not another's.
        const others = Object.entries(locale.errors.tooLargeToKeep).filter(([name]) => name !== resource);
        expect(others.map(([, other]) => other)).not.toContain(said);
      }
    },
  );

  test("a lorebook entry too large is named by its keywords, or by its place when it has none", () => {
    const keyed = new DataError("English words", { kind: "value_too_large", resource: "lore_entry", params: { keywords: "dragon, wyrm", place: 2 } });
    const placed = new DataError("English words", { kind: "value_too_large", resource: "lore_entry", params: { place: 3 } });
    expect(describeError(keyed, t)).toBe('errors.tooLargeToKeep.lore_entry_keywords {"keywords":"dragon, wyrm","place":2}');
    expect(describeError(placed, t)).toBe('errors.tooLargeToKeep.lore_entry_place {"place":3}');
    for (const [locale, keys, place] of [
      ["en", "“dragon, wyrm”", "Entry 3 "], ["fr", "« dragon, wyrm »", "L'entrée 3 "],
      ["de", "„dragon, wyrm“", "Eintrag 3 "], ["es", "«dragon, wyrm»", "La entrada 3 "],
    ] as const) {
      const say = (k: string, vars?: Record<string, string | number>) => translate(locale, k, vars);
      expect(describeError(keyed, say), locale).toContain(keys);
      expect(describeError(placed, say), locale).toContain(place);
    }
  });

  test.each(["something_new", "constructor", undefined])("a refusal for size about %s is the sentence for any", (resource) => {
    const error = new DataError("English words", { kind: "value_too_large", resource });
    expect(describeError(error, t)).toBe('errors.valueTooLarge {"message":"English words"}');
  });

  test("the storage asking to slow down has its own sentence, in every language: nobody made too many attempts", () => {
    const error = new DataError("The storage asked to slow down.", { kind: "rate_limited", resource: "storage" });
    expect(describeError(error, t)).toBe("errors.storageBusy");
    for (const locale of [en, fr, de, es]) {
      expect(locale.errors.storageBusy).toEqual(expect.any(String));
      expect(locale.errors.storageBusy).not.toContain("{minutes}");
    }
  });

  test("the password's refusal for size keeps its own sentence", () => {
    expect(describeError(new DataError("Too large.", { kind: "too_large", status: 413 }), t)).toBe(
      'errors.tooLarge {"message":"Too large."}',
    );
    expect(en.errors.tooLarge).toBe(
      "Too long to be the password, or a reverse proxy passed it on without saying its length.",
    );
  });
});

describe("a missing thing", () => {
  test.each([
    ["character", "errors.notFound.character"],
    ["conversation", "errors.notFound.conversation"],
    ["message", "errors.notFound.message"],
    ["persona", "errors.notFound.persona"],
    ["connection", "errors.notFound.connection"],
    ["fact", "errors.notFound.fact"],
    ["model", "errors.notFound.model"],
    ["way", "errors.notFound.way"],
  ])("a %s is said as %s", (resource, key) => {
    const error = new DataError("English words", { kind: "not_found", resource, status: 404 });
    expect(describeError(error, t)).toBe(key);
  });

  test.each(["file", "illustration", "something_new", undefined])(
    "%s has the sentence for any missing thing",
    (resource) => {
      const error = new DataError("English words", { kind: "not_found", resource, status: 404 });
      expect(describeError(error, t)).toBe("errors.notFound.other");
    },
  );
});

describe("a page opened before Evermind was updated", () => {
  test("shows the server's own words, which ask to reload it", () => {
    const error = new DataError("Evermind has been updated: reload this page.", { kind: "page_outdated", status: 410 });
    expect(describeError(error, t)).toBe("Evermind has been updated: reload this page.");
  });
});

describe("an error the request layer named", () => {
  test("an answer with nothing readable in it says its status", () => {
    const error = new DataError("HTTP 502", { kind: "http_error", status: 502 });
    expect(describeError(error, t)).toBe('errors.server {"status":502}');
  });

  test("no answer at all is Evermind not answering", () => {
    const error = new DataError("Network error", { kind: "network" });
    expect(describeError(error, t)).toBe('errors.unreachable {"message":"Network error"}');
  });
});

describe("a text refused for its length", () => {
  test.each([
    ["text_too_long", "errors.textTooLong", { limit: 200, length: 201 }],
    ["brief_too_long", "errors.briefTooLong", { needed: 31000, context: 16384 }],
    ["card_too_long", "errors.cardTooLong", { needed: 31000, context: 16384 }],
    ["context_too_small", "errors.contextTooSmall", { needed: 1900, context: 1024 }],
  ])("%s says its numbers", (kind, key, params) => {
    const error = new DataError("words", { kind, status: 422, params });
    expect(describeError(error, t)).toBe(`${key} ${JSON.stringify({ message: "words", ...params })}`);
  });

  test("a text too short takes the form its bound takes", () => {
    const error = new DataError("words", { kind: "text_too_short", status: 422, params: { limit: 3, length: 2 } });
    expect(describeError(error, t)).toBe(
      `errors.textTooShort ${JSON.stringify({ message: "words", limit: 3, length: 2, count: 3 })}`,
    );
  });

  test.each([
    ["en", { limit: 3, length: 1 }, "textTooShort", "This text is too short: it needs at least 3 characters."],
    ["en", { limit: 1, length: 0 }, "textTooShort", "This text cannot be left empty."],
    ["fr", { limit: 3, length: 1 }, "textTooShort", "Ce texte est trop court : il lui faut au moins 3 caractères."],
    ["es", { limit: 1, length: 0 }, "textTooShort", "Este texto no puede quedar vacío."],
    ["de", { limit: 3, length: 1 }, "textTooShort", "Dieser Text ist zu kurz: Er braucht mindestens 3 Zeichen."],
    ["en", { limit: 200, length: 201 }, "textTooLong", "This text is too long: it has 201 characters and the limit is 200."],
  ] as const)("in %s, %j reads right", (locale, params, key, said) => {
    const kind = key === "textTooShort" ? "text_too_short" : "text_too_long";
    const error = new DataError("words", { kind, status: 422, params });
    expect(describeError(error, (k, vars) => translate(locale, k, vars))).toBe(said);
  });

  test.each([
    ["en", "about 31,000 tokens", "reads 16,384"],
    ["fr", "environ 31 000 tokens", "en lit 16 384"],
    ["de", "etwa 31.000 Tokens", "liest 16.384"],
    ["es", "unos 31.000 tokens", "lee 16.384"],
  ] as const)("in %s, the tokens a brief needs are grouped as the language groups them", (locale, needed, context) => {
    for (const kind of ["brief_too_long", "card_too_long", "context_too_small"]) {
      const error = new DataError("words", { kind, status: 422, params: { needed: 31000, context: 16384 } });
      const sentence = describeError(error, (k, vars) => translate(locale, k, vars));
      expect(sentence).toContain(needed);
      expect(sentence).toContain(context);
    }
  });

  test("in every language, with the numbers in it", () => {
    for (const [locale, dict] of Object.entries({ en, fr, de, es })) {
      const errors = dict.errors as unknown as Record<string, string>;
      expect(errors.textTooLong, locale).toMatch(/\{length\}[^]*\{limit\}/);
      expect(errors.textTooShort, locale).toMatch(/\{limit\}/);
      expect(errors.briefTooLong, locale).toMatch(/\{needed:grouped\}[^]*\{context:grouped\}/);
      expect(errors.cardTooLong, locale).toMatch(/\{needed:grouped\}[^]*\{context:grouped\}/);
      expect(errors.contextTooSmall, locale).toMatch(/\{needed:grouped\}[^]*\{context:grouped\}/);
    }
  });
});

describe("an error nobody named", () => {
  test("FastAPI's refusal of what was sent is the invalid sentence", () => {
    const detail = JSON.stringify([{ loc: ["body", "name"], msg: "Field required" }]);
    expect(describeError(new DataError(detail, { status: 422 }), t)).toBe("errors.invalid");
  });

  test("a server failure without a kind says its status", () => {
    expect(describeError(new DataError("Bad gateway", { status: 502 }), t)).toBe(
      'errors.server {"status":502}',
    );
  });

  test("FastAPI's 404, for a route that is not there, is the sentence for a missing thing", () => {
    expect(describeError(new DataError("Not Found", { status: 404 }), t)).toBe("errors.notFound.other");
  });

  test.each([400, 401, 403, 405, 409, 413])(
    "any other 4xx without a kind (%i) is the generic sentence, whatever words it carries",
    (status) => {
      expect(describeError(new DataError("Method Not Allowed", { status }), t)).toBe("errors.unexpected");
    },
  );

  test("a kind this version does not know shows the server's own words", () => {
    const error = new DataError("The moon is in the wrong phase.", { kind: "lunar", status: 409 });
    expect(describeError(error, t)).toBe("The moon is in the wrong phase.");
  });

  test("a kind this version does not know, on a 4xx, shows the server's words too", () => {
    const error = new DataError("Out of moon.", { kind: "lunar", status: 404 });
    expect(describeError(error, t)).toBe("Out of moon.");
  });

  test("a kind this version does not know, on a server failure, still shows the server's words", () => {
    const error = new DataError("Out of moon.", { kind: "lunar", status: 503 });
    expect(describeError(error, t)).toBe("Out of moon.");
  });
});

describe("a kind or a resource named like something every object has", () => {
  test.each(["constructor", "toString", "hasOwnProperty", "__proto__"])("the kind %s is one this version does not know", (kind) => {
    expect(describeError(new DataError("The server's words.", { kind, status: 400 }), t)).toBe("The server's words.");
  });

  test.each(["constructor", "toString", "__proto__"])("a missing %s has the sentence for any missing thing", (resource) => {
    expect(describeError(new DataError("English words", { kind: "not_found", resource }), t)).toBe("errors.notFound.other");
  });
});

describe("anything else that was thrown", () => {
  test.each([
    ["a TypeError", new TypeError("x is undefined")],
    ["a plain Error", new Error("Unexpected token < in JSON")],
    ["a string", "boom"],
    ["nothing", undefined],
  ])("%s is the generic sentence, whatever words it carries", (_name, thrown) => {
    expect(describeError(thrown, t)).toBe("errors.unexpected");
  });

  test("a sentence for the place it happened replaces the generic one", () => {
    expect(describeError(new TypeError("x"), t, "Could not install this card.")).toBe(
      "Could not install this card.",
    );
  });

  test("but never replaces what a DataError says", () => {
    const error = new DataError("HTTP 500", { kind: "http_error", status: 500 });
    expect(describeError(error, t, "Could not install this card.")).toBe(
      'errors.server {"status":500}',
    );
  });
});

describe("a failure that is not an error", () => {
  test("how a reply failed is described like the error of a call", () => {
    expect(describeFailure({ kind: "unreachable", message: "http://localhost:1234/v1" }, t)).toBe(
      'errors.modelUnreachable {"message":"http://localhost:1234/v1"}',
    );
    expect(describeFailure({ kind: "model_error", message: "Overloaded" }, t)).toBe(
      'errors.modelError {"message":"Overloaded"}',
    );
  });

  test("one with no kind shows its words", () => {
    expect(describeFailure({ kind: null, message: "Boom" }, t)).toBe("Boom");
  });

  test("and with no words, the generic sentence", () => {
    expect(describeFailure({ message: "" }, t)).toBe("errors.unexpected");
  });

  test("a branch that ends on the person's message says so, rather than that something failed", () => {
    expect(describeFailure({ kind: "branch_end" }, t)).toBe('chat.branchEnd.text {"message":""}');
  });
});

// Every key the mapping can ask for has to exist, or the person would be shown
// the key itself. The mapping is read through a translator that records them.
describe("the sentences exist", () => {
  const asked = new Set<string>();
  const record = (key: string) => {
    asked.add(key);
    return key;
  };
  const kinds = [
    "locked", "wrong_password", "too_large", "rate_limited", "cross_origin", "unknown_host",
    "png_without_card", "card_too_large", "unrecognized_card_file", "card_file_damaged", "png_card_damaged",
    "variant_out_of_range", "fact_exists",
    "fact_empty", "memory_busy", "facts_changed", "conversation_changed", "too_few_facts",
    "file_too_large", "unsupported_image",
    "conversation_empty", "no_connection", "unreachable", "model_connection_lost",
    "model_auth_refused", "model_not_found", "model_rate_limited", "model_error", "model_no_text",
    "model_empty", "model_unreadable", "model_no_card", "model_only_thought", "model_thinks_too_long", "model_none_listed", "empty_message", "nothing_to_regenerate",
    "nothing_to_continue", "reply_repeats", "turn_running", "internal", "http_error", "network", "offline", "not_sent",
    "not_arrived",
    "not_found", "text_too_long", "text_too_short", "brief_too_long", "card_too_long",
    "context_too_small", "value_too_large", "storage_full", "conflict", "schema", "unavailable",
    "window_closed", "story_incomplete",
    "branch_end",
  ];
  const tooLarge = [
    "card", "portrait", "lore_entry", "message", "memory", "conversation", "story", "persona",
    "settings", "unknown",
  ];
  const resources = [
    "character", "conversation", "message", "persona", "connection", "fact", "illustration", "file",
  ];

  test("in English, which every other language is checked against", () => {
    for (const kind of kinds) describeError(new DataError("words", { kind, status: 400 }), record);
    for (const resource of resources) {
      describeError(new DataError("words", { kind: "not_found", resource }), record);
    }
    for (const resource of tooLarge) {
      describeError(new DataError("words", { kind: "value_too_large", resource }), record);
    }
    describeError(new DataError("words", { kind: "rate_limited", resource: "storage" }), record);
    describeError(new DataError("words", { kind: "window_closed", resource: "memory" }), record);
    describeError(new DataError("words", { status: 422 }), record);
    describeError(new DataError("words", { status: 404 }), record);
    describeError(new DataError("words", { status: 500 }), record);
    describeError(new DataError("words", { status: 405 }), record);
    describeError("anything", record);

    const lookup = (key: string) =>
      key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], en);
    const missing = [...asked].filter((key) => typeof lookup(key) !== "string");
    expect(missing).toEqual([]);
    expect(asked.size).toBeGreaterThan(30);
  });
});

describe("an answer a model's server withheld", () => {
  test("is said with the server's own word for it", () => {
    const error = new DataError("Withheld.", { kind: "model_withheld", status: 502, reason: "content_filter" });
    expect(describeError(error, t)).toBe('errors.modelWithheld {"message":"Withheld.","reason":"content_filter"}');
    expect(describeFailure({ kind: "model_withheld", message: "Withheld.", reason: "refusal" }, t)).toBe(
      'errors.modelWithheld {"message":"Withheld.","reason":"refusal"}',
    );
  });

  test.each(["en", "fr", "de", "es"] as const)("in %s, shows the word as it was written", (locale) => {
    const sentence = describeFailure({ kind: "model_withheld", reason: "content_filter" },
      (k, vars) => translate(locale, k, vars));
    expect(sentence).toContain("content_filter");
    expect(sentence).not.toContain("errors.");
  });
});

describe("what the host's models fail by, in the browser edition", () => {
  const kinds = [
    "model_no_credit", "model_error", "model_rate_limited", "model_connection_lost", "model_withheld",
    "model_only_thought", "model_no_text", "model_empty", "window_closed", "model_thinks_too_long", "model_none_listed",
  ];
  // Where the self-hosted edition sends the person to change an AI, a page this edition has not.
  const elsewhere = { en: "My AIs", fr: "Mes IA", de: "Meine KIs", es: "Mis IA" };

  test("a window closed too long has its own sentence", () => {
    expect(describeError(new DataError("words", { kind: "window_closed" }), t)).toBe('errors.windowClosed {"message":"words"}');
  });

  test.each(["en", "fr", "de", "es"] as const)("in %s, a memory whose window closed, and one that waits for its story, are said as such", (locale) => {
    const say = translatorFor(locale, "anna");
    const closed = describeFailure({ kind: "window_closed", message: "words", resource: "memory" }, say);
    expect(closed).toBe(translate(locale, "errors.windowClosedMemory"));
    expect(closed).not.toBe(describeFailure({ kind: "window_closed", message: "words" }, say));
    expect(describeFailure({ kind: "story_incomplete", message: "words" }, say)).toBe(translate(locale, "errors.storyIncomplete"));
  });

  test.each(["en", "fr", "de", "es"] as const)("in %s, each is said without a word of the host's, and leads nowhere this edition has not", (locale) => {
    const say = translatorFor(locale, "anna");
    for (const kind of kinds) {
      const sentence = describeError(new DataError("the host's own words", { kind, reason: "contentFilter" }), say);
      expect(sentence, kind).not.toContain("the host's own words");
      expect(sentence, kind).not.toContain("contentFilter");
      expect(sentence, kind).not.toContain(elsewhere[locale]);
      expect(sentence, kind).not.toMatch(/errors\.|\{/);
    }
  });
});

describe("a failure that another try would only pay for again", () => {
  test.each([
    ["en", "choose a lighter way to play", /try again\./i], ["fr", "choisissez une façon de jouer plus légère", /réessayez/i],
    ["de", "Wählen Sie eine leichtere Spielweise", /versuchen sie es/i], ["es", "elija una forma de jugar más ligera", /vuelva a intentarlo|inténtelo/i],
  ] as const)("in %s, a model that thinks all its room away says what to change, and never to try again", (locale, advice, again) => {
    const sentence = describeError(new DataError("words", { kind: "model_thinks_too_long", status: 502 }), translatorFor(locale, "anna"));
    expect(sentence).toContain(advice);
    expect(sentence).not.toMatch(again);
  });
});

describe("a failure that tells the person what to change", () => {
  test.each(["model_only_thought", "model_withheld", "model_thinks_too_long", "model_none_listed"])("%s is advice to read, not a passing note", (kind) => {
    expect(isAdvice(new DataError("words", { kind, status: 502 }))).toBe(true);
  });

  test.each(["model_empty", "model_error", "unreachable", undefined])("%s is not", (kind) => {
    expect(isAdvice(new DataError("words", { kind, status: 502 }))).toBe(false);
  });

  test("nor is a fault of the interface", () => {
    expect(isAdvice(new Error("model_only_thought"))).toBe(false);
  });
});

describe("a prompt the model's server refused as too long, twice", () => {
  test.each(["en", "fr", "de", "es"] as const)("in %s, says the next try sends less", (locale) => {
    const sentence = describeError(new DataError("This model's maximum context length is 2000 tokens.",
      { kind: "model_too_long", status: 502 }), (k, vars) => translate(locale, k, vars));
    expect(sentence).toBe(translate(locale, "errors.modelTooLong"));
    expect(sentence).not.toContain("errors.");
  });
});
