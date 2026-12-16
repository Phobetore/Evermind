import type { Locale } from "./config";

/** Words the browser edition has no use for, in each language: "My AIs", a server or a service, one
 *  AI among several or one to choose, a price. It has one AI, the platform's, which its sentences
 *  call "the AI" or "the model": "an AI", "this AI", "your models", "the AI you choose" or "switch
 *  models" speak of a choice nobody has there. Read by the test of its sentences and by the one that
 *  opens its screens. */
export const NOT_HERE: Record<Locale, RegExp> = {
  en: /(?<!\p{L})(AIs|servers?|services?|(an|this|that|another|other|each|every|which|your|small|paid|different) AI|(this|another|other|which|your|different) models?|(AI|models?) (of your choice|you choose)|(switch|change|choose|pick) (the |your |an? )?(models?|AI)|prices?|costs?|paid|dearest|dearer)(?!\p{L})|\$/iu,
  fr: /(?<!\p{L})(serveurs?|services?|(une|cette|votre|chaque|quelle|autres?|petite|mes|les|des|vos|ces|ses) IA|(ces?|votre|vos|quels?|autres?) modèles?|(IA|modèles?) (de votre choix|que vous choisissez)|(changez|changer|choisissez|choisir) (de |d'|le |la |l'|une? |votre )?(modèles?|IA)|prix|coûts?|coûte|coûtent|payante?|plus cher)(?!\p{L})|\$/iu,
  de: /(?<!\p{L})(KIs|KI-Modelle|server\p{L}*|dienste?n?|(eine|einer|diese|dieser|jede|jeder|andere|anderen|welche|ihre|ihrer|kleine) KI|(dieses|dieser|anderes|andere|anderen|welches|ihr|ihre|ihrem) Modell(e|en|s)?|(KI|Modells?) Ihrer Wahl|(wechseln|wählen|ändern) Sie (das |die |eine? )?(Modell|KI)|preise?n?|kostet|kosten|kostenpflichtige?n?|teurer|teuersten)(?!\p{L})|\$/iu,
  es: /(?<!\p{L})(servidor|servidores|servicios?|(una|esta|otras?|cada|qué|mis|las|unas|sus|estas) IA|(este|estos|otros?|qué|sus?) modelos?|(IA|modelos?) (que elija|de su elección)|(cambie|cambiar|elija|elegir) (de |el |la |una? )?(modelos?|IA)|precios?|cuesta|cuestan|costes?|caro|cara|de pago)(?!\p{L})|\$/iu,
};
