import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ConfirmProvider } from "@/components/ui/Confirm";
import { data, type ExportProgress, type PreparedExport } from "@/data";
import { I18nProvider } from "@/i18n/I18nProvider";
import { LOCALES, type Locale } from "@/i18n/config";
import { translate } from "@/i18n/translate";
import { SettingsPage } from "@/pages/SettingsPage";
import { downloadPart, dropBackup, getBackup, prepareBackup, stopBackup, type BackupSource } from "@/lib/backup";
import { ExportSection } from "./ExportSection";

// No page to start a download from: what starts one is held by its own tests.
vi.mock("@/lib/utils", async (real) => ({ ...(await real<object>()), downloadBlob: () => {} }));

// Whether this device is let in is nothing to these tests.
vi.mock("@/components/layout/Access", () => ({ useAccess: () => ({ status: null }) }));
// The fold itself is measured by a browser: here, only whether the names are in one.
vi.mock("@/components/ui/Folded", () => ({ Folded: ({ children }: { children: React.ReactNode }) => createElement("div", { "data-folded": true }, children) }));

const never: BackupSource = { prepare: () => new Promise(() => {}) };

/** The section as it stands now, drawn again from nothing: Settings opened. */
const drawn = (locale: Locale = "en") => renderToStaticMarkup(createElement(I18nProvider, {
  initialLocale: locale,
  children: createElement(ConfirmProvider, null, createElement(ExportSection, { backup: never })),
}));

/** The words of a piece of the page, its tags and its isolates taken away. */
const words = (html: string) =>
  html.replace(/<[^>]*>/g, " ").replace(/[\u2068\u2069]/g, "").replace(/&quot;/g, "\"").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
/** The name of each button. */
const buttons = (html: string) =>
  [...html.matchAll(/<button([^>]*)>(.*?)<\/button>/gs)].map(([, tag, inside]) => words(/aria-label="([^"]*)"/.exec(tag)?.[1] ?? inside));
/** The names given under the sentences on what is not whole. */
const names = (html: string) => [...html.split("data-shortfall")[1].matchAll(/<li[^>]*>(.*?)<\/li>/gs)].map(([, inside]) => words(inside));
/** What the region that speaks holds. */
const spoken = (html: string) => {
  const [region, more] = [...html.matchAll(/<p[^>]*role="status"[^>]*>(.*?)<\/p>/gs)];
  expect(more, "one region alone speaks").toBeUndefined();
  return words(region[1]);
};
const attribute = (html: string, name: string) => new RegExp(`<div[^>]*role="progressbar"[^>]* ${name}="([^"]*)"`).exec(html)?.[1];

const settled = () => new Promise((resolve) => setTimeout(resolve));
const size = (n: number) => ({ blob: new Blob(["words"]), filename: `${n}.evermind`, bytes: 240_000 + n * 1_000_000 });

function whole(parts = 1, said: Partial<PreparedExport> = {}): PreparedExport {
  return {
    counts: { settings: 1, image: 0, persona: 0, character: 0, conversation: 0, message: 0, fact: 0, summary: 0 },
    incomplete: { characters: [], conversations: [] }, unread: { personas: [], characters: [], conversations: [] },
    too_large: { characters: [], conversations: [], with_character: [] }, images_missing: 0, writing: [], parts: Array.from({ length: parts }, (_, n) => size(n + 1)), ...said,
  };
}

async function ready(files: PreparedExport): Promise<string> {
  prepareBackup({ prepare: async () => files });
  await settled();
  expect(getBackup().step).toBe("ready");
  return drawn();
}

/** An export under way, told `at`. */
function reading(at?: Omit<ExportProgress, "stage"> & Partial<ExportProgress>): string {
  prepareBackup({ prepare: (tell) => {
    if (at) tell({ stage: "conversations", ...at });
    return new Promise(() => {});
  } });
  return drawn();
}

// The export is the page's: each test leaves it as it found it.
afterEach(() => {
  stopBackup();
  dropBackup();
  // From a failure, the start comes back with another try.
  if (getBackup().step === "failed") {
    prepareBackup(never);
    stopBackup();
  }
  expect(getBackup()).toEqual({ step: "start" });
});

const conversation = (n: number) => ({ id: `c${n}`, title: `Evening ${n}`, character: "Vane" });

