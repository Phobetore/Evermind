import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { describeFailure } from "@/lib/errors";
import { NOT_HERE } from "./edition.fixture";
import de from "./locales/de.json";
import en from "./locales/en.json";
import es from "./locales/es.json";
import fr from "./locales/fr.json";
import { variantOf } from "./variant";

// The language files are shared by the two editions. What the browser edition shows of them is true
// there, or has its own wording; a sentence it never shows is named here, with what keeps it away.

const languages = { en, fr, de, es };

const flatten = (obj: object, prefix = ""): [string, string][] =>
  Object.entries(obj).flatMap(([key, value]) =>
    value && typeof value === "object" ? flatten(value, `${prefix}${key}.`) : [[`${prefix}${key}`, String(value)] as [string, string]],
  );

const MARK = "@anna";

/** The sentences the browser edition never shows, by what keeps each away. */
const NEVER: Record<string, RegExp> = {
  // `data.connections`: no AI of the person's own, so no page, chip, choice nor ceiling of one. The
  // words of the way back to Settings are the ways' page's too.
  "no AIs of the person's own":
    /^(ai\.(?!add\.backToSettings$)|chat\.ai\.|chat\.truncated\.|chat\.tooLong$|chat\.unreplied\.(thoughtFixed|letEvermindRetry)$|settings\.defaultConnectionLabel$|characters\.assist\.connectionSelectTitle$|cards\.startChatModal\.(aiLabel|noConnectionOption|noConnectionWarning)$|ways\.longRoom\.)/,
  // With no AI to say how much it reads, a way says what it rereads, and no more.
  "no reading capacity told":
    /^ways\.(bar\.|card\.(?!title$|askedOnly|askedAll$)|reading\.(?!lineNoSize)|sheet\.row$|chip\.fullAria)/,
  "no Spending and no price": /^(money|spending)\./,
  "no password": /^(login\.|settings\.access\.|errors\.(locked|wrongPassword|tooLarge|crossOrigin|unknownHost)$)/,
  "no version to look for": /^settings\.about\./,
  "no search by meaning": /^ways\.(exact\.passages|unavailable$)/,
  // Each failure this edition can name is read from its code below.
  "no model's server that could not be reached, refused a key or a name":
    /^(chat\.modelSilent\.|chat\.unreplied\.hostedHint$|errors\.(noConnection|modelUnreachable|modelAuthRefused|modelNotFound|modelTooLong|keyNeeded|serviceInUse|badPeriod|notFound\.(connection|model))$)/,
  // A reply that only thought carries no ceiling here, and one cut says which room it filled.
  "no ceiling told of a reply": /^chat\.(unreplied\.thought|message\.cutAtCeiling(Unset)?)$/,
};

const reasons = Object.entries(NEVER);
const neverShown = (key: string) => reasons.some(([, keys]) => keys.test(key));

describe("what the browser edition says", () => {
  it.each(Object.entries(languages))("names no AI among several, no server and no price, in %s", (name, locale) => {
    const entries = new Map(flatten(locale));
    const shown = [...entries.keys()]
      .filter((key) => !key.endsWith(MARK) && !neverShown(key))
      .map((key) => [key, entries.get(variantOf(key, "anna", (own) => entries.has(own)))!] as const);
    expect(shown.length).toBeGreaterThan(500);
    const pattern = NOT_HERE[name as keyof typeof NOT_HERE];
    expect(shown.filter(([, sentence]) => pattern.test(sentence)).map(([key, sentence]) => `${key}: ${sentence}`)).toEqual([]);
  });

  it("says otherwise only what it shows, and what the common sentence would say wrong", () => {
    const keys = flatten(en).map(([key]) => key).filter((key) => key.endsWith(MARK));
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.filter((key) => neverShown(key.slice(0, -MARK.length))), "never shown").toEqual([]);
    const same = keys.filter((key) => Object.values(languages).some((locale) => {
      const entries = new Map(flatten(locale));
      return entries.get(key) === entries.get(key.slice(0, -MARK.length));
    }));
    expect(same, "says the same").toEqual([]);
  });

  it("keeps away only sentences there are", () => {
    const keys = flatten(en).map(([key]) => key);
    expect(reasons.filter(([, named]) => !keys.some((key) => named.test(key))).map(([why]) => why)).toEqual([]);
  });

  // Every word its code holds in quotes, the kinds of its failures among them: a word that is no
  // kind has no sentence of its own, and changes nothing.
  it("has a sentence for each failure its code names, and none of those it never shows", () => {
    const folder = new URL("../data/anna/", import.meta.url);
    const files = readdirSync(folder).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts")).map((name) => new URL(name, folder));
    for (const name of ["service.ts", "cardJob.ts"]) files.push(new URL(`../engine/${name}`, import.meta.url));
    const words = files.flatMap((file) => [...readFileSync(file, "utf8").matchAll(/"([a-z]+(?:_[a-z]+)*)"/g)].map(([, word]) => word));
    const said = new Set(words.map((kind) => describeFailure({ kind }, (key) => key)));
    for (const key of ["errors.modelNoCredit", "errors.windowClosed", "errors.briefTooLong", "errors.replyRepeats", "errors.unreachable"]) {
      expect([...said]).toContain(key);
    }
    expect([...said].filter(neverShown)).toEqual([]);
  });
});
