import { expect, test, type APIRequestContext, type Locator, type Page, type Route } from "@playwright/test";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { ImportPreview, ImportState } from "../src/data/types";
import { API } from "../playwright.config";
import { inLocale, misfits, namesHold, openPanel, rootAt, settled, stamp, t, wordPieces } from "./fixtures";

/** What a person prepared in the browser edition comes into their own Evermind, from the bottom of Settings. */

const section = (page: Page, locale = "en") => page.getByRole("region", { name: t("settings.import.title", undefined, locale) });
const button = (page: Page, key: string, locale = "en") =>
  section(page, locale).getByRole("button", { name: t(`settings.import.${key}`, undefined, locale), exact: true });
const instructionsBox = (page: Page) => page.getByPlaceholder(/Always reply in English/);
const spoken = (page: Page, locale = "en") => section(page, locale).getByRole("status");
const choose = (page: Page, files: ReturnType<typeof parts>, locale = "en") => section(page, locale).locator('input[type="file"]').setInputFiles(files);

/** Goes to another screen without loading the page again, as a link of it does. */
const go = (page: Page, route: string) => page.evaluate((to) => { location.hash = to; }, `#${route}`);

/** Presses the control of the section that has these words as soon as it is there, as the second press of a
 *  double tap does. Begun before what makes it come. */
const pressedAtOnce = (page: Page, words: string) => page.evaluate((words) => new Promise<void>((done) => {
  const look = () => {
    const next = [...document.querySelectorAll<HTMLElement>("[data-import] button, [data-import] a")].find((one) => one.textContent === words);
    if (!next) return void requestAnimationFrame(look);
    next.click();
    setTimeout(done, 100);
  };
  look();
}), words);

/** Presses a control that hears nothing in the first moments of its step, and that may be gone by the time
 *  it is pressed again. */
async function press(control: Locator, after: () => Promise<unknown>): Promise<void> {
  await expect(async () => {
    if (await control.isVisible()) await control.click({ timeout: 1_000 });
    await after();
  }).toPass({ intervals: [100, 250, 250] });
}

const SAMPLE = [1, 2].map((n) =>
  readFileSync(path.join(import.meta.dirname, "..", "..", "backend", "tests", "exports", `v1-every-field-${n}of2.evermind`), "utf8"));
type Line = { kind?: string; id?: string; [field: string]: unknown };

/** The two parts of the sample export, as those of a storage nothing came from yet, unless it is named.
 *  `change` sees each of their lines. */
function parts({ store = stamp(), change = (line: Line) => line } = {}) {
  const made = { export: stamp(), store };
  return SAMPLE.map((text, index) => {
    const [header, ...lines] = text.trimEnd().split("\n").map((line) => change(JSON.parse(line)));
    return {
      name: `evermind-2026-11-08-${index + 1}of2.evermind`, mimeType: "application/octet-stream",
      buffer: Buffer.from(`${[{ ...header, ...made }, ...lines].map((line) => JSON.stringify(line)).join("\n")}\n`),
    };
  });
}

/** What the server has of each kind an import brings. The suite's server is shared: what came goes. */
const KINDS = ["characters", "personas", "ways"] as const;
async function had(request: APIRequestContext): Promise<Record<string, string[]>> {
  const all = await Promise.all(KINDS.map(async (kind) => {
    const given = await (await request.get(`${API}/api/${kind}`)).json();
    return [kind, (kind === "ways" ? given.ways : given).map(({ id }: { id: string }) => id)] as const;
  }));
  return Object.fromEntries(all);
}
let before: Record<string, string[]>;
let instructions: string;
test.beforeEach(async ({ request }) => {
  before = await had(request);
  instructions = (await (await request.get(`${API}/api/settings`)).json()).global_instructions;
  // With none here, those of the export come.
  await request.put(`${API}/api/settings`, { data: { global_instructions: "" } });
});
test.afterEach(async ({ request }) => {
  // One left waiting for a yes would be in the way of the next test's.
  const place = await request.get(`${API}/api/imports/place?size=0`);
  if (place.status() === 409) await request.delete(`${API}/api/imports/${(await place.json()).params.id}`);
  const after = await had(request);
  for (const kind of KINDS) {
    for (const id of after[kind].filter((one) => !before[kind].includes(one))) await request.delete(`${API}/api/${kind}/${id}`);
  }
  await request.put(`${API}/api/settings`, { data: { global_instructions: instructions } });
});

