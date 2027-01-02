import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { describeFailure } from "@/lib/errors";
import { NOT_HERE, OF_ENERGY, OF_MONEY } from "./edition.fixture";
import de from "./locales/de.json";
import en from "./locales/en.json";
import es from "./locales/es.json";
import fr from "./locales/fr.json";
import { variantOf } from "./variant";

// The language files are shared by the two editions. What the browser edition shows of them is true
// there, or has its own wording; a sentence it never shows is named here, with what keeps it away.

const languages = { en, fr, de, es };

const flatten = (obj: object, prefix = ""): [string, string][] =>
  Object.entries(obj).flatMap(([key, value]) =>
    value && typeof value === "object" ? flatten(value, `${prefix}${key}.`) : [[`${prefix}${key}`, String(value)] as [string, string]],
  );

const MARK = "@anna";

/** The sentences the browser edition never shows, by what keeps each away. */
const NEVER: Record<string, RegExp> = {
  // `data.connections`: no AI of the person's own, so no page, chip, choice nor ceiling of one. The
  // words of a way back are the ways' page's and Spending's too, with those of a call of no price or free.
  "no AIs of the person's own":
    /^(ai\.(?!add\.back(ToSettings)?$|free$|priceNone$)|chat\.ai\.|chat\.truncated\.|chat\.tooLong$|chat\.unreplied\.(thoughtFixed|letEvermindRetry)$|settings\.defaultConnectionLabel$|characters\.assist\.(connectionSelectTitle|otherWayOrAi)$|cards\.startChatModal\.(aiLabel|noConnectionOption|noConnectionWarning)$|ways\.longRoom\.)/,
  // With no AI to say how much it reads, a way says what it rereads, and no more.
  "no reading capacity told":
    /^ways\.(bar\.|card\.(?!title$|askedOnly|askedAll$)|reading\.(?!lineNoSize)|sheet\.row$|chip\.fullAria)/,
  // What follows is of Spending, each sentence by its name: what the source never gives its screens
  // (data/anna/spending.test.ts), or what they draw only beside an AI of the person's own.
  "no AI whose messages are estimated before one is written": /^money\.(estimate|atLeast|upTo|underACent)$/,
  "no price to type": /^(money\.measuredTyped|spending\.(setPrice|repriced|repriced_one|source\.computed_typed))$/,
  "no key of one's own, which another service bills": /^spending\.(upstream|upstreamUnnamed)$/,
  "no AI of one's computer or network": /^spending\.free\.(pc|network)$/,
  "no AI deleted": /^spending\.gone\.model$/,
  "no page of an AI": /^spending\.link\.ai$/,
  "no cache told": /^spending\.(detail\.(cached|cached_one|atMostWhy)|money\.atMost)$/,
  "no speed test": /^spending\.use\.speed$/,
  "no password": /^(login\.|settings\.access\.|errors\.(locked|wrongPassword|tooLarge|crossOrigin|unknownHost)$)/,
  "no version to look for": /^settings\.about\./,
  "no search by meaning": /^ways\.(exact\.passages|unavailable$)/,
  // Each failure this edition can name is read from its code below.
  "no model's server that could not be reached, refused a key or a name":
    /^(chat\.modelSilent\.|chat\.unreplied\.hostedHint$|errors\.(noConnection|modelUnreachable|modelAuthRefused|modelNotFound|modelTooLong|keyNeeded|serviceInUse|notFound\.(connection|model))$)/,
  "nothing to bring in from elsewhere": /^(settings\.import\.(?!title$)|errors\.import\.)/,
  // A reply that only thought carries no ceiling here, and one cut says which room it filled.
  "no ceiling told of a reply": /^chat\.(unreplied\.thought|message\.cutAtCeiling(Unset)?)$/,
};

/** The sentences it says otherwise for what the common one says wrong there, where no word of
 *  `NOT_HERE` tells. */