describe("the export of everything, in Settings", () => {
  test("is drawn where the edition makes one, and nowhere else", () => {
    const settings = () => renderToStaticMarkup(createElement(MemoryRouter, null, createElement(I18nProvider, {
      initialLocale: "en", children: createElement(ConfirmProvider, null, createElement(SettingsPage)),
    })));
    // The self-hosted edition's own data: what it has is at home already.
    expect(data.backup).toBeUndefined();
    expect(settings()).not.toContain("data-export");
    data.backup = never;
    try {
      expect(settings()).toContain("data-export");
    } finally {
      delete data.backup;
    }
  });

  test("says what it makes, and waits for the person", () => {
    const html = drawn();
    expect(words(html)).toContain("Take your stories with you");
    expect(words(html)).toContain("Everything you have here (characters, personas, conversations");
    expect(buttons(html)).toEqual(["Prepare the file"]);
    expect(spoken(html)).toBe("");
    expect(html).not.toContain("progressbar");
  });

  test("says that the history of Spending stays here, and how to keep it, by the name of its button, in each language", () => {
    expect(words(drawn())).toContain("The history of Spending stays here: it is not in the file. To keep it, open Spending and save it with \"Export (CSV)\".");
    for (const locale of LOCALES) {
      const html = words(drawn(locale));
      expect(html).toContain(translate(locale, "settings.export.spending", {
        page: translate(locale, "spending.title"), button: translate(locale, "spending.export"),
      }).replace(/\s+/g, " "));
      expect(html).toContain(translate(locale, "spending.export"));
    }
  });

  test("while it reads, says how far it is in a bar, and to the region that speaks only that it reads", () => {
    const html = reading({ done: 3, total: 12 });
    expect(spoken(html)).toBe("Reading…");
    expect(words(html)).toContain("Reading… 3 of 12");
    expect(attribute(html, "aria-valuenow")).toBe("3");
    expect(attribute(html, "aria-valuemax")).toBe("12");
    expect(attribute(html, "aria-valuetext")).toBe("3 of 12");
    expect(html).toContain("width:25%");
    expect(words(html)).toContain("You can keep using Evermind in the meantime, but what you write there may be missing from the export.");
    expect(words(html)).toContain("If you close or reload Evermind, the export stops.");
    expect(buttons(html)).toEqual(["Stop"]);
    // The bar has the name of what is under way, and its figures are heard from it alone.
    const [, said] = /<p id="([^"]*)" role="status"/.exec(html)!;
    expect(attribute(html, "aria-labelledby")).toBe(said);
    expect(html).toMatch(/<span aria-hidden="true"[^>]*>3 of 12<\/span>/);
  });

  test("while the storage gives no answer, says that it waits, where it is", () => {
    const html = reading({ done: 3, total: 12, waiting: true });
    expect(spoken(html)).toBe("Anna isn't answering: the reading will resume by itself.");
    expect(attribute(html, "aria-valuenow")).toBe("3");
    expect(buttons(html)).toEqual(["Stop"]);
  });

  test("before it knows how much there is, gives no figure", () => {
    const html = reading();
    expect(spoken(html)).toBe("Reading…");
    expect(words(html)).not.toMatch(/\d/);
    expect(attribute(html, "aria-valuenow")).toBeUndefined();
    expect(attribute(html, "aria-valuetext")).toBeUndefined();
  });

  test("a wait told before anything is counted has no figure either, and is not the writing once it is over", () => {
    const waiting = reading({ done: 0, total: 0, stage: "listing", waiting: true });
    expect(spoken(waiting)).toBe("Anna isn't answering: the reading will resume by itself.");
    expect(words(waiting)).not.toMatch(/\d/);
    expect(attribute(waiting, "aria-valuenow")).toBeUndefined();
    stopBackup();
    const html = reading({ done: 0, total: 0, stage: "listing" });
    expect(spoken(html)).toBe("Reading…");
    expect(words(html)).not.toMatch(/\d/);
    expect(html).toContain("width:0%");
  });

  test.each([[12, 12], [0, 0]])("with %i read of %i, the file is being written", (done, total) => {
    const html = reading({ done, total });
    expect(spoken(html)).toBe("Writing the file…");
    expect(words(html)).not.toMatch(/\d/);
    expect(buttons(html)).toEqual(["Stop"]);
  });

  test("one part is one button, and says where the file goes", async () => {
    const html = await ready(whole(1));
    expect(spoken(html)).toBe("Your file is ready (1.2 MB).");
    expect(buttons(html)[0]).toBe("Download");
    expect(words(html)).not.toContain("Part 1");
    expect(words(html)).toContain(`In your own Evermind, open Settings, then "Import what you have on Anna", and choose this file.`);
    expect(words(html)).toContain("This file stays here until you close or reload Evermind.");
    expect(buttons(html).slice(1)).toEqual(["Prepare again", "Remove"]);
  });

  test("three parts are three buttons, and one asked for is marked, for the ear too", async () => {
    const html = await ready(whole(3));
    expect(spoken(html)).toBe("Your export is in 3 parts. Download them all: they go together.");
    expect(buttons(html).slice(0, 3)).toEqual(["Part 1 of 3 (1.2 MB)", "Part 2 of 3 (2.2 MB)", "Part 3 of 3 (3.2 MB)"]);
    expect(words(html)).toContain("and choose all of these files.");
    expect(html).not.toContain("lucide-check");
    downloadPart(1);
    const after = drawn();
    expect(buttons(after).slice(0, 3)).toEqual(["Part 1 of 3 (1.2 MB)", "Part 2 of 3 (2.2 MB), download started", "Part 3 of 3 (3.2 MB)"]);
    expect(after.match(/lucide-check/g)).toHaveLength(1);
  });

  test("the moment its reading began is told, as what was written since may not be in it", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 10, 12, 14, 32) });
    try {
      const html = words(await ready(whole(1))).replace(/\u202f/g, " ");
      expect(html).toContain("Started: 2:32 PM. What you have written or changed since then may be missing from this file.");
      vi.setSystemTime(new Date(2026, 10, 13, 9, 0));
      expect(words(drawn()).replace(/\u202f/g, " ")).toContain("Started: November 12 at 2:32 PM.");
    } finally {
      vi.useRealTimers();
    }
  });

  test("the way home names the page and the section by the names they have", async () => {
    await ready(whole(1));
    for (const locale of LOCALES) {
      const html = words(drawn(locale));
      expect(html).toContain(translate(locale, "nav.settings"));
      expect(html).toContain(translate(locale, "settings.import.title"));
    }
  });

  test("what is asked before its files are let go counts what it speaks of", () => {
    const said = (locale: Locale, key: string, count: number) => translate(locale, `settings.export.${key}`, { count });
    expect([1, 2].map((n) => said("fr", "lost", n))).toEqual([
      "1 partie n'a pas encore été téléchargée, et ne sera plus là. Vos histoires, elles, ne changent pas.",
      "2 parties n'ont pas encore été téléchargées, et ne seront plus là. Vos histoires, elles, ne changent pas.",
    ]);
    expect([1, 3].map((n) => said("en", "dropAsk", n))).toEqual(["Remove this file?", "Remove these files?"]);
    expect([1, 3].map((n) => said("de", "dropAsk", n))).toEqual(["Diese Datei entfernen?", "Diese Dateien entfernen?"]);
    expect([1, 3].map((n) => said("en", "look", n))).toEqual([
      "This file will be gone. First check that it is in your downloads: if it is not, you will have to prepare everything again.",
      "These 3 files will be gone. First check that they are all in your downloads: if one is missing, you will have to prepare everything again.",
    ]);
    for (const locale of LOCALES) {
      // One file has no parts, and is none of several.
      expect(said(locale, "lostFile", 1)).not.toMatch(/\d|settings\./);
      for (const key of ["lost", "look"]) expect([2, 14].map((n) => said(locale, key, n).includes(String(n)))).toEqual([true, true]);
    }
  });

  test("a failure is said in its place in the interface's own words, with the way to start again", async () => {
    prepareBackup({ prepare: () => Promise.reject(new TypeError("x is not a function")) });
    await settled();
    const html = drawn();
    expect(html).toMatch(/role="alert"/);
    expect(words(html)).toContain("The file could not be prepared.");
    expect(words(html)).not.toContain("x is not a function");
    expect(buttons(html)).toEqual(["Prepare the file"]);
    expect(spoken(html)).toBe("");
  });

  test("stopped, it is back at the start without a word", () => {
    reading({ done: 3, total: 12 });
    stopBackup();
    const html = drawn();
    expect(buttons(html)).toEqual(["Prepare the file"]);
    expect(spoken(html)).toBe("");
    expect(html).not.toContain("role=\"alert\"");
  });

  test("taken away while it reads, it is found where it is, and its file after", async () => {
    let give: (files: PreparedExport) => void = () => {};
    let tell: (at: ExportProgress) => void = () => {};
    prepareBackup({ prepare: (told) => {
      tell = told;
      return new Promise((resolve) => (give = resolve));
    } });
    expect(words(drawn())).not.toMatch(/\d/);
    tell({ done: 7, total: 12, stage: "conversations" });
    expect(words(drawn())).toContain("7 of 12");
    give(whole(1));
    await settled();
    expect(buttons(drawn())[0]).toBe("Download");
  });
});

