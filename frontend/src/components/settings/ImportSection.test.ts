import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, test, vi } from "vitest";
import { ConfirmProvider } from "@/components/ui/Confirm";
import { data, DataError, type ImportPreview } from "@/data";
import { I18nProvider } from "@/i18n/I18nProvider";
import { LOCALES, type Locale } from "@/i18n/config";
import { translatorFor } from "@/i18n/variant";
import type { Restore } from "@/lib/restore";
import { SettingsPage } from "@/pages/SettingsPage";
import { ImportSection, waysFromAnna } from "./ImportSection";

// Where an import is, put there by each test: how it gets there is held by the tests of restore.ts.
const now = vi.hoisted(() => ({ is: { step: "start" } as unknown }));
vi.mock("@/lib/restore", async (real) => ({ ...(await real<object>()), useRestore: () => now.is }));
// Whether this device is let in is nothing to these tests.
vi.mock("@/components/layout/Access", () => ({ useAccess: () => ({ status: null }) }));
// The fold itself is measured by a browser: here, only whether the names are in one.
vi.mock("@/components/ui/Folded", () => ({ Folded: ({ children }: { children: React.ReactNode }) => createElement("div", { "data-folded": true }, children) }));

/** The section with an import at this step. */
function drawn(state: Restore, locale: Locale = "en"): string {
  now.is = state;
  return renderToStaticMarkup(createElement(MemoryRouter, null, createElement(I18nProvider, {
    initialLocale: locale, children: createElement(ImportSection, { restore: data.restore!, onDone: () => {} }),
  })));
}

/** The words of a piece of the page, its tags and its isolates taken away. */
const words = (html: string) =>
  html.replace(/<\/?span[^>]*>/g, "").replace(/<[^>]*>/g, " ").replace(/[\u2068\u2069]/g, "").replace(/&quot;/g, "\"").replace(/&#x27;/g, "'").replace(/[\s\u00a0\u202f]+/g, " ").trim();
/** The name of each button. */
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>(.*?)<\/button>/gs)].map(([, inside]) => words(inside));
/** What the region that speaks holds. */
const spoken = (html: string) => {
  const [region, more] = [...html.matchAll(/<p[^>]*role="status"[^>]*>(.*?)<\/p>/gs)];
  expect(more, "one region alone speaks").toBeUndefined();
  return words(region[1]);
};
const alert = (html: string) => {
  const said = /<div[^>]*role="alert"[^>]*>(.*?)<\/div>/s.exec(html);
  return said && words(said[1]);
};
const attribute = (html: string, name: string) => new RegExp(`<div[^>]*role="progressbar"[^>]* ${name}="([^"]*)"`).exec(html)?.[1];

const nothing = { new: 0, same: 0, copies: 0 };
/** An import that brings three characters and what goes with them, and has nothing else to say. */
const brings = (more: Partial<ImportPreview> = {}): ImportPreview => ({
  exported_at: "2026-12-05T21:04:09+00:00", last_import: null,
  characters: { ...nothing, new: 3 }, personas: { ...nothing, new: 2 }, conversations: { ...nothing, new: 18 }, ways: nothing,
  messages: 4210, facts: 390, images: 40, images_missing: 0,
  incomplete: { characters: { count: 0, named: [] }, conversations: { count: 0, named: [] } },
  played_as: null, settings_kept: {}, settings_taken: {}, bytes: 0, ...more,
});
const here = { waiting: false, answering: false, unheard: false };
const ready = (preview: ImportPreview, how: Partial<typeof here> = {}): Restore => ({ step: "ready", preview, ...here, ...how });
const failed = (kind: string, more: { params?: Record<string, number | string>; id?: string } = {}, names: string[] = []): Restore =>
  ({ step: "failed", error: new DataError("The server's own words.", { kind, ...more }), files: names.map((name) => ({ name, size: 12 })) });