/** Where an import is, said by the test and not by the server. */
const state = (how: Partial<ImportState>): ImportState =>
  ({ id: "i1", state: "checking", read: 30, total: 100, preview: null, done: null, error: null, ...how });
const itsState = /\/api\/imports\/(?!place)[^/]+$/;
const says = (page: Page, how: Partial<ImportState>) => page.route(itsState, (route) => route.fulfill({ json: state(how) }));

test("both parts of an export are sent, what they bring is read, and a yes adds it, @desktop", async ({ page, request }) => {
  await page.goto("/#/settings");
  const region = await spoken(page).elementHandle();
  await choose(page, parts());
  await expect(spoken(page)).toHaveText(t("settings.import.ready"));
  await expect(section(page)).toContainText("New: 2 characters, 2 personas, 3 conversations");
  await expect(section(page)).toContainText("With 11 messages, 5 facts in memory, and 3 pictures.");
  await expect(section(page).locator("[data-shortfall]")).toContainText("1 conversation could not be read in full");
  expect(await had(request), "nothing comes before the yes").toEqual(before);

  const second = pressedAtOnce(page, t("settings.import.see"));
  await press(button(page, "confirm"), () => expect(spoken(page)).toHaveText(t("settings.import.done"), { timeout: 3000 }));
  await second;
  await expect(page, "a link is as deaf as a button then").toHaveURL(/#\/settings$/);
  expect(await region!.evaluate((node) => node.textContent), "the same region from the start on").toBe(t("settings.import.done"));
  await expect(section(page)).toContainText("Added: 2 characters, 2 personas, 3 conversations");
  // What Settings had read already is read again.
  await expect(instructionsBox(page)).toHaveValue("Keep every reply under ten lines.");
  await expect(page.locator('main a[href*="/settings/way/"]').filter({ hasText: "(Anna)" })).not.toHaveCount(0);

  await press(section(page).getByRole("link", { name: t("settings.import.see") }), () => expect(page).toHaveURL(/#\/chat$/, { timeout: 300 }));
  await page.locator("main").getByRole("link", { name: "The night of the storm", exact: false }).filter({ hasNotText: "(2)" }).first().click();
  const messages = page.locator("[data-message-id]");
  await expect(messages).toHaveCount(8);
  // A reply with its three versions, and the one that was shown.
  await expect(messages.first()).toContainText(/[123]\s*\/\s*3/);
  const panel = await openPanel(page);
  await expect(panel).toContainText("Tomas cannot swim.");
  await expect(panel).toContainText("Tomas holds the cellar key until the bell.");
});

test("the same export again brings nothing, and one thing changed since comes as a copy", async ({ page, request }) => {
  const store = stamp();
  await page.goto("/#/settings");
  await choose(page, parts({ store }));
  await press(button(page, "confirm"), () => expect(spoken(page)).toHaveText(t("settings.import.done"), { timeout: 3000 }));
  await choose(page, parts({ store }));
  await expect(spoken(page)).toHaveText(t("settings.import.nothing"));
  await expect(section(page)).toContainText("Already imported, and unchanged on Anna since: 2 characters, 2 personas, 3 conversations");
  // Nothing waits for a yes: the place is free for another device, and the page has nothing to find again.
  await expect.poll(async () => (await request.get(`${API}/api/imports/place?size=1`)).status()).toBe(204);
  expect(await page.evaluate(() => localStorage.getItem("evermind:import"))).toBeNull();
  // The second press of a double tap is not for the button that takes the place of the first: one that
  // comes as soon as it is there opens no picker.
  let picking = false;
  page.on("filechooser", () => (picking = true));
  const second = pressedAtOnce(page, t("settings.import.choose"));
  await press(section(page).getByRole("button", { name: t("common.close") }), () => expect(button(page, "choose")).toBeVisible({ timeout: 300 }));
  await second;
  expect(picking).toBe(false);
  await expect(section(page)).toContainText(/Last import: \w+ \d+\./);
  await choose(page, parts({ store, change: (line) => (line.id === "id-9" ? { ...line, title: "Another night" } : line) }));
  await expect(section(page)).toContainText("Changed on Anna since your last import: 1 conversation.");
  await press(button(page, "decline"), () => expect(spoken(page)).toHaveText(t("settings.import.cancelled"), { timeout: 1000 }));
});

test("a file that cannot be taken is refused in words that say what to do", async ({ page }) => {
  await page.goto("/#/settings");
  const refusal = section(page).getByRole("alert");
  const [one, two] = parts();
  for (const [files, told] of [
    [parts({ change: (line) => ("format" in line ? { ...line, version: 2 } : line) }), t("errors.import.newer")],
    [[one], t("errors.import.partsMissingMore", { count: "1", missing: "2" })],
    [[two], t("errors.import.partsMissing", { count: "1", missing: "1" })],
    [[one, { ...two, buffer: two.buffer.subarray(0, 3000) }], t("errors.import.partCut", { part: "2" })],
    [[one, parts()[1]], t("errors.import.mixedNamed", { name: `\u2068${two.name}\u2069` })],
    [[one, { ...two, buffer: Buffer.alloc(0) }], t("errors.import.emptyNamed", { name: `\u2068${two.name}\u2069` })],
    [[{ ...one, name: "holiday.zip", buffer: Buffer.from("PK") }], t("errors.import.notEvermindNamed", { name: "\u2068holiday.zip\u2069" })],
  ] as const) {
    await choose(page, [...files]);
    await expect(refusal).toHaveText(`${told}${t("settings.import.untouched")}`);
    // Let go of, or a browser says nothing of the same file chosen again.
    expect(await section(page).locator('input[type="file"]').inputValue()).toBe("");
    await expect(spoken(page)).toHaveText("");
  }
});

test("a page loaded again finds its import wherever it is", async ({ page }) => {
  // The day of the last one is for who begins another: it is read at the start alone.
  let listed = 0;
  page.on("requestfinished", (request) => { if (request.method() === "GET" && /\/api\/imports$/.test(request.url())) listed++; });
  await page.goto("/#/settings");
  // Its files on their way: they go with the page.
  const sent = /\/api\/imports$/;
  const held: Route[] = [];
  await page.route(sent, (route) => void held.push(route));
  await choose(page, parts());
  await expect.poll(() => held.length).toBe(1);
  await expect(spoken(page)).toHaveText(t("settings.import.sending"));
  await page.reload();
  await expect(section(page).getByRole("alert")).toContainText(t("errors.import.notReceived"));
  await page.unrouteAll();

  // Checked: the server goes on, told of here as being in the middle of it.
  await says(page, { state: "checking" });
  await choose(page, parts());
  await expect(section(page).getByRole("progressbar")).toHaveAttribute("aria-valuetext", "30%");
  await page.reload();
  await expect(section(page).getByRole("progressbar")).toHaveAttribute("aria-valuetext", "30%");
  await page.unrouteAll();
  // Waiting for a yes.
  await expect(spoken(page)).toHaveText(t("settings.import.ready"));
  listed = 0;
  await page.reload();
  await expect(spoken(page)).toHaveText(t("settings.import.ready"));
  await page.evaluate(() => new Promise((done) => setTimeout(done, 300)));
  expect(listed).toBe(0);
  // Written.
  let written = false;
  await page.route(itsState, (route) => (written ? route.fulfill({ json: state({ state: "writing" }) }) : route.continue()));
  await press(button(page, "confirm"), async () => {
    written = true;
    await expect(spoken(page)).toHaveText(t("settings.import.writing"), { timeout: 1000 });
  });
  await page.reload();
  await expect(spoken(page)).toHaveText(t("settings.import.writing"));
  await page.unrouteAll();
  await expect(spoken(page)).toHaveText(t("settings.import.done"));
  // Its end was shown: the next time, what there is to say is the day.
  await page.reload();
  await expect(section(page)).toContainText(/Last import: \w+ \d+\./);
  expect(listed).toBe(1);
});

test("an import the server no longer knows did not happen, unless it is in its list", async ({ page }) => {
  await page.goto("/#/settings");
  const remembers = () => page.evaluate(() => localStorage.setItem("evermind:import", "gone"));
  await remembers();
  await page.reload();
  await expect(spoken(page)).toHaveText(t("settings.import.gone"));
  await page.route(/\/api\/imports$/, (route) => route.fulfill({ json: [{
    id: "gone", exported_at: "", imported_at: "2026-11-08T23:00:00+00:00",
    counts: { characters: 1, personas: 0, conversations: 0, ways: 0, messages: 0, facts: 0, images: 0 },
  }] }));
  await remembers();
  await page.reload();
  await expect(spoken(page)).toHaveText(t("settings.import.done"));
});

test("the files go on their way with Settings left, and stop when they are told to", async ({ page }) => {
  await page.goto("/#/settings");
  const link = await page.context().newCDPSession(page);
  await link.send("Network.enable");
  await link.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: 20_000 });
  // A line of nothing but a name, some hundreds of kilobytes of it.
  const long = parts({ change: (line) => (line.id === "id-6" ? { ...line, description: "x".repeat(400_000) } : line) });
  await choose(page, long);
  const bar = section(page).getByRole("progressbar");
  await expect(bar).toHaveAttribute("aria-valuetext", /^[1-9]\d?%$/);
  await go(page, "/personas");
  await expect(section(page)).toHaveCount(0);
  await go(page, "/settings");
  await expect(bar).toHaveAttribute("aria-valuetext", /^[1-9]\d?%$/);
  await press(button(page, "stop"), () => expect(spoken(page)).toHaveText(t("settings.import.cancelled"), { timeout: 300 }));
  await link.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  // The place they had is free again.
  await choose(page, parts());
  await expect(spoken(page)).toHaveText(t("settings.import.ready"));
});

test("Stop is one button from the sending to the checking: pressed as one becomes the other, it is heard", async ({ page }) => {
  await page.goto("/#/settings");
  const held: Route[] = [];
  await page.route(/\/api\/imports$/, (route) => (route.request().method() === "POST" ? void held.push(route) : route.continue()));
  await says(page, { state: "checking" });
  await choose(page, parts());
  await expect.poll(() => held.length).toBe(1);
  const stop = (await button(page, "stop").elementHandle())!;
  await stop.focus();
  const pressed = page.evaluate(([stop, checking]) => new Promise<boolean>((done) => {
    const look = () => {
      if (document.querySelector("[data-import] [role=status]")!.textContent !== checking) return void requestAnimationFrame(look);
      const kept = document.activeElement === stop;
      (stop as HTMLElement).click();
      done(kept);
    };
    look();
  }), [stop, t("settings.import.checking")] as const);
  // Past the first moments of the sending, when the second tap of the choice would stop it.
  await page.evaluate(() => new Promise((done) => setTimeout(done, 600)));
  await held[0].fulfill({ status: 202, json: { id: "i1" } });
  expect(await pressed, "the same button, with its focus").toBe(true);
  await expect(spoken(page)).toHaveText(t("settings.import.cancelled"));
});

test("a yes that does not arrive is asked for again, and an Evermind that does not answer is waited for", async ({ page }) => {
  await page.goto("/#/settings");
  await instructionsBox(page).fill("Half a thought");
  await choose(page, parts());
  await expect(spoken(page)).toHaveText(t("settings.import.ready"));
  let away = true;
  await page.route(/\/api\/imports\//, (route) => (away ? route.abort("connectionrefused") : route.continue()));
  await press(button(page, "confirm"), () => expect(spoken(page)).toHaveText(t("settings.import.unanswered"), { timeout: 300 }));
  away = false;
  await expect(section(page).getByRole("alert")).toHaveText(t("settings.import.unheard"));
  await expect(spoken(page)).toHaveText(t("settings.import.ready"));
  await press(button(page, "confirm"), () => expect(spoken(page)).toHaveText(t("settings.import.done"), { timeout: 3000 }));
  // The instructions that came are shown to whoever has typed none meanwhile.
  await expect(page.locator('main a[href*="/settings/way/"]').filter({ hasText: "(Anna)" })).not.toHaveCount(0);
  await expect(instructionsBox(page)).toHaveValue("Half a thought");
});

test("at the keyboard, the focus goes to the control that takes the place of the one pressed, @desktop", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "a keyboard");
  await page.goto("/#/settings");
  await says(page, { state: "checking" });
  const chooser = page.waitForEvent("filechooser");
  await button(page, "choose").focus();
  await page.keyboard.press("Enter");
  await (await chooser).setFiles(parts());
  await expect(section(page).getByRole("progressbar")).toHaveAttribute("aria-valuetext", "30%");
  await expect(button(page, "stop")).toBeFocused();
  await page.unrouteAll();
  await expect(button(page, "confirm")).toBeFocused();
  // With nothing to press, it is on what is said; the second press of two is for nothing that came since.
  let writing = true;
  await page.route(itsState, (route) => (writing ? route.fulfill({ json: state({ state: "writing" }) }) : route.continue()));
  await page.evaluate(() => new Promise((done) => setTimeout(done, 600)));
  await page.keyboard.press("Enter");
  await expect(spoken(page)).toHaveText(t("settings.import.writing"));
  await expect(spoken(page)).toBeFocused();
  writing = false;
  await expect(section(page).getByRole("link", { name: t("settings.import.see") })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#\/settings$/);
});

const fates = { new: 1234, same: 12, copies: 3 };
const rich: ImportPreview = {
  exported_at: "2026-11-08T23:00:00+00:00", last_import: null, characters: fates, personas: fates, conversations: fates, ways: fates,
  messages: 60_000, facts: 1234, images: 400, images_missing: 2,
  incomplete: {
    characters: { count: 1, named: [{ name: "Wilhelmina von der Nachtigallenschlucht" }] },
    conversations: { count: 30, named: Array.from({ length: 20 }, (_, n) => ({ name: n % 2 ? "" : `The night of the storm ${n}`, character: "The Tide House", versions_lost: false })) },
  },
  // One word, longer than any line here.
  played_as: { persona: "Nebelschwadenwandererinnungsvorsitzendenenkelin", conversations: 3 },
  settings_kept: { global_instructions: 1, auto_memory: 1, default_play_style: 1, default_persona: 1, built_in_ways: 2 },
  settings_taken: { global_instructions: 1, default_persona: 1 }, bytes: 1,
};

const same = { new: 0, same: 1234, copies: 0 };
const cameBefore: ImportPreview = {
  ...rich, characters: same, personas: same, conversations: same, ways: same, messages: 0, facts: 0, images: 0, images_missing: 0,
  incomplete: { characters: { count: 0, named: [] }, conversations: { count: 0, named: [] } }, played_as: null, settings_taken: {},
};

for (const locale of ["en", "fr", "de", "es"] as const) {
  test(`each of its steps fits a small phone, with the largest text too, and has its words, in ${locale}`, async ({ page }, info) => {
    test.skip(info.project.name !== "phone", "a phone's widths");
    /** The section as it stands, at each width and size of text. `folded`: names are hidden on purpose. */
    const holds = async (step: string, { folded = false } = {}) => {
      for (const [width, root] of [[390, ""], [320, ""], [320, "32px"]] as const) {
        await page.setViewportSize({ width, height: 800 });
        await page.evaluate(rootAt, root);
        // A button takes its new size little by little.
        await settled(page, true);
        const where = `${step}, at ${width}px ${root}`;
        expect.soft(await misfits(page, "[data-import]", { words: !folded, syllables: !folded }), where).toEqual([]);
        if (!folded) expect.soft(await namesHold(page, "[data-import]"), where).toEqual([]);
        for (const one of await section(page, locale).locator("button, a.btn").all()) {
          expect.soft((await one.boundingBox())!.height, `${await one.innerText()}, ${where}`).toBeGreaterThanOrEqual(44);
        }
        // A key with no sentence is shown as it is written in the code, and so is a name left unfilled.
        expect.soft(await section(page, locale).innerText(), where).not.toMatch(/settings\.|errors\.|\{|\}|undefined/);
      }
    };
    await page.emulateMedia({ reducedMotion: "reduce" });
    await inLocale(page, locale);
    await page.addInitScript(() => localStorage.setItem("evermind:import", "i1"));
    const failed = (kind: string, params?: Record<string, number | string>): Partial<ImportState> =>
      ({ state: "failed", error: { error: "The server's own words.", kind, params } });
    for (const [step, how, said] of [
      ["checking", { state: "checking" }, "settings.import.checking"],
      ["ready", { state: "ready", preview: rich }, "settings.import.ready"],
      ["nothing to add", { state: "ready", preview: cameBefore }, "settings.import.nothing"],
      ["writing", { state: "writing" }, "settings.import.writing"],
      ["done", { state: "done", done: { id: "i1", exported_at: "", imported_at: "", counts: { characters: 31, personas: 2, conversations: 1234, ways: 3, messages: 60_000, facts: 1234, images: 40 } } }, "settings.import.done"],
      ["given up", { state: "cancelled" }, "settings.import.cancelled"],
      ["damaged", failed("import_damaged", { what: "character", name: "Wilhelmina von der Nachtigallenschlucht" }), "errors.import.damaged"],
      ["a part cut short", failed("import_part_cut", { part: 2 }), "settings.import.untouched"],
      ["no room", failed("import_no_room", { to_free: 1_834_000_000 }), "settings.import.untouched"],
      ["no memory", failed("import_no_memory"), "errors.import.noMemory"],
      ["newer", failed("import_newer", { version: 2, file: 1 }), "errors.import.newer"],
      ["stale", failed("import_stale"), "errors.import.stale"],
    ] as const) {
      await says(page, how as Partial<ImportState>);
      await page.goto("/#/settings");
      await page.reload();
      await expect(section(page, locale)).toContainText(t(said, undefined, locale));
      await holds(step, { folded: step === "ready" });
      // A name breaks anywhere in the red box, and the words around it need not.
      if (step === "a part cut short") {
        const longest = { en: "incomplete", fr: "téléchargement", de: "wahrscheinlich", es: "seguramente" }[locale];
        expect.soft(await wordPieces(page, section(page, locale).getByRole("alert"), longest)).toEqual([longest]);
      }
      if (step === "ready") {
        const less = section(page, locale).getByRole("button", { name: t("ui.folded.less", undefined, locale) });
        await press(section(page, locale).getByRole("button", { name: t("ui.folded.more", undefined, locale) }), () => expect(less).toBeVisible({ timeout: 300 }));
        await holds("every name shown");
      }
      await page.unrouteAll();
    }
    await page.route(itsState, (route) => route.abort("connectionrefused"));
    await page.reload();
    await expect(spoken(page, locale)).toHaveText(t("settings.import.unanswered", undefined, locale));
    await holds("no answer");
    await page.unrouteAll();
    await expect(spoken(page, locale)).toHaveText(t("settings.import.gone", undefined, locale));
    await holds("gone");
  });
}
