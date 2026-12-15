import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import de from "./locales/de.json";
import en from "./locales/en.json";
import es from "./locales/es.json";
import fr from "./locales/fr.json";

// The settings tell how often the automatic memory updates the summary, and the server decides it:
// a pass is due after MAINTENANCE_EVERY unread replies and leaves the newest HOLD_BACK messages
// unread, half of them replies, so after the first pass one comes every MAINTENANCE_EVERY -
// HOLD_BACK / 2 replies. The sentence keeps to the numbers read from the server's code.
const server = readFileSync(new URL("../../../backend/app/services/memory_service.py", import.meta.url), "utf8");
const constant = (name: string) => {
  const found = server.match(new RegExp(`^${name} = (\\d+)`, "m"));
  if (!found) throw new Error(`${name} is no longer set in memory_service.py`);
  return Number(found[1]);
};
const every = constant("MAINTENANCE_EVERY") - constant("HOLD_BACK") / 2;

// Said in words: a tilde is a sign a person may not read as "about".
const about = { en: "about every", fr: "environ toutes les", de: "etwa alle", es: "aproximadamente cada" };

describe.each([["en", en], ["fr", fr], ["de", de], ["es", es]] as const)("in %s", (name, locale) => {
  it("the automatic memory's sentence gives the server's count of replies between two summaries", () => {
    expect(locale.settings.autoMemoryHint.after).toMatch(new RegExp(`(^|\\s)${about[name]} ${every}\\s`));
    expect(locale.settings.autoMemoryHint.after).not.toContain("~");
  });
});
