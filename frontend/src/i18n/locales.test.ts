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

const reference = new Map(flatten(en));

// A missing key renders as nothing, which is harder to notice than a crash.
describe.each([
  ["de", de],
  ["es", es],
  ["fr", fr],
  ["en", en],
])("locale %s", (_name, locale) => {
  const entries = new Map(flatten(locale));

  it("has the keys of English and no others", () => {
    expect([...reference.keys()].filter((k) => !entries.has(k))).toEqual([]);
    expect([...entries.keys()].filter((k) => !reference.has(k))).toEqual([]);
  });

  it("has no empty strings", () => {
    const empty = [...entries].filter(([, v]) => typeof v === "string" && v.trim() === "");
    expect(empty.map(([k]) => k)).toEqual([]);
  });
});

describe("a sentence reads right where it is shown", () => {
  it("in French, with no line starting on ? ! ; : or », nor ending on «", () => {
    // A plain space before them is a place to break the line; a no-break one is not.
    const loose = flatten(fr).filter(([, v]) => typeof v === "string" && /[ ][?!;:»]|«[ ]/.test(v));
    expect(loose.map(([k]) => k)).toEqual([]);
  });

  it.each([["fr", fr], ["de", de], ["es", es]])("in %s, with no line starting on %", (_name, locale) => {
    const loose = flatten(locale).filter(([, v]) => typeof v === "string" && / %/.test(v));
    expect(loose.map(([k]) => k)).toEqual([]);
  });

  it.each([
    ["es", "settings.about.updateAvailable", "Evermind {version} ya está disponible."],
    ["de", "cards.startChatModal.title", "Mit {name} spielen"],
    ["de", "errors.notSent", "Diese Nachricht wurde nicht gesendet. Drücken Sie auf Senden, um sie noch einmal zu schicken."],
    // The colon after a word that ends a line stays with it, in French.
    ["fr", "characters.assist.statusWriting", "Écriture : {field}…"],
    ["fr", "characters.assist.missing", "Il manque encore : {fields}. Appuyez de nouveau sur Générer pour écrire seulement ce qui manque."],
    // A feminine and a masculine noun together take the masculine plural.
    ["es", "errors.modelNotFound", "El servicio no reconoce esta dirección ni este modelo. Compruébelos en Mis IA. Ha indicado: {message}"],
    ["en", "ways.length.hint", "How long the AI tries to write; Evermind keeps the room it needs, with nothing else to set."],
    // Every command shown starts Evermind itself.
    ["en", "settings.about.updateHint", "Stop Evermind, then run this from the folder you installed it in."],
    ["fr", "settings.about.updateHint", "Arrêtez Evermind, puis lancez ceci depuis le dossier où vous l'avez installé."],
    ["de", "settings.about.updateHint", "Halten Sie Evermind an und führen Sie dann das hier in dem Ordner aus, in dem Sie es installiert haben."],
    ["es", "settings.about.updateHint", "Detenga Evermind y luego ejecute esto en la carpeta donde lo instaló."],
    // One action, one name: "Continuar la respuesta" everywhere else.
    ["es", "chat.message.extend", "Continuar"],
    // What an AI reads at once is said in pages, in every language.
    ["en", "ways.card.reads", "{name} can read ≈ {count:grouped} pages at once"],
    ["de", "ways.card.reads", "{name} kann ≈ {count:grouped} Seiten auf einmal lesen"],
    ["es", "ways.card.reads", "{name} puede leer ≈ {count:grouped} páginas de una vez"],
    // A way's name is a name: it does not go into every sentence, so it reads as one alone.
    ["fr", "ways.names.maximum", "Maximum"],
    ["es", "ways.names.maximum", "Máximo"],
    ["en", "ways.usage", "{count:grouped} conversations play this way. What you change here changes for all of them."],
    ["fr", "ways.usage", "{count:grouped} conversations jouent de cette façon. Ce que vous changez ici change pour toutes."],
    ["de", "ways.usage", "{count:grouped} Unterhaltungen nutzen diese Spielweise. Was Sie hier ändern, ändert sich für alle."],
    ["es", "ways.usage", "{count:grouped} conversaciones usan esta forma de jugar. Lo que cambie aquí cambia para todas."],
    ["en", "ways.usage_one", "1 conversation plays this way. What you change here changes for it."],
    ["fr", "ways.usage_one", "1 conversation joue de cette façon. Ce que vous changez ici change pour elle."],
    ["de", "ways.usage_one", "1 Unterhaltung nutzt diese Spielweise. Was Sie hier ändern, ändert sich für sie."],
    ["es", "ways.usage_one", "1 conversación usa esta forma de jugar. Lo que cambie aquí cambia para ella."],
    ["en", "ways.usageNone", "No conversation plays this way yet."],
    ["fr", "ways.usageNone", "Aucune conversation ne joue de cette façon pour l'instant."],
    ["de", "ways.usageNone", "Noch keine Unterhaltung nutzt diese Spielweise."],
    ["es", "ways.usageNone", "Ninguna conversación usa esta forma de jugar por ahora."],
    ["fr", "ways.sheet.backTo", "Revenir à {name} sans ajustement"],
    ["es", "ways.sheet.backTo", "Volver a {name} sin ajustes"],
  ] as const)("in %s, %s", (locale, key, said) => {
    expect(new Map(flatten({ en, fr, de, es }[locale])).get(key)).toBe(said);
  });
});

