import { expect, test } from "vitest";
import en from "./locales/en.json";
import { translate } from "./translate";
import { translatorFor, variantOf } from "./variant";

const has = (known: string[]) => (key: string) => known.includes(key);

test("the anna edition reads its own wording when there is one, and the common one otherwise", () => {
  const known = has(["nav.tagline", "nav.tagline@anna", "nav.other"]);
  expect(variantOf("nav.tagline", "anna", known)).toBe("nav.tagline@anna");
  expect(variantOf("nav.other", "anna", known)).toBe("nav.other");
  expect(variantOf("nav.unknown", "anna", known)).toBe("nav.unknown");
});

test("the self-hosted edition never reads a variant", () => {
  const known = has(["nav.tagline", "nav.tagline@anna"]);
  expect(variantOf("nav.tagline", "http", known)).toBe("nav.tagline");
});

test("the self-hosted edition says each sentence the browser edition has its own wording of in the common words", () => {
  const flatten = (obj: object, prefix = ""): string[] =>
    Object.entries(obj).flatMap(([key, value]) => (typeof value === "object" ? flatten(value, `${prefix}${key}.`) : [`${prefix}${key}`]));
  const own = flatten(en).filter((key) => key.endsWith("@anna")).map((key) => key.slice(0, -"@anna".length));
  expect(own.filter((key) => key.startsWith("spending.")).length).toBeGreaterThan(15);
  for (const locale of ["en", "fr", "de", "es"] as const) {
    for (const key of own) {
      expect(translatorFor(locale, "http")(key), `${locale} ${key}`).toBe(translate(locale, key));
      // A count of one reads the form the common sentence has for it, never another edition's.
      const counted = key.replace(/_one$/, "");
      expect(translatorFor(locale, "http")(counted, { count: 1 }), `${locale} ${counted}`).toBe(translate(locale, counted, { count: 1 }));
      expect(translatorFor(locale, "anna")(key), `${locale} ${key}`).toBe(translate(locale, `${key}@anna`));
    }
  }
});

test("the display settings say where each edition keeps them", () => {
  for (const locale of ["en", "fr", "de", "es"] as const) {
    for (const key of ["display.settingsTitle", "display.perDevice"]) {
      expect(translatorFor(locale, "http")(key), `${locale} ${key}`).toBe(translate(locale, key));
      expect(translatorFor(locale, "anna")(key), `${locale} ${key}`).toBe(translate(locale, `${key}@anna`));
      expect(translate(locale, `${key}@anna`), `${locale} ${key}`).not.toBe(translate(locale, key));
    }
  }
  // The self-hosted edition keeps them on the device, the browser edition by kind of screen.
  expect(translatorFor("fr", "http")("display.settingsTitle")).toBe("Affichage · sur cet appareil");
  expect(translatorFor("fr", "anna")("display.settingsTitle")).toBe("Affichage · par type d'écran");
});

test("a count takes the form of one of an edition's own wording, as of the common one", () => {
  const one = { count: 1, first: "May 3", last: "May 3" };
  expect(translatorFor("en", "anna")("spending.clear.count", one)).toBe(translate("en", "spending.clear.count_one@anna", one));
  expect(translatorFor("en", "anna")("spending.clear.count", one)).toMatch(/^1 call, on May 3\..* your characters /);
  expect(translatorFor("en", "http")("spending.clear.count", one)).toMatch(/^1 call, on May 3\..* your AIs /);
  // Zero is one in French.
  expect(translatorFor("fr", "anna")("spending.clear.count", { ...one, count: 0 })).toMatch(/^1 appel, /);
  expect(translatorFor("en", "anna")("spending.clear.count", { ...one, count: 2 })).toMatch(/^2 calls, from /);
});

test("the translator an edition is given reads that edition's wording", () => {
  expect(translatorFor("fr", "anna")("nav.tagline")).toBe(translate("fr", "nav.tagline@anna"));
  expect(translatorFor("fr", "http")("nav.tagline")).toBe(translate("fr", "nav.tagline"));
  expect(translate("fr", "nav.tagline@anna")).not.toBe(translate("fr", "nav.tagline"));
});
