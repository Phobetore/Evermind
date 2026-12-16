import type { Locale } from "./config";

/** Words the browser edition has no use for, in each language: "My AIs", a server or a service, one
 *  AI among several, a price. It has one AI, the platform's, which its sentences call "the AI" or
 *  "the model": "an AI", "this AI" or "another model" speak of a choice nobody has there. Read by the
 *  test of its sentences and by the one that opens its screens. */
export const NOT_HERE: Record<Locale, RegExp> = {
  en: /(?<!\p{L})(AIs|servers?|services?|(an|this|that|another|other|each|every|which|your|small|paid) AI|(this|another|other) model|prices?|costs?|paid|dearest|dearer)(?!\p{L})|\$/iu,
  fr: /(?<!\p{L})(serveurs?|services?|(une|cette|votre|chaque|quelle|autre|petite|mes|les|des|vos|ces|ses) IA|(ce|autre) modèle|prix|coûts?|coûte|coûtent|payante?|plus cher)(?!\p{L})|\$/iu,
  de: /(?<!\p{L})(KIs|KI-Modelle|servern?|dienste?n?|(eine|einer|diese|dieser|jede|jeder|andere|anderen|welche|ihre|ihrer|kleine) KI|(dieses|dieser|anderes) Modells?|preise?n?|kostet|kosten|kostenpflichtige?n?|teurer|teuersten)(?!\p{L})|\$/iu,
  es: /(?<!\p{L})(servidor|servidores|servicios?|(una|esta|otra|cada|qué|mis|las|unas|sus|estas) IA|(este|otro) modelo|precios?|cuesta|cuestan|costes?|caro|cara|de pago)(?!\p{L})|\$/iu,
};
