import { data } from "@/data";
import type { Locale } from "./config";
import { translatorFor, type Translate } from "./variant";

/** How the page speaks in the edition it was built as: the page and its start failure both ask
 *  here, so that neither can be handed another edition's wording. */
export function pageTranslator(locale: Locale): Translate {
  return translatorFor(locale, data.edition);
}