const WRONG_THERE: Record<string, string> = {
  "home.importModal.sizeNote": "the file is kept in Anna's storage",
  "chat.panel.facts.description": "the facts sent first are the newest: nothing sorts them by meaning",
  "characters.assist.connectionWait": "the page writes the card itself, and waits with it",
  "errors.unreachable": "nothing the person could have left running",
  "errors.modelError": "what the host says is never shown",
  "display.settingsTitle": "kept by kind of screen, not by device",
  "display.perDevice": "kept by kind of screen, not by device",
  "ways.reminders.hint": "no old passage is looked for",
  "ways.made.readingAll": "read up to what spares the person's Energy, which nothing else on the page says",
  "ways.card.askedAll": "read up to what spares the person's Energy, which nothing else on the page says",
  "settings.autoMemoryHint.after": "what each update takes of the person's Energy, and where it is said, go with how often it comes",
  "ai.free": "an amount is Energy there, nothing of it included",
  "spending.cut.model": "there is one AI, Anna's, and what is told apart is its models",
  "spending.detail.models": "there is one AI, Anna's, and what is told apart is its models",
  "spending.detail.read": "a line is a model's there, not an AI's",
  "spending.freeCalls_one": "what is free is a model, not an AI",
  "spending.free.title": "what is free is a model, not an AI",
  "spending.free.service": "Anna is named as everywhere there, never as a service",
  "spending.outside": "no speed is ever tested",
  "spending.detail.growthWhy": "what a message weighs is Energy, and in German the sentence says it costs",
};

const reasons = Object.entries(NEVER);
const neverShown = (key: string) => reasons.some(([, keys]) => keys.test(key));

/** The words of a sentence, without the names of what is put in it: "{money}" is an amount of Energy. */
const wordsOf = (sentence: string) => sentence.replace(/\{[^}]*\}/g, "{}");

/** The sentences this edition shows in a language, each by its key as this edition reads it. */
function shownIn(locale: object): [key: string, sentence: string][] {
  const entries = new Map(flatten(locale));
  return [...entries.keys()].filter((key) => !key.endsWith(MARK) && !neverShown(key))
    .map((key) => variantOf(key, "anna", (own) => entries.has(own))).map((key) => [key, wordsOf(entries.get(key)!)]);
}