describe("who a sentence speaks to", () => {
  // Evermind speaks to the person as "vous" in French, "Sie" in German and "usted" in Spanish. What is
  // given as an example of words for the AI, or as a line of sample dialogue, is not said to the person:
  // those keys are named, and no other sentence may hold a familiar word.
  const notToThePerson = [
    "chat.input.modes.ooc.placeholder", "chat.panel.directive.description", "chat.panel.directive.placeholder",
    "settings.globalInstructionsPlaceholder", "characters.form.exampleDialoguesPlaceholder",
  ];
  // A word, and an order that opens a sentence. The orders are the ones these files once gave: in
  // Spanish only those that cannot be read as "it does", which a hint may well open on.
  const familiar = {
    fr: [
      /(?<!\p{L})((tu|te|toi|ton|ta|tes)(?!\p{L})|t['’](?=\p{L}))/iu,
      /(?:^|[.:!?…] )(Réessaie|Essaie|Recommence|Supprime|Retire|Efface|Raccourcis|Choisis|Vérifie|Patiente|Attends|Poursuis|Garde|Ouvre)(?!\p{L})/u,
    ],
    de: [
      /(?<!\p{L})(du|dich|dir|dein|deine|deinen|deinem|deiner|deines|euch|euer|eure|kannst|möchtest|hast|bist|willst|musst)(?!\p{L})/iu,
      /(?:^|[.:!?…] )(Beschreibe|Denke|Drücke|Erhöhe|Erlaube|Erstelle|Füge|Gib|Halte|Hol|Installiere|Kürze|Lade|Melde|Nimm|Prüfe|Richte|Schreib|Sende|Setze|Sieh|Speichere|Trenne|Verbinde|Versuch|Versuche|Verwalte|Verwende|Warte|Wähle|Zeig|Ändere|Öffne)(?!\p{L})/u,
    ],
    es: [
      /(?<!\p{L})(tú|tu|tus|te|ti|contigo|puedes|quieres|tienes|necesitas|estás|eres|debes)(?!\p{L})/iu,
      /(?:^|[.:!?…] )(Detén|Mantén|Pon|Haz|Inténtalo|Vuelve|Espera|Borra|Acórtalo|Ábrelo|Compruébal[ao]s?|Revísal[ao]s?|Instálal[ao]s?)(?!\p{L})/u,
    ],
  };

  /** Words that are another: the tone of a card, in its "Ton & thèmes". */
  const alike = { fr: ["characters.form.toneLabel"], de: [], es: [] as string[] };

  it.each([["fr", fr], ["de", de], ["es", es]] as const)("is the formal address in %s", (name, locale) => {
    const familiarly = flatten(locale).filter(([, v]) => familiar[name].some((word) => word.test(String(v)))).map(([k]) => k);
    expect(familiarly.filter((k) => !notToThePerson.includes(k) && !(alike[name] as string[]).includes(k))).toEqual([]);
    // Each of these is there for what it says still.
    expect(alike[name].filter((k) => !familiarly.includes(k))).toEqual([]);
  });
});

describe("the words that spoke of a connection", () => {
  // What a person reads when an AI cannot be reached, is missing or refuses: each is about an AI
  // or its service now, never about "the connection" of the form that no longer exists.
  const words = /connexion|connection|verbindung|conexi/i;
  const keys = [
    "errors.noConnection", "errors.modelUnreachable", "errors.modelOnlyThought", "errors.modelAuthRefused",
    "errors.modelNotFound", "errors.notFound.connection", "errors.briefTooLong", "errors.cardTooLong",
    "errors.contextTooSmall", "chat.message.cutAtCeiling", "chat.modelSilent.settingsLink",
    "cards.startChatModal.noConnectionOption", "cards.startChatModal.noConnectionWarning",
    "settings.defaultConnectionLabel",
  ];

  it.each([["en", en], ["fr", fr], ["de", de], ["es", es]])("are gone from the sentences about an AI, in %s", (_name, locale) => {
    const entries = new Map(flatten(locale));
    expect(keys.filter((k) => words.test(String(entries.get(k))))).toEqual([]);
  });

  it("send the person to My AIs by that name", () => {
    expect(new Map(flatten(en)).get("chat.modelSilent.settingsLink")).toBe("My AIs");
    expect(new Map(flatten(fr)).get("chat.modelSilent.settingsLink")).toBe("Mes IA");
  });

  it("leave nothing of the old form behind", () => {
    const left = flatten(en).map(([k]) => k).filter((k) => /^connections\.(benchmarkResult|temperatureHint)$|^settings\.(connectionsTitle|emptyState)/.test(k));
    expect(left).toEqual([]);
  });
});

describe("an edition's own wording", () => {
  const MARK = "@anna";
  const languages = { en, fr, de, es };

  it("an edition variant exists in every language or in none, and beside its common key", () => {
    const variants = (locale: object) =>
      flatten(locale).map(([key]) => key).filter((key) => key.endsWith(MARK));
    const wanted = variants(en);
    expect(wanted.length).toBeGreaterThan(0);
    for (const [name, locale] of Object.entries(languages)) {
      expect(variants(locale).sort(), name).toEqual([...wanted].sort());
      const keys = new Set(flatten(locale).map(([key]) => key));
      const alone = wanted.filter((key) => !keys.has(key.slice(0, -MARK.length)));
      expect(alone, name).toEqual([]);
    }
  });

  // Where the common sentence of a count has a form for one, the own wording has both: with one of them
  // missing, a count would be said with the common words, or one call as several.
  it("an edition variant of a count has the forms of the common sentence", () => {
    for (const [name, locale] of Object.entries(languages)) {
      const keys = new Set(flatten(locale).map(([key]) => key));
      const counts = [...keys].filter((key) => key.endsWith("_one")).map((key) => key.slice(0, -"_one".length));
      expect(counts.length).toBeGreaterThan(50);
      expect(counts.filter((key) => keys.has(key + MARK) !== keys.has(`${key}_one${MARK}`)), name).toEqual([]);
    }
  });

  // What the browser edition alone says: its own variants, its own block, and what its storage refuses.
  const own = (locale: object) => flatten(locale).filter(([key]) =>
    key.endsWith(MARK) || key.startsWith("anna.") || /^errors\.(incomplete|valueTooLarge|tooLargeToKeep\..+|storageFull|storageBusy|conflict|schema|unavailable|windowClosed)$/.test(key));

  // This edition has no server of its own, no services, no keys and no prices in dollars.
  const elsewhere = {
    en: /(?<!\p{L})(servers?|services?|keys?|dollars?)(?!\p{L})|\$/iu,
    fr: /(?<!\p{L})(serveurs?|services?|clés?|clefs?|dollars?)(?!\p{L})|\$/iu,
    de: /(?<!\p{L})(server|dienst|dienste|diensten|schlüssel|dollar)(?!\p{L})|\$/iu,
    es: /(?<!\p{L})(servidor|servidores|servicios?|claves?|dólar|dólares)(?!\p{L})|\$/iu,
  };

  it.each(Object.entries(languages))("speaks of no server, service, key or dollar, in %s", (name, locale) => {
    const said = own(locale);
    expect(said.length).toBeGreaterThan(0);
    const pattern = elsewhere[name as keyof typeof elsewhere];
    expect(said.filter(([, v]) => pattern.test(String(v))).map(([k]) => k)).toEqual([]);
  });
});
