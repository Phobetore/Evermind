import type { Locale } from "./config";
import { says, translate } from "./translate";

export type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** The key whose sentence an edition reads: `<key>@anna` when that edition has its own wording
 *  for it, the common key otherwise. The self-hosted edition never reads a variant. */
export function variantOf(key: string, edition: "http" | "anna", has: (key: string) => boolean): string {
  const own = `${key}@anna`;
  return edition === "anna" && has(own) ? own : key;
}

/** How a language speaks in an edition: one place, so that the page and its start failure agree.
 *  A variant counts only where the language says it itself: it is in every language or in none. */
export function translatorFor(locale: Locale, edition: "http" | "anna"): Translate {
  return (key, vars) => translate(locale, variantOf(key, edition, (own) => says(locale, own)), vars);
}
