import type { Locale } from "./config";

/** The sentences that say what an action will take, and those of Spending that say a price, what is free
 *  or what was taken: there they speak of Energy, and have no other way to say it. Each is let through
 *  `NOT_HERE` by its own key, and may still hold none of the words of `OF_MONEY`. */
export const OF_ENERGY: readonly string[] = [
  "anna.cost.ahead",
  "anna.cost.aheadMemory",
  "anna.cost.counting",
  "anna.cost.one",
  "anna.cost.panel",
  "ai.priceNone@anna",
  "spending.free.only@anna",
  "spending.free.service@anna",
  "spending.free.title@anna",
  "spending.freeCalls@anna",
  "spending.freeCalls_one@anna",
  "spending.how.text@anna",
  "spending.money.withUnpriced@anna",
  "spending.money.withUnpriced_one@anna",
  "spending.source.computed_read@anna",
];

/** A line of the page without the words of those sentences, given as the language files write them:
 *  what was put in them stays, which must still be of Energy. */
export function besides(line: string, sentences: readonly string[]): string {
  return sentences.reduce((rest, said) => {
    const words = said.split(/\{[^}]*\}/).map((some) => some.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    return rest.replace(new RegExp(words.join("(.+?)"), "giu"), (_, ...held) => held.slice(0, words.length - 1).join(" "));
  }, line);
}

/** Money by its sign or its name, and credits, which Energy is not: in no sentence of the browser
 *  edition. In German what is left of it is the "Energy-Guthaben", and no other Guthaben. */
export const OF_MONEY: Record<Locale, RegExp> = {
  en: /\p{Sc}|(?<!\p{L})(USD|EUR|euros?|dollars?|money|credits?)(?!\p{L})/iu,
  fr: /\p{Sc}|(?<!\p{L})(USD|EUR|euros?|dollars?|argent|crédits?|credits?)(?!\p{L})/iu,
  de: /\p{Sc}|(?<!\p{L})(USD|EUR|euros?|dollars?|geld|credits?|kredite?|(?<!Energy-)\p{L}*guthaben)(?!\p{L})/iu,
  es: /\p{Sc}|(?<!\p{L})(USD|EUR|euros?|dólar|dólares|dinero|créditos?|credits?)(?!\p{L})/iu,
};

/** Words the browser edition has no use for, in each language: "My AIs", a server or a service, one
 *  AI among several or one to choose, a price, money or a payment. It has one AI, the platform's,
 *  which its sentences call "the AI" or "the model": "an AI", "this AI", "your models", "the AI you
 *  choose" or "switch models" speak of a choice nobody has there. What a reply takes there is the
 *  platform's Energy: never credits, and nothing to pay. The verbs of paying and of buying are told in
 *  each form a sentence of the interface may take, its polite orders first. Read by the test of its sentences and by the
 *  one that opens its screens. */
export const NOT_HERE: Record<Locale, RegExp> = {
  en: /(?<!\p{L})(AIs|servers?|services?|(an|this|that|another|other|each|every|which|your|small|paid|different) AI|(this|another|other|which|your|different) models?|(AI|models?) (of your choice|you choose)|(switch|change|choose|pick) (the |your |an? )?(models?|AI)|pric(e|es|ed|ing)|cost(s|ing|ly)?|paid|pays?|paying|payments?|bill(s|ed|ing)?|charged|invoices?|buys?|buying|bought|purchas\p{L}*|credits?|euros?|dollars?|money|fees?|refund\p{L}*|subscriptions?|cheap\p{L}*|expensive|dearest|dearer)(?!\p{L})|[$€£]/iu,
  fr: /(?<!\p{L})(serveurs?|services?|(une|cette|votre|chaque|quelle|autres?|petite|mes|les|des|vos|ces|ses) IA|(ces?|votre|vos|quels?|autres?) modèles?|(IA|modèles?) (de votre choix|que vous choisissez)|(changez|changer|choisissez|choisir) (de |d'|le |la |l'|une? |votre )?(modèles?|IA)|prix|coût\p{L}*|pay(?!s)\p{L}*|paie\p{L}*|factur\p{L}*|débit(er|ez|é\p{L}*)|ach[eè]t\p{L}*|achats?|crédits?|euros?|dollars?|argent|tarifs?|gratuit\p{L}*|rembours\p{L}*|abonne\p{L}*|(plus|moins) chers?)(?!\p{L})|[$€£]/iu,
  de: /(?<!\p{L})(KIs|KI-Modelle|server\p{L}*|dienste?n?|(eine|einer|diese|dieser|jede|jeder|andere|anderen|welche|ihre|ihrer|kleine) KI|(dieses|dieser|anderes|andere|anderen|welches|ihr|ihre|ihrem) Modell(e|en|s)?|(KI|Modells?) Ihrer Wahl|(wechseln|wählen|ändern) Sie (das |die |eine? )?(Modell|KI)|preise?n?|kostet\p{L}*|kosten\p{L}*|zahlen Sie|(Sie|wir|zu) zahlen|zahlen (müssen|können|wollen|sollen)|(ge|ein)?zahl(e|st|t|te|ten)|einzahlen|bezahl\p{L}*|zahlung\p{L}*|\p{L}*kauf\p{L}*|\p{L}*käufe\p{L}*|abgebucht|abbuch\p{L}*|guthaben|credits?|kredite?|euros?|dollars?|geld|gebühr(en)?|abos?|abonnements?|teurer|teuersten)(?!\p{L})|[$€£]/iu,
  es: /(?<!\p{L})(servidor|servidores|servicios?|(una|esta|otras?|cada|qué|mis|las|unas|sus|estas) IA|(este|estos|otros?|qué|sus?) modelos?|(IA|modelos?) (que elija|de su elección)|(cambie|cambiar|elija|elegir) (de |el |la |una? )?(modelos?|IA)|precios?|cuesta|cuestan|cost(es?|ar\p{L}*|ó|ad[oa]|os[oa])|caros?|caras?|pag(ar\p{L}*|aba\p{L}*|u[eé]\p{L}*|as?|an|amos|os?|ó|ad[oa]s?|ando)|cobr\p{L}*(?! vida)|factur\p{L}*|compr(ar\p{L}*|aba\p{L}*|e|es|en|é|as?|an|amos|os?|ó|ad[oa]s?|ando)|créditos?|euros?|dólar|dólares|dinero|tarifas?|gratis|gratuit\p{L}*|reembols\p{L}*|suscripci\p{L}*|barat[oa]s?)(?!\p{L})|[$€£]/iu,
};
