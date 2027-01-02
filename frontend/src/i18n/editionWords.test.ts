import type { Plugin } from "vite";
import { expect, test } from "vitest";
import { editionPlugins, withoutAnnaWords } from "../../vite.config";
import de from "./locales/de.json";
import en from "./locales/en.json";
import es from "./locales/es.json";
import fr from "./locales/fr.json";

const keysOf = (words: object, prefix = ""): string[] =>
  Object.entries(words).flatMap(([key, value]) => (typeof value === "object" ? keysOf(value, `${prefix}${key}.`) : [`${prefix}${key}`]));
const LANGUAGES = { en, fr, de, es };
/** Said by the browser edition alone: its own wording of a common sentence, and the block of what it alone has to say. */
const isOwn = (key: string) => key.endsWith("@anna") || key.startsWith("anna.");

test("a language file without the browser edition's own wording keeps every other sentence as it is", () => {
  for (const [locale, words] of Object.entries(LANGUAGES)) {
    const all = keysOf(words);
    expect(all.filter((key) => key.endsWith("@anna")).length, locale).toBeGreaterThan(40);
    expect(all.filter((key) => key.startsWith("anna.")).length, locale).toBeGreaterThan(10);
    expect(keysOf(withoutAnnaWords(words)), locale).toEqual(all.filter((key) => !isOwn(key)));
    expect(withoutAnnaWords(words).spending.title, locale).toBe(words.spending.title);
  }
});

/** Each sentence of some words, by its key. */
const sayings = (words: object, prefix = ""): [string, string][] =>
  Object.entries(words).flatMap(([key, value]) => (typeof value === "object" ? sayings(value, `${prefix}${key}.`) : [[`${prefix}${key}`, value as string] as [string, string]]));

test("no sentence of the self-hosted edition names Energy, which is the platform's", () => {
  for (const [locale, words] of Object.entries(LANGUAGES)) {
    expect(sayings(withoutAnnaWords(words)).filter(([, said]) => /energy/i.test(said)), locale).toEqual([]);
  }
});

test("no sentence says how often the person's Energy is renewed, which the platform changes and the page cannot know", () => {
  const PERIOD = /(?<!\p{L})((every|each|per|a|chaque|par|tous les|toutes les|jeden?|pro|im|cada|al|por|todos los|todas las) (days?|weeks?|months?|jours?|semaines?|mois|tage?|wochen?|monate?|días?|semanas?|mes|meses)|daily|weekly|monthly|quotidien\p{L}*|hebdomadaire\p{L}*|mensuel\p{L}*|täglich|wöchentlich|monatlich|diari\p{L}*|semanal\p{L}*|mensual\p{L}*)(?!\p{L})/iu;
  for (const [locale, words] of Object.entries(LANGUAGES)) {
    expect(sayings(words).filter(([, said]) => /energy/i.test(said) && PERIOD.test(said)), locale).toEqual([]);
  }
});

/** What a build of the edition makes of a file as it reads it. */
function built(anna: boolean, id: string, code: string): string {
  let out = code;
  for (const plugin of editionPlugins(anna) as Plugin[]) {
    const transform = typeof plugin.transform === "function" ? plugin.transform : plugin.transform?.handler;
    const done = transform?.call({} as never, out, id, {} as never) as { code: string } | string | null | undefined;
    if (done) out = typeof done === "string" ? done : done.code;
  }
  return out;
}

test("the self-hosted build reads its language files without them, and the browser edition's reads them whole", () => {
  const file = "/repo/frontend/src/i18n/locales/fr.json";
  const code = JSON.stringify(fr);
  expect(keysOf(JSON.parse(built(false, file, code))).some(isOwn)).toBe(false);
  expect(built(true, file, code)).toBe(code);
  // Another file is no language file.
  const other = JSON.stringify({ "said@anna": "kept" });
  expect(built(false, "/repo/integrations/anna/platform.json", other)).toBe(other);
});