describe("the import of what the browser edition exported, in Settings", () => {
  test("is drawn where the edition takes one, and nowhere else", () => {
    now.is = { step: "start" };
    const settings = () => renderToStaticMarkup(createElement(MemoryRouter, null, createElement(I18nProvider, {
      initialLocale: "en", children: createElement(ConfirmProvider, null, createElement(SettingsPage)),
    })));
    expect(settings()).toContain("data-import");
    const { restore } = data;
    delete data.restore;
    try {
      expect(settings()).not.toContain("data-import");
    } finally {
      data.restore = restore;
    }
  });

  test("says what it takes and where that is made, by the names these have there", () => {
    const html = drawn({ step: "start" });
    expect(words(html)).toContain("Import what you have on Anna");
    expect(words(html)).toContain("What it holds is added to what you have here: nothing is replaced or deleted.");
    expect(words(html)).toContain('To prepare it: on Anna, open Settings, then "Take your stories with you".');
    expect(buttons(html)).toEqual(["Choose the file"]);
    expect(spoken(html)).toBe("");
    for (const locale of LOCALES) {
      const t = translatorFor(locale, "http");
      const said = words(drawn({ step: "start" }, locale));
      expect(said).toContain(words(t("nav.settings")));
      expect(said).toContain(words(t("settings.export.title")));
    }
  });

  // A phone's picker greys out what it knows no type of, and it knows none of this file.
  test("takes any file, several at once", () => {
    const field = /<input[^>]*type="file"[^>]*>/.exec(drawn({ step: "start" }))![0];
    expect(field).toContain("multiple");
    expect(field).not.toContain("accept");
  });

  test("the built-in ways are given their name in the language of the page, and where they are from", () => {
    expect(waysFromAnna(translatorFor("fr", "http"))).toEqual({
      light: "Léger (Anna)", balanced: "Équilibré (Anna)", immersive: "Immersif (Anna)", maximum: "Maximum (Anna)",
    });
  });

  test("while its files go, says how far they are in a bar, and to the region that speaks only that they go", () => {
    const html = drawn({ step: "sending", at: { done: 42, total: 120 }, behind: false });
    expect(spoken(html)).toBe("Sending…");
    expect(words(html)).toContain("35%");
    expect(attribute(html, "aria-valuenow")).toBe("35");
    expect(attribute(html, "aria-valuemax")).toBe("100");
    expect(attribute(html, "aria-valuetext")).toBe("35%");
    expect(html).toContain("width:35%");
    expect(html).toMatch(/<span aria-hidden="true"[^>]*>35%<\/span>/);
    expect(words(html)).toContain("Keep Evermind open and the screen on until everything is sent.");
    expect(buttons(html)).toEqual(["Stop"]);
    expect(words(drawn({ step: "sending", at: { done: 42, total: 120 }, behind: false }, "fr"))).toContain("35 %");
  });

  test("gives no figure before it has one, nor once all is gone and only the answer is awaited", () => {
    for (const at of [null, { done: 120, total: 120 }]) {
      const html = drawn({ step: "sending", at, behind: false });
      expect(spoken(html)).toBe("Sending…");
      expect(words(html)).not.toMatch(/\d/);
      expect(attribute(html, "aria-valuenow")).toBeUndefined();
    }
  });

  test("never says that all of a long sending is gone before it is", () => {
    expect(words(drawn({ step: "sending", at: { done: 9_999, total: 10_000 }, behind: false }))).toContain("99%");
  });

  test("behind another sending, says that it waits for its turn", () => {
    const html = drawn({ step: "sending", at: null, behind: true });
    expect(spoken(html)).toBe("Another file is still being sent: yours is waiting.");
    expect(buttons(html)).toEqual(["Stop"]);
  });

  test("while it is checked, says that one can go on playing", () => {
    const html = drawn({ step: "checking", at: { done: 30, total: 100 }, ...here });
    expect(spoken(html)).toBe("Checking…");
    expect(attribute(html, "aria-valuetext")).toBe("30%");
    expect(words(html)).toContain("You can keep playing in the meantime.");
    expect(words(html)).not.toContain("Keep Evermind open");
    expect(buttons(html)).toEqual(["Stop"]);
  });

  test("with no answer, says that it waits, where it was, and nothing that Evermind would have to be there for", () => {
    const html = drawn({ step: "checking", at: { done: 30, total: 100 }, ...here, waiting: true });
    expect(spoken(html)).toBe("Evermind is not answering. As soon as it does, you will see here where the import is.");
    expect(words(html)).not.toContain("You can keep playing");
    expect(attribute(html, "aria-valuenow")).toBe("30");
    expect(words(html), "a figure beside a sentence it is not of").not.toContain("30%");
    for (const done of [30, 100]) {
      expect(drawn({ step: "checking", at: { done, total: 100 }, ...here, waiting: true }), "nothing moves").not.toContain("animate-pulse-soft");
    }
    expect(spoken(drawn({ step: "finding", waiting: true }))).toContain("Evermind is not answering.");
    const writing = drawn({ step: "writing", waiting: true });
    expect(spoken(writing)).toContain("Evermind is not answering.");
    expect(words(writing)).not.toContain("may wait a few seconds");
    expect(spoken(drawn({ step: "finding", waiting: false }))).toBe("Loading…");
  });

  test("a yes or a stop that Evermind did not get is asked for again, once it answers", () => {
    const again = "Evermind did not get your request. Try again.";
    expect(alert(drawn({ step: "checking", at: { done: 1, total: 2 }, ...here, unheard: true }))).toBe(again);
    expect(alert(drawn(ready(brings(), { unheard: true })))).toBe(again);
    expect(alert(drawn(ready(brings(), { unheard: true, waiting: true })))).toBeNull();
  });

  test("while the answer is on its way, its buttons say that they are not heard", () => {
    expect(drawn(ready(brings(), { answering: true })).match(/<button[^>]*aria-disabled="true"/g)).toHaveLength(2);
    expect(drawn(ready(brings()))).not.toContain("aria-disabled=\"true\"");
  });

  test("while it is written, can no longer be stopped, and says what may wait", () => {
    const html = drawn({ step: "writing", waiting: false });
    expect(spoken(html)).toBe("Adding to your data…");
    expect(words(html)).toContain("A message you send now may wait a few seconds.");
    expect(buttons(html)).toEqual([]);
    // Something moves, with no figure to give; and nothing does while Evermind does not answer.
    expect(html).toMatch(/role="progressbar"[^>]*animate-pulse-soft/);
    expect(html).toContain("width:100%");
    expect(attribute(html, "aria-valuenow")).toBeUndefined();
    expect(drawn({ step: "writing", waiting: true })).not.toContain("progressbar");
  });

  test("done, says what came, and the way to it", () => {
    const html = drawn({
      step: "done",
      done: { id: "i1", exported_at: "", imported_at: "", counts: { characters: 1, personas: 0, conversations: 18, ways: 1, messages: 4210, facts: 0, images: 1 } },
    });
    expect(spoken(html)).toBe("Import done.");
    expect(words(html)).toContain("Added: 1 character, 18 conversations, 1 way to play, 4,210 messages, and 1 picture.");
    expect(html).toMatch(/<a[^>]*href="\/chat"[^>]*>See your conversations<\/a>/);
    expect(buttons(html)).toEqual(["Import another file"]);
  });

  test("done with nothing but settings, counts nothing", () => {
    const counts = { characters: 0, personas: 0, conversations: 0, ways: 0, messages: 0, facts: 0, images: 0 };
    expect(words(drawn({ step: "done", done: { id: "i1", exported_at: "", imported_at: "", counts } }))).not.toContain("Added");
  });

  test("given up, or lost on the way, says that nothing was added", () => {
    const cancelled = drawn({ step: "cancelled" });
    expect(spoken(cancelled)).toBe("Import cancelled: nothing was added.");
    expect(buttons(cancelled)).toEqual(["Choose the file"]);
    const gone = drawn({ step: "gone" });
    expect(spoken(gone)).toBe("This import did not go through: nothing was added. Choose your file again.");
    expect(buttons(gone)).toEqual(["Choose the file"]);
  });

  test("refused, says why in its place, that nothing was added, and takes another file", () => {
    const html = drawn(failed("import_not_evermind", { params: { file: 1 } }, ["holiday.zip"]));
    expect(alert(html)).toBe('"holiday.zip" is not an Evermind export. Choose the file prepared on Anna: its name ends in ".evermind". Nothing was added.');
    expect(buttons(html)).toEqual(["Choose the file"]);
    expect(spoken(html)).toBe("");
    expect(words(drawn(failed("network")))).toContain("Evermind is not answering. Is it still running? Nothing was added.");
  });

  test("does not say that nothing was added when nothing can say it", () => {
    expect(alert(drawn(failed("import_unsure")))).toBe("Evermind could not check whether the import was saved. Restart Evermind, then see whether your conversations are there.");
  });

  test("another one in the way is shown instead, when it can be", () => {
    const shown = drawn(failed("import_running", { id: "i1" }));
    expect(alert(shown)).toBe("Another import is not finished.");
    expect(buttons(shown)).toEqual(["Show it"]);
    const unseen = drawn(failed("import_running"));
    expect(alert(unseen)).toBe("Another import is not finished. Wait until it is, then try again.");
    expect(buttons(unseen)).toEqual(["Choose the file"]);
  });
});

