import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { DataError } from "@/data/errors";
import { StartFailure } from "@/StartFailure";
import { I18nProvider, useI18n } from "./I18nProvider";
import { pageTranslator } from "./page";
import { translate } from "./translate";

// The edition the page is built as, changed by each test.
const built = vi.hoisted(() => ({ data: { edition: "http" as "http" | "anna" } }));
vi.mock("@/data", () => built);

function Tagline() {
  return useI18n().t("nav.tagline");
}

test("the page built as the browser edition speaks that edition's wording", () => {
  built.data.edition = "anna";
  expect(pageTranslator("fr")("nav.tagline")).toBe(translate("fr", "nav.tagline@anna"));
  expect(translate("fr", "nav.tagline@anna")).not.toBe(translate("fr", "nav.tagline"));
});

test("the page built as the self-hosted edition speaks the common wording", () => {
  built.data.edition = "http";
  expect(pageTranslator("fr")("nav.tagline")).toBe(translate("fr", "nav.tagline"));
});

test("the language provider speaks the edition the page is built as", () => {
  built.data.edition = "anna";
  const anna = renderToString(createElement(I18nProvider, { initialLocale: "fr", children: createElement(Tagline) }));
  expect(anna).toBe(translate("fr", "nav.tagline@anna"));
  built.data.edition = "http";
  const http = renderToString(createElement(I18nProvider, { initialLocale: "fr", children: createElement(Tagline) }));
  expect(http).toBe(translate("fr", "nav.tagline"));
});

test("a start that fails speaks the edition the page is built as", () => {
  const error = new DataError("unreachable", { kind: "network" });
  built.data.edition = "anna";
  const anna = renderToString(createElement(StartFailure, { error, locale: "de" }));
  expect(anna).toContain(translate("de", "errors.unreachable@anna"));
  built.data.edition = "http";
  const http = renderToString(createElement(StartFailure, { error, locale: "de" }));
  expect(http).toContain(translate("de", "errors.unreachable"));
});

test("a brief the browser edition cannot take says what helps there, and never sends the person to My AIs", () => {
  const elsewhere = { en: /My AIs|choose an AI|this AI/i, fr: /Mes IA|choisissez une IA|cette IA/i, de: /Meine KIs|wählen Sie eine KI|diese KI/i, es: /Mis IA|elija una IA|esta IA/i };
  const said = { needed: 19100, context: 16384 };
  for (const locale of ["en", "fr", "de", "es"] as const) {
    for (const key of ["errors.briefTooLong", "errors.cardTooLong", "errors.contextTooSmall"]) {
      built.data.edition = "http";
      expect(pageTranslator(locale)(key, said), `${locale} ${key}`).toMatch(elsewhere[locale]);
      built.data.edition = "anna";
      const anna = pageTranslator(locale)(key, said);
      expect(anna, `${locale} ${key}`).not.toMatch(elsewhere[locale]);
      expect(anna, `${locale} ${key}`).toBe(translate(locale, `${key}@anna`, said));
    }
  }
});
