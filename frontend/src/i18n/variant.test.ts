import { expect, test } from "vitest";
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

test("the translator an edition is given reads that edition's wording", () => {
  expect(translatorFor("fr", "anna")("nav.tagline")).toBe(translate("fr", "nav.tagline@anna"));
  expect(translatorFor("fr", "http")("nav.tagline")).toBe(translate("fr", "nav.tagline"));
  expect(translate("fr", "nav.tagline@anna")).not.toBe(translate("fr", "nav.tagline"));
});