describe("what an import brings, before anything is added", () => {
  test("where all of it is new, is told in two lines, and nothing of what there is none of", () => {
    const html = drawn(ready(brings()));
    expect(spoken(html)).toBe("Here is what your export holds. Nothing is added without your agreement.");
    expect(words(html)).toContain("New: 3 characters, 2 personas, and 18 conversations. With 4,210 messages, 390 facts in memory, and 40 pictures. Import Don't import");
    expect(words(html)).not.toMatch(/(?<![\d,])0 /);
    expect(html).not.toContain("data-shortfall");
    expect(buttons(html)).toEqual(["Import", "Don't import"]);
    expect(words(drawn(ready(brings()), "fr"))).toContain("Nouveau : 3 personnages, 2 personas et 18 conversations. Avec 4 210 messages, 390 faits en mémoire et 40 images.");
  });

  test("what changed comes as a copy, what did not does not, and what goes with them is counted after both", () => {
    const html = words(drawn(ready(brings({
      characters: { new: 0, same: 3, copies: 1 }, personas: { new: 0, same: 2, copies: 0 }, conversations: { new: 1, same: 16, copies: 1 },
      ways: { new: 1, same: 1, copies: 0 }, messages: 12, facts: 1, images: 0,
    }))));
    expect(html).toContain("New: 1 conversation and 1 way to play."
      + " Changed on Anna since your last import: 1 character and 1 conversation. This is added as a copy, beside what you have here."
      + " With 12 messages and 1 fact in memory."
      + " Already imported, and unchanged on Anna since: 3 characters, 2 personas, 16 conversations, and 1 way to play. None of it is added again, not even what you deleted here.");
  });

  test("where nothing comes, says so, and is only to be closed", () => {
    const same = { new: 0, same: 3, copies: 0 };
    const all = brings({
      characters: same, personas: same, conversations: same, ways: same, messages: 0, facts: 0, images: 0,
      settings_kept: { global_instructions: 1 },
    });
    const html = drawn({ step: "nothing", preview: all });
    expect(spoken(html)).toBe("There is nothing to add.");
    expect(buttons(html)).toEqual(["Close"]);
    // Why there is none, and what of it the person might look for.
    expect(words(html)).toContain("Already imported, and unchanged on Anna since: 3 characters, 3 personas, 3 conversations, and 3 ways to play."
      + " None of it is added again, not even what you deleted here.");
    expect(words(html)).toContain("These settings from Anna are left out, as you keep your own: general roleplay instructions.");
    // An export of a storage that had nothing in it: nothing came before either.
    const empty = drawn({ step: "nothing", preview: { ...all, characters: nothing, personas: nothing, conversations: nothing, ways: nothing, settings_kept: {} } });
    expect(words(empty)).toContain("There is nothing to add. Close");
    // What it lacks is said there too.
    const lacking = { ...all, incomplete: { characters: { count: 1, named: [{ name: "Ilse" }] }, conversations: { count: 0, named: [] } }, images_missing: 1 };
    expect(words(drawn({ step: "nothing", preview: lacking }))).toMatch(/1 character could not be read in full:.*Ilse.*1 picture is missing from the export\./);
    // A setting alone is something.
    const setting = drawn(ready({ ...all, settings_taken: { global_instructions: 1 } }));
    expect(buttons(setting)).toEqual(["Import", "Don't import"]);
    expect(words(setting)).toContain("Your general roleplay instructions on Anna are added too, as you have none here.");
  });

  test("says what it lacks, and whose, in the words of the export", () => {
    const html = drawn(ready(brings({
      images_missing: 2,
      incomplete: {
        characters: { count: 1, named: [{ name: "Ilse" }] },
        conversations: { count: 3, named: [
          { name: "The storm", character: "Vane", versions_lost: false }, { name: "", character: "Ilse", versions_lost: true },
          { name: "", character: "", versions_lost: false },
        ] },
      },
    })));
    const shortfall = html.split("data-shortfall")[1];
    expect(words(shortfall)).toContain("2 pictures are missing from the export.");
    expect(words(shortfall)).toContain("3 conversations could not be read in full: the export holds what could be read of them.");
    expect(words(shortfall)).toContain("1 character could not be read in full: the export holds what could be read of it.");
    expect([...shortfall.matchAll(/<li[^>]*>(.*?)<\/li>/gs)].map(([, inside]) => words(inside)))
      .toEqual(["The storm · Vane", "Untitled · Ilse", "Untitled", "Ilse"]);
    expect(html).not.toContain("data-folded");
  });

  test("folds more than three names, and counts those it was not given", () => {
    const named = Array.from({ length: 20 }, (_, n) => ({ name: `Evening ${n + 1}`, character: "Vane", versions_lost: false }));
    const html = drawn(ready(brings({ incomplete: { characters: { count: 0, named: [] }, conversations: { count: 25, named } } })));
    expect(html).toContain("data-folded");
    expect(words(html)).toContain("25 conversations could not be read in full");
    expect(words(html)).toContain("Evening 20 · Vane and 5 more");
  });

  // At the end of a line, a number would be read without what it counts.
  test.each([
    ["en", "3 characters,", "1,234 conversations,", "4,210 messages,", "2 changed"],
    ["fr", "3 personnages,", "1 234 conversations", "4 210 messages,", "2 façons"],
    ["de", "3 Charaktere,", "1.234 Unterhaltungen", "4.210 Nachrichten,", "2 geänderte"],
  ] as const)("a number keeps to the line of what it counts, and of the mark after it, in %s", (locale, ...held) => {
    const html = drawn(ready(brings({
      conversations: { ...nothing, new: 1234 }, ways: { ...nothing, new: 2 }, settings_kept: { auto_memory: 1, built_in_ways: 2 },
    })), locale);
    const together = [...html.matchAll(/<span class="inline-block">(.*?)<\/span>/g)].map(([, inside]) => words(inside));
    for (const one of held) expect(together).toContain(one);
    // The rest of a long name is free to go on.
    expect(together.filter((one) => one.split(" ").length > 3)).toEqual([]);
  });

  test("is what the first button is told with: to say yes, or to close what brings nothing", () => {
    for (const [html, name, holds] of [
      [drawn(ready(brings({ settings_kept: { auto_memory: 1 } }))), "Import", "New: 3 characters"],
      [drawn({ step: "nothing", preview: brings({ settings_kept: { auto_memory: 1 } }) }), "Close", "automatic memory"],
    ]) {
      const [, described] = new RegExp(`<button[^>]*aria-describedby="([^"]+)"[^>]*>${name}</button>`).exec(html)!;
      const [, inside] = new RegExp(`<div id="${described}">(.*?)<button`, "s").exec(html)!;
      expect(words(inside)).toContain(holds);
      expect(html.match(/aria-describedby/g)).toHaveLength(1);
    }
  });

  test("says who plays the conversations that have nobody", () => {
    // A name written right to left leaves the sentence around it where it is.
    expect(drawn(ready(brings({ played_as: { persona: "דן", conversations: 3 } })))).toContain("\u2068דן\u2069");
    expect(words(drawn(ready(brings({ played_as: { persona: "Iris", conversations: 3 } })))))
      .toContain("3 conversations have no persona: you will play them as Iris, your default persona here.");
    expect(words(drawn(ready(brings({ played_as: { persona: "Iris", conversations: 1 } })))))
      .toContain("1 conversation has no persona: you will play it as Iris, your default persona here.");
  });

  test("says which settings stay, and which come", () => {
    const html = words(drawn(ready(brings({
      settings_kept: { global_instructions: 1, auto_memory: 1, default_play_style: 1, built_in_ways: 2 },
      settings_taken: { default_persona: 1 },
    }))));
    expect(html).toContain("These settings from Anna are left out, as you keep your own: general roleplay instructions, automatic memory, default way to play, and 2 changed ways to play.");
    expect(html).toContain("Your default persona will be the one you have on Anna, as you have none here.");
  });

  // A server newer than the page may name a setting it has no words for: its name is not shown instead.
  test("passes over a setting it does not know", () => {
    const html = words(drawn(ready(brings({ settings_kept: { theme: 1 } as object, settings_taken: { theme: 1 } as object }))));
    expect(html).not.toContain("theme");
    expect(html).not.toContain("left out");
  });

  test.each(LOCALES)("leaves no name unfilled and no key shown, in %s", (locale) => {
    const all = { new: 2, same: 1, copies: 3 };
    const states: Restore[] = [
      { step: "start" }, { step: "finding", waiting: true }, { step: "sending", at: { done: 1, total: 3 }, behind: false },
      { step: "checking", at: { done: 1, total: 3 }, ...here, unheard: true }, { step: "writing", waiting: false }, { step: "nothing", preview: brings() }, { step: "cancelled" }, { step: "gone" },
      ready(brings({
        characters: all, personas: all, conversations: all, ways: all, images_missing: 1, played_as: { persona: "Iris", conversations: 3 },
        incomplete: { characters: { count: 30, named: [{ name: "Ilse" }] }, conversations: { count: 2, named: [] } },
        settings_kept: { global_instructions: 1, auto_memory: 1, default_play_style: 1, default_persona: 1, built_in_ways: 1 },
        settings_taken: { global_instructions: 1, default_persona: 1 },
      })),
    ];
    for (const state of states) expect(words(drawn(state, locale)), state.step).not.toMatch(/[{}]|settings\.|errors\.|undefined|NaN/);
  });
});