describe("what the browser edition says", () => {
  it.each(Object.entries(languages))("names no AI among several, no server and no price, in %s", (name, locale) => {
    const shown = shownIn(locale);
    expect(shown.length).toBeGreaterThan(500);
    const pattern = NOT_HERE[name as keyof typeof NOT_HERE];
    expect(shown.filter(([key, sentence]) => pattern.test(sentence) && !OF_ENERGY.includes(key))
      .map(([key, sentence]) => `${key}: ${sentence}`)).toEqual([]);
  });

  it("lets a price of Energy be said only by the sentences named, each of which needs it", () => {
    const shown = Object.entries(languages).map(([name, locale]) => [name as keyof typeof NOT_HERE, new Map(shownIn(locale))] as const);
    expect(OF_ENERGY.filter((key) => !shown.every(([, entries]) => entries.has(key))), "never shown, or not its own wording").toEqual([]);
    expect(OF_ENERGY.filter((key) => !shown.some(([name, entries]) => NOT_HERE[name].test(entries.get(key)!))), "needs nothing").toEqual([]);
    expect([...new Set(OF_ENERGY)]).toEqual([...OF_ENERGY]);
  });

  it.each(Object.entries(languages))("names no money and no credits, not even where a price is said, in %s", (name, locale) => {
    const pattern = OF_MONEY[name as keyof typeof OF_MONEY];
    expect(shownIn(locale).filter(([, sentence]) => pattern.test(sentence)).map(([key]) => key)).toEqual([]);
  });

  it.each<[keyof typeof OF_MONEY, string[], string[]]>([
    ["en", ["$2", "2 €", "₹2", "2 dollars", "in EUR", "your credits"], ["your Energy balance in Anna", "at Anna's price", "The story credited to her"]],
    ["fr", ["2 $", "2 euros", "de l'argent", "vos crédits"], ["votre solde d'Energy", "au prix d'Anna", "un bijou argenté"]],
    ["de", ["2 $", "Ihr Guthaben", "Anna-Guthaben", "Ihre Credits", "das Geld"], ["Ihrem Energy-Guthaben in Anna", "zu Annas Preis"]],
    ["es", ["2 $", "2 dólares", "su dinero", "sus créditos"], ["su saldo de Energy", "el precio de Anna"]],
  ])("money and credits are told by their names and signs, and what is left of one's Energy is not, in %s", (name, told, not) => {
    expect(told.filter((sentence) => !OF_MONEY[name].test(sentence))).toEqual([]);
    expect(not.filter((sentence) => OF_MONEY[name].test(sentence))).toEqual([]);
  });

  it.each(Object.entries(languages))("no sentence of the browser edition's Spending says AI, in %s", (_name, locale) => {
    const said = shownIn(locale).filter(([key]) => /^(spending|money)\.|^ai\.(free|priceNone|add\.back)(@|$)/.test(key));
    expect(said.length).toBeGreaterThan(60);
    expect(said.filter(([, sentence]) => /(?<!\p{L})(AIs?|IAs?|KIs?)(?!\p{L})/u.test(sentence)).map(([key, sentence]) => `${key}: ${sentence}`)).toEqual([]);
  });

  it.each<[keyof typeof NOT_HERE, string[], string[]]>([
    ["en", ["2 €", "Pay to go on.", "Payment refused.", "You have run out of credits.", "Buy more.", "You are billed for it."],
      ["Page 2 of 3", "Nothing to repay her kindness."]],
    ["fr", ["2 €", "Vous n'avez plus assez de crédits pour cette réponse.", "Payez pour continuer.", "Il faut payer.", "Un paiement refusé.", "Achetez-en d'autres."],
      ["La page 2 sur 3", "Un autre pays"]],
    ["de", ["2 €", "Zahlen Sie, um fortzufahren.", "Das müssen Sie bezahlen.", "Ihr Guthaben reicht nicht.", "Nicht genug Credits.", "Kaufen Sie mehr."],
      ["Die Zahl der Fakten", "Mehrere Zahlen", "Die Anzahl der Antworten"]],
    ["es", ["2 €", "Pague para continuar.", "Hay que pagar.", "No le quedan créditos.", "Compre más.", "Se le cobrará."],
      ["Página 2 de 3", "Mundos que cobran vida", "Compruebe la conexión."]],
  ])("money, a payment and credits are told among those words, and no word like them, in %s", (name, told, not) => {
    expect(told.filter((sentence) => !NOT_HERE[name].test(sentence))).toEqual([]);
    expect(not.filter((sentence) => NOT_HERE[name].test(sentence))).toEqual([]);
  });

  // A form a line: in the present, the future, the past and the polite order, then the nouns.
  it.each<[keyof typeof NOT_HERE, string[], string]>([
    ["en", [
      "pay pays paying paid payment payments",
      "buy buys buying bought purchase purchases purchased",
      "price prices priced pricing cost costs costing",
      "bill billed charged invoice fee fees refund money cheaper expensive credit credits",
    ], "repay page pages costume creditor feel buyout charge"],
    ["fr", [
      "paie paies payons payez paient paye payes payent",
      "paierai paiera paierons paierez paieront payera payerez paierait",
      "payer payé payée payés payées payant payante payait paiement paiements",
      "achète achètes achetons achetez achètent achètera achèterez achèteront",
      "acheter acheté achetée achetant achat achats",
      "coût coûts coûte coûtent coûtera coûteux facture facturé débité débiter",
      "crédit crédits argent tarif tarifs gratuit gratuite remboursé abonnement",
    ], "pays paysage paysans page paix achevé couteau argenté"],
    ["de", [
      "bezahlen bezahle bezahlt bezahlte zahle zahlst zahlt zahlte gezahlt",
      "Bezahlung Zahlung Zahlungen kostenpflichtig kostenlos kostet kostete",
      "kaufen kaufe kauft kaufte gekauft Kauf Käufe einkaufen",
      "Guthaben Credit Credits Kredit Geld Gebühr Gebühren Abo abgebucht abbuchen",
    ], "Zahl Zahlen Anzahl erzählt gezählt Kostüm Kaution gebührend"],
    ["es", [
      "pago pagas paga pagan pagamos pague paguen pagó",
      "pagará pagarán pagaría pagar pagado pagada pagando",
      "compra compras compran compre compren compró comprará comprarán",
      "comprar comprado comprada cobra cobran cobre cobrará cobrar cobro",
      "cuesta cuestan coste costes costará costó factura facturado",
      "crédito créditos dinero tarifa tarifas gratis reembolso suscripción",
    ], "página páginas comprende comprobar comprueba costumbre pagano"],
  ])("tells each form of paying and of buying, and no word that only looks like one, in %s", (name, forms, not) => {
    const missed = forms.flatMap((line) => line.split(" ")).filter((form) => !NOT_HERE[name].test(form));
    expect(missed).toEqual([]);
    expect(not.split(" ").filter((word) => NOT_HERE[name].test(word))).toEqual([]);
    const orders = { en: "Pay here.", fr: "Payez ici. Chaque réponse se paie.", de: "Zahlen Sie hier. Sie zahlen je Antwort. Es ist zu zahlen.", es: "Pague aquí." };
    expect(orders[name].split(/(?<=\.) /).filter((sentence) => !NOT_HERE[name].test(sentence))).toEqual([]);
  });

  it("says otherwise only what it shows, and what the common sentence would say wrong", () => {
    const keys = flatten(en).map(([key]) => key).filter((key) => key.endsWith(MARK));
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.filter((key) => neverShown(key.slice(0, -MARK.length))), "never shown").toEqual([]);
    const same = keys.filter((key) => Object.values(languages).some((locale) => {
      const entries = new Map(flatten(locale));
      return entries.get(key) === entries.get(key.slice(0, -MARK.length));
    }));
    expect(same, "says the same").toEqual([]);
  });

  // With one wording of its own gone, the common sentence is shown: either the words above tell, in
  // each language, or the sentence is named with what it says wrong.
  it("would not lose a wording of its own unseen", () => {
    const untold = Object.entries(languages).flatMap(([name, locale]) => {
      const entries = flatten(locale);
      const common = new Map(entries);
      return entries.map(([key]) => key).filter((key) => key.endsWith(MARK)).map((key) => key.slice(0, -MARK.length))
        .filter((key) => !NOT_HERE[name as keyof typeof NOT_HERE].test(wordsOf(common.get(key)!)));
    });
    expect([...new Set(untold)].sort()).toEqual(Object.keys(WRONG_THERE).sort());
  });

  it("keeps away only sentences there are", () => {
    const keys = flatten(en).map(([key]) => key);
    expect(reasons.filter(([, named]) => !keys.some((key) => named.test(key))).map(([why]) => why)).toEqual([]);
  });

  // Every word its code holds in quotes, the kinds of its failures among them: a word that is no
  // kind has no sentence of its own, and changes nothing.
  it("has a sentence for each failure its code names, and none of those it never shows", () => {
    const folder = new URL("../data/anna/", import.meta.url);
    const files = readdirSync(folder).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts")).map((name) => new URL(name, folder));
    for (const name of ["service.ts", "cardJob.ts"]) files.push(new URL(`../engine/${name}`, import.meta.url));
    const words = files.flatMap((file) => [...readFileSync(file, "utf8").matchAll(/"([a-z]+(?:_[a-z]+)*)"/g)].map(([, word]) => word));
    const said = new Set(words.map((kind) => describeFailure({ kind }, (key) => key)));
    for (const key of ["anna.memory.paused", "anna.memory.heavy", "errors.modelNoCredit", "errors.windowClosed", "errors.briefTooLong", "errors.replyRepeats", "errors.unreachable"]) {
      expect([...said]).toContain(key);
    }
    expect([...said].filter(neverShown)).toEqual([]);
  });
});
