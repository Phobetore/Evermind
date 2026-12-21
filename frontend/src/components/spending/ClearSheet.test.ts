import de from "@/i18n/locales/de.json";
import en from "@/i18n/locales/en.json";
import es from "@/i18n/locales/es.json";
import fr from "@/i18n/locales/fr.json";
import { describe, expect, test } from "vitest";

/** What follows a sentence's first: what it says beyond the calls it counts. */
const beyondTheCount = (sentence: string) => sentence.slice(sentence.indexOf(". ") + 2);

describe("what the clearing says goes", () => {
  // One window says one of the three as its choice changes: they end alike, or they seem to
  // say two different things of what stays.
  test.each([["en", en], ["fr", fr], ["de", de], ["es", es]] as const)(
    "one call, calls of one day and calls of several days end alike, in %s",
    (_, words) => {
      const clear = words.spending.clear;
      for (const { count, count_one, countSameDay } of [
        clear, { count: clear["count@anna"], count_one: clear["count_one@anna"], countSameDay: clear["countSameDay@anna"] },
      ]) {
        expect(beyondTheCount(count_one)).toBe(beyondTheCount(count));
        expect(beyondTheCount(countSameDay)).toBe(beyondTheCount(count));
      }
    },
  );
});