describe("what an export says of what is not whole", () => {
  test("nothing, of one that is", async () => {
    const html = await ready(whole(1));
    expect(html).not.toContain("data-shortfall");
    expect(spoken(html)).toBe("Your file is ready (1.2 MB).");
    expect(words(html)).not.toMatch(/could not|see below/);
  });

  test("every conversation named by its title and its character, in the interface's words without one", async () => {
    const html = await ready(whole(1, {
      incomplete: { characters: [], conversations: [conversation(1), { id: "c2", title: "", character: "Ilse" }, { id: "c3", title: "", character: "" }] },
    }));
    expect(words(html)).toContain("3 conversations could not be read in full: the export holds what could be read of them.");
    expect(names(html)).toEqual(["Evening 1 · Vane", "Untitled", "Untitled · Ilse"]);
    // Whatever way a name is written, it leaves what is beside it where it is: each is in a box of its own,
    // whole. The point is held to the title by a space that does not break, and goes to the next line with it.
    const written = async (title: string, character: string) => {
      dropBackup();
      const drawing = await ready(whole(1, { writing: [{ id: "c1", title, character }] }));
      return /<li[^>]*>(.*?)<\/li>/s.exec(drawing.split("data-shortfall")[1])![1];
    };
    expect(await written("The night of the storm", "Vane"))
      .toBe('<bdi>The night of the storm</bdi><span class="text-mist">\u00a0· <bdi>Vane</bdi></span>');
    expect(await written("לילה של סערה", "Vane")).toBe('<bdi>לילה של סערה</bdi><span class="text-mist">\u00a0· <bdi>Vane</bdi></span>');
    expect(await written("", "Vane")).toBe('<bdi>Untitled</bdi><span class="text-mist">\u00a0· <bdi>Vane</bdi></span>');
    expect(await written("The night", "")).toBe("<bdi>The night</bdi>");
  });

  test("names are in the order a person looks for one, its numbers as numbers, whatever the order they came in", async () => {
    const titles = ["Evening 10", "évening 3", "Evening 2", "", "Zoë", "Evening 2", "Ana"];
    const conversations = titles.map((title, n) => ({ id: `c${n}`, title, character: ["Vane", "Ilse"][n % 2] }));
    await ready(whole(1, {
      writing: conversations, too_large: { characters: [{ id: "k1", name: "Vane" }, { id: "k2", name: "Juno" }], conversations: [], with_character: conversations },
    }));
    const inOrder = (untitled: string) => ["Ana · Vane", "Evening 2 · Ilse", "Evening 2 · Vane", "évening 3 · Ilse", "Evening 10 · Vane", `${untitled} · Ilse`, "Zoë · Vane"];
    for (const locale of ["en", "fr"] as const) {
      const untitled = translate(locale, "chatList.untitled");
      const read = names(drawn(locale));
      expect(read).toEqual(["Juno", "Vane", ...inOrder(untitled), ...inOrder(untitled)]);
    }
    // In the order of each language: Spanish has a letter after n.
    dropBackup();
    await ready(whole(1, { writing: ["ñu", "nz", "oa"].map((title, n) => ({ id: `c${n}`, title, character: "" })) }));
    expect(["en", "es"].map((locale) => names(drawn(locale as Locale)))).toEqual([["ñu", "nz", "oa"], ["nz", "ñu", "oa"]]);
  });

  test("it is announced with the file, and told before where to take it", async () => {
    const html = await ready(whole(3, { images_missing: 1 }));
    expect(spoken(html)).toBe("Your export is in 3 parts. Download them all: they go together. Not everything is in it: see below.");
    expect(html.indexOf("data-shortfall")).toBeGreaterThan(html.indexOf("Part 3 of 3"));
    expect(html.indexOf("data-shortfall")).toBeLessThan(html.indexOf("In your own Evermind"));
  });

  test("what is not there at all comes before what is there in part", async () => {
    const drawing = await ready(whole(1, {
      unread: { personas: ["p1"], characters: ["k1"], conversations: [conversation(1)] },
      too_large: { characters: [{ id: "k5", name: "Juno" }], with_character: [{ ...conversation(5), character: "Juno" }], conversations: [conversation(6)] },
      incomplete: { characters: [{ id: "k3", name: "" }, { id: "k4", name: "Ilse" }], conversations: [conversation(2)] }, images_missing: 1,
    }));
    const html = words(drawing);
    // A character whose name was not read is counted, and not named.
    expect(names(drawing)).toEqual(["Juno", "Evening 5 · Juno", "Evening 6 · Vane", "Evening 1 · Vane", "Evening 2 · Vane", "Ilse"]);
    const order = ["1 character is too large", "because its character is too large", "one of its messages has too many versions",
      "1 conversation is not in the export: it could not be read", "1 character could not be read:", "1 persona", "1 conversation could not be read in full", "2 characters could not be read in full", "1 picture"];
    expect(order.map((one) => html.indexOf(one))).toEqual(order.map((one) => html.indexOf(one)).sort((a, b) => a - b));
    expect(html.indexOf(order[0])).toBeGreaterThan(0);
  });

  test("a sentence for each kind, one or several", async () => {
    const several = words(await ready(whole(1, {
      unread: { personas: ["p1", "p2"], characters: ["k1", "k2"], conversations: [conversation(1), conversation(2)] },
      too_large: {
        characters: [{ id: "k5", name: "Juno" }, { id: "k6", name: "Tom" }], with_character: [conversation(5), conversation(6)],
        conversations: [conversation(7), conversation(8)],
      },
      incomplete: { characters: [{ id: "k3", name: "Ilse" }, { id: "k4", name: "" }], conversations: [] },
      writing: [conversation(3), conversation(4)], images_missing: 5,
    })));
    expect(several).toContain("2 characters are too large for the export: they are not in it. Remove entries from their lorebooks, then prepare the export again.");
    expect(several).toContain("2 conversations are not in the export, because their character is too large. They will be there as soon as their character is.");
    expect(several).toContain("2 conversations are not in the export: one of their messages has too many versions. To take each of them up to there, branch the story from the message before, then prepare the export again.");
    expect(several).toContain("2 conversations are not in the export: they could not be read, or their character could not.");
    expect(several).toContain("2 characters could not be read: they are not in the export. 2 personas");
    expect(several).toContain("2 personas could not be read: they are not in the export.");
    expect(several).toContain("2 characters could not be read in full: the export holds what could be read of them.");
    expect(several).toContain("2 replies were still being written: they are not in the export. Once they are done, prepare the export again.");
    expect(several).toContain("5 pictures could not be read: they are not in the export.");
    dropBackup();
    const one = words(await ready(whole(1, {
      unread: { personas: ["p1"], characters: ["k1"], conversations: [conversation(1)] },
      too_large: { characters: [{ id: "k5", name: "Juno" }], with_character: [conversation(5)], conversations: [conversation(7)] },
      incomplete: { characters: [{ id: "k3", name: "Ilse" }], conversations: [conversation(2)] },
      writing: [conversation(3)], images_missing: 1,
    })));
    expect(one).toContain("1 character is too large for the export: it is not in it. Remove entries from its lorebook, then prepare the export again.");
    expect(one).toContain("1 conversation is not in the export, because its character is too large. It will be there as soon as its character is.");
    expect(one).toContain("1 conversation is not in the export: one of its messages has too many versions. To take it up to there, branch the story from the message before, then prepare the export again.");
    expect(one).toContain("1 conversation is not in the export: it could not be read, or its character could not.");
    expect(one).toContain("1 character could not be read: it is not in the export. 1 persona");
    expect(one).toContain("1 persona could not be read: it is not in the export.");
    expect(one).toContain("1 character could not be read in full: the export holds what could be read of it.");
    expect(one).toContain("1 conversation could not be read in full: the export holds what could be read of it.");
    expect(one).toContain("A reply was still being written: it is not in the export. Once it is done, prepare the export again.");
    expect(one).toContain("1 picture could not be read: it is not in the export.");
  });

  test("more than three names can be folded, three are not", async () => {
    const named = (count: number) => whole(1, { writing: Array.from({ length: count }, (_, n) => conversation(n + 1)) });
    expect(await ready(named(3))).not.toContain("data-folded");
    dropBackup();
    const html = await ready(named(4));
    expect(html).toContain("data-folded");
    expect(names(html)).toHaveLength(4);
  });
});
