import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { DataError } from "@/data/errors";
import { LOCALES, type Locale } from "@/i18n/config";
import { says } from "@/i18n/translate";
import { translatorFor } from "@/i18n/variant";
import { describeFailure } from "./errors";
import { importFailure } from "./importWords";

const backend = (path: string) => readFileSync(new URL(`../../../backend/app/${path}`, import.meta.url), "utf8");
/** Every kind of refusal and of failure the server has for an import. */
const kinds = [...backend("errors.py").matchAll(/^IMPORT_[A-Z_]+ = "(import_[a-z_]+)"$/gm)].map(([, kind]) => kind);

const plain = (sentence: string) => sentence.replace(/[\u2068\u2069]/g, "").replace(/[\u00a0\u202f]/g, " ");
/** What the page says of a failure, its names as a reader sees them. */
const said = (kind: string, params?: Record<string, number | string>, names: string[] = [], locale: Locale = "en") =>
  plain(importFailure(new DataError("The server's own words.", { kind, params }), translatorFor(locale, "http"), locale, names.map((name) => ({ name, size: 12 }))));

describe("what is said of an import that was refused, or that failed", () => {
  test("every kind the server has for one has a sentence of its own in each language", () => {
    expect(kinds).toHaveLength(15);
    const keys = kinds.map((kind) => describeFailure({ kind, message: "The server's own words." }, (key) => key));
    expect(keys.filter((key) => !key.startsWith("errors.import."))).toEqual([]);
    expect(new Set(keys).size).toBe(kinds.length);
    for (const locale of LOCALES) expect(keys.filter((key) => !says(locale, key)), locale).toEqual([]);
  });

  // With all that the format says each may bring, and with nothing but what is always there.
  test("no sentence is left with a name unfilled, nor holds a word of the server's", () => {
    const params: Record<string, Record<string, number | string>[]> = {
      import_not_evermind: [{ file: 1 }],
      import_newer: [{ version: 7, file: 1 }],
      import_mixed: [{ file: 2 }],
      import_parts_missing: [{ missing: "2", count: 1 }, { missing: "2, 4-6", count: 4 }, { missing: "2", count: 1, more: 1 }, { missing: "2-3", count: 2, more: 1 }],
      import_part_cut: [{ part: 2 }],
      import_no_room: [{}, { to_free: 1_240_000 }],
      import_damaged: [
        {}, { file: 1 }, { part: 2 }, { part: 2, files: "1, 4" },
        ...["settings", "image", "persona", "character", "conversation", "message", "fact", "summary"].flatMap((what): Record<string, number | string>[] =>
          [{ part: 1, what }, { part: 1, what, name: "Vane" }]),
        { part: 1, what: "conversation", character: "Vane" }, { part: 1, what: "fact", character: "Vane" },
      ],
    };
    for (const locale of LOCALES) {
      for (const kind of kinds) {
        for (const names of [[], ["a.evermind"], ["a.evermind", "b.evermind"]]) {
          for (const given of params[kind] ?? [{}]) {
            const sentence = said(kind, given, names, locale);
            expect(sentence, `${kind} ${JSON.stringify(given)} in ${locale}`).not.toMatch(/[{}]|errors\.|undefined|The server's own words/);
            expect(sentence, `${kind} in ${locale}`).toMatch(/[.»”"]$/);
          }
        }
      }
    }
  });

  test("the file that is not one is named as the person named it, when this page sent it", () => {
    expect(said("import_not_evermind", { file: 2 }, ["a.evermind", "holiday.zip"])).toMatch(/^"holiday\.zip" is not an Evermind export\./);
    expect(said("import_not_evermind", { file: 2 })).toMatch(/^One of the files you chose is not an Evermind export\./);
    expect(said("import_mixed", { file: 2 }, ["a.evermind", "old.evermind"])).toMatch(/^"old\.evermind" is not part of the same export/);
    expect(said("import_mixed", { file: 2 })).toMatch(/^The files you chose are not all parts of the same export\./);
  });

  // Downloads cut at their very start leave such files on a phone, under the right name.
  test("an empty file under the name of an export is a download that stopped, and any other empty file is no export", () => {
    const sent = (name: string, size: number) => plain(importFailure(
      new DataError("", { kind: "import_not_evermind", params: { file: 2 } }), translatorFor("en", "http"), "en", [{ name: "a.evermind", size: 12 }, { name, size }]));
    expect(sent("b.evermind", 0)).toBe('"b.evermind" is empty: its download probably stopped before the end. Download it again on Anna, then try again.');
    expect(sent("B (1).EVERMIND", 0)).toMatch(/^"B \(1\)\.EVERMIND" is empty:/);
    expect(sent("b.evermind.zip", 0)).toMatch(/is not an Evermind export/);
    expect(sent("b.evermind", 12)).toMatch(/is not an Evermind export/);
    const named = importFailure(new DataError("", { kind: "import_not_evermind", params: { file: 1 } }), translatorFor("en", "http"), "en", [{ name: "קובץ.evermind", size: 0 }]);
    expect(named).toContain("\u2068קובץ.evermind\u2069");
    for (const locale of LOCALES) expect(importFailure(new DataError("", { kind: "import_not_evermind", params: { file: 1 } }), translatorFor(locale, "http"), locale, [{ name: "a.evermind", size: 0 }])).not.toMatch(/[{}]|errors\./);
  });

  test("a name written right to left leaves the sentence around it where it is", () => {
    const sentence = importFailure(new DataError("", { kind: "import_not_evermind", params: { file: 1 } }), translatorFor("en", "http"), "en", [{ name: "קובץ.zip", size: 12 }]);
    expect(sentence).toContain("\u2068קובץ.zip\u2069");
    const mixed = importFailure(new DataError("", { kind: "import_mixed", params: { file: 1 } }), translatorFor("en", "http"), "en", [{ name: "קובץ.evermind", size: 12 }]);
    expect(mixed).toContain("\u2068קובץ.evermind\u2069");
    const damaged = importFailure(new DataError("", { kind: "import_damaged", params: { what: "persona", name: "דן" } }), translatorFor("en", "http"), "en", []);
    expect(damaged).toContain("\u2068דן\u2069");
  });

  test("the version of the format is not one of Evermind, and is not shown", () => {
    expect(said("import_newer", { version: 7, file: 1 })).not.toContain("7");
  });

  test("the parts that are missing are numbered, and said to be perhaps not all", () => {
    expect(said("import_parts_missing", { missing: "2", count: 1 })).toBe("Part 2 of this export is missing. Choose all of its parts together.");
    expect(said("import_parts_missing", { missing: "2, 4-6", count: 4 })).toBe("Parts 2, 4-6 of this export are missing. Choose all of its parts together.");
    expect(said("import_parts_missing", { missing: "2", count: 1, more: 1 })).toBe("Part 2 of this export is missing, and perhaps others. Choose all of its parts together.");
    expect(said("import_parts_missing", { missing: "2", count: 1 }, [], "fr")).toBe("Il manque la partie 2 de cet export. Choisissez toutes ses parties ensemble.");
  });

  test("a file sent alone is not called a part", () => {
    expect(said("import_part_cut", { part: 1 }, ["a.evermind"])).toMatch(/^This file is incomplete:/);
    expect(said("import_part_cut", { part: 2 }, ["a.evermind", "b.evermind"])).toMatch(/^Part 2 is incomplete:/);
    expect(said("import_part_cut", { part: 1 })).toMatch(/^Part 1 is incomplete:/);
  });

  test("the room to free is told in the thousands a disk is counted in, and never less than it takes", () => {
    expect(said("import_no_room", { to_free: 1_240_000 })).toMatch(/Free at least 1\.3 MB, then try again\.$/);
    expect(said("import_no_room", { to_free: 1_240_000 }, [], "fr")).toMatch(/Libérez au moins 1,3 Mo, puis recommencez\.$/);
    expect(said("import_no_room", { to_free: 1_834_000_000 })).toMatch(/Free at least 1\.9 GB, then try again\.$/);
    expect(said("import_no_room", { to_free: 1_834_000_000 }, [], "fr")).toMatch(/Libérez au moins 1,9 Go, puis recommencez\.$/);
    expect(said("import_no_room", { to_free: 1_000_000_001 })).toMatch(/Free at least 1\.1 GB/);
    expect(said("import_no_room", { to_free: 999_950_000 })).toMatch(/Free at least 1 GB/);
    expect(said("import_no_room", { to_free: 999_850_000 })).toMatch(/Free at least 999\.9 MB/);
    expect(said("import_no_room")).toMatch(/Free some, then try again\.$/);
  });

  test("an import in the way that can be shown is not one to wait for", () => {
    const t = translatorFor("en", "http");
    const error = new DataError("", { kind: "import_running", id: "i1" });
    expect(importFailure(error, t, "en", [])).toBe("Another import is not finished.");
    expect(said("import_running")).toBe("Another import is not finished. Wait until it is, then try again.");
  });

  test("a damaged export says where it is, by what a person knows of it", () => {
    const whole = "This export is damaged, and Evermind cannot read it. Prepare a new one on Anna.";
    const where = (params: Record<string, string>) => said("import_damaged", { part: 1, ...params }).replace(whole, "").trim();
    for (const what of ["conversation", "message", "fact", "summary"]) {
      expect(where({ what, name: "The storm" }), what).toBe('The problem is in the conversation "The storm".');
      expect(where({ what, character: "Vane" }), what).toBe("The problem is in a conversation with Vane.");
      expect(where({ what }), what).toBe("");
    }
    expect(where({ what: "character", name: "Vane" })).toBe('The problem is in the character "Vane".');
    expect(where({ what: "persona", name: "Tom" })).toBe('The problem is in the persona "Tom".');
    expect(where({ what: "image" })).toBe("");
    expect(where({ what: "constructor", name: "x" })).toBe("");
    expect(said("import_damaged", { part: 2, files: "1, 4" })).toBe("Part 2 was chosen more than once, and these files differ. Keep only one of them.");
  });

  test("what is no failure of an import says what any such failure does", () => {
    expect(said("network")).toBe("Evermind is not answering. Is it still running?");
    expect(plain(importFailure(new TypeError("x is undefined"), translatorFor("en", "http"), "en", []))).toBe("The import could not be finished. Try again.");
  });

  test("the time an import waits for an answer is the server's", () => {
    expect(backend("services/imports.py")).toMatch(/^READY_KEPT_S = 30 \* 60$/m);
    for (const locale of LOCALES) expect(said("import_expired", undefined, [], locale)).toContain("30");
  });
});
