import { expect, test, type Download, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { misfits, rootAt, settled, t } from "../e2e/fixtures";
import type { ExportEnd, ExportHeader, ExportRecord } from "../src/data/exportFormat";
import { flaws } from "../src/data/exportFormat.fixture";
import { answer, changeStore, conversationWith, entry, makeCard, open, seed, speaks, stored, withPortrait } from "./fixtures";

/** Everything the person has here leaves as a file they download, from the bottom of Settings. */

const section = (page: Page, locale = "en") => page.getByRole("region", { name: t("settings.export.title", undefined, locale) });
const button = (page: Page, key: string, locale = "en") =>
  section(page, locale).getByRole("button", { name: t(`settings.export.${key}`, undefined, locale), exact: true });
const spoken = (page: Page, locale = "en") => section(page, locale).getByRole("status");

/** Goes to another screen without loading the page again, as a link of it does. */
const go = (page: Page, route: string) => page.evaluate((to) => { location.hash = to; }, `#${route}`);

/** Holds what this page reads under the keys that start with `of`, and notes its every call. */
const hold = (page: Page, of: string) => page.evaluate((of) => {
  const { host } = window.evermindFake!;
  const held = { calls: [] as string[], letGo: () => {} };
  const gate = new Promise<void>((resolve) => (held.letGo = resolve));
  host.beforeCall = async (call, key) => {
    held.calls.push(`${call} ${key}`);
    if (call === "get" && key.startsWith(of)) await gate;
  };
  Object.assign(window, { heldCalls: held });
}, of);
type Held = { heldCalls: { calls: string[]; letGo: () => void } };
const letGo = (page: Page) => page.evaluate(() => (window as unknown as Held).heldCalls.letGo());
const calls = (page: Page) => page.evaluate(() => (window as unknown as Held).heldCalls.calls);

/** Presses a control that hears nothing in the first moments of its step, and that may be gone by the time
 *  it is pressed again. */
async function press(page: Page, key: string, after: () => Promise<unknown>, locale = "en"): Promise<void> {
  await expect(async () => {
    if (await button(page, key, locale).isVisible()) await button(page, key, locale).click({ timeout: 1_000 });
    await after();
  }).toPass({ intervals: [100, 250, 250] });
}

/** So many conversations with one character, made in one go. */
async function conversations(page: Page, count: number): Promise<string[]> {
  const card = await makeCard(page);
  return seed(page, async ({ data }, { count, card }) => {
    const made: string[] = [];
    for (let n = 0; n < count; n++) made.push((await data.conversations.create({ character_id: card } as never)).id);
    return made;
  }, { count, card: card.id });
}

/** A downloaded part, read as a reader reads one: compressed or not, told by its first two bytes. */
async function read(download: Download) {
  const bytes = await readFile(await download.path());
  const zipped = bytes[0] === 0x1f && bytes[1] === 0x8b;
  const lines = (zipped ? gunzipSync(bytes) : bytes).toString("utf8").split("\n");
  expect(lines.pop(), "its last line has its end").toBe("");
  const [header, ...rest] = lines.map((line) => JSON.parse(line) as ExportHeader | ExportRecord | ExportEnd);
  const end = rest.pop() as ExportEnd;
  return { zipped, size: bytes.length, header: header as ExportHeader, records: rest as ExportRecord[], end };
}

test("everything here leaves in one file the person downloads, and it stays until they are done with it", async ({ page }) => {
  const first = await conversationWith(page, ["Who keeps the lamp?", "She does. « Évidemment » 灯."], { name: "Wilhelmina" });
  const second = await conversationWith(page, ["Where to?", "North."], { name: "Juno" });
  const alone = await makeCard(page, { name: "Vane" });
  await withPortrait(page, alone.id);
  await seed(page, async ({ data }, id) => {
    await data.personas.create({ name: "Tom", description: "A keeper." } as never);
    await data.memories.create(id, { content: "She keeps the key." });
  }, first.id);

  const downloads: Download[] = [];
  page.on("download", (download) => downloads.push(download));
  await open(page, "/settings");
  // A screen reader hears a region that was there before what it says.
  const region = await spoken(page).elementHandle();
  await button(page, "prepare").click();
  await expect(spoken(page)).toHaveText(/^Your file is ready \(\d+\skB\)\.$/);
  expect(await region!.evaluate((node) => node.textContent), "the same region from the start on").toContain("Your file is ready");
  expect(downloads, "nothing is downloaded by itself").toEqual([]);
  await expect(section(page).locator("[data-shortfall]")).toHaveCount(0);

  // Not downloaded yet: what would lose it asks first.
  await press(page, "drop", () => expect(page.getByRole("alertdialog")).toBeVisible({ timeout: 200 }));
  await expect(page.getByRole("alertdialog", { name: t("settings.export.dropAsk", { count: 1 }), exact: true })).toContainText(t("settings.export.lostFile"));
  await expect(page.getByRole("alertdialog").getByRole("button").last()).toHaveText(t("settings.export.drop"));
  await answer(page, false);
  await press(page, "again", () => expect(page.getByRole("alertdialog")).toBeVisible({ timeout: 200 }));
  await expect(page.getByRole("alertdialog").getByRole("button").last()).toHaveText(t("settings.export.again"));
  await answer(page, false);

  const asked = page.waitForEvent("download");
  // A double tap is one download.
  await button(page, "download").dblclick();
  const download = await asked;
  expect(download.suggestedFilename()).toMatch(/^evermind-\d{4}-\d\d-\d\d\.evermind$/);
  const { zipped, header, records, end } = await read(download);
  expect(zipped, "compressed").toBe(true);
  expect(header).toMatchObject({ format: "evermind-export", part: 1 });
  expect(end).toMatchObject({ part: 1, last: true, records: records.length });
  expect(flaws(records)).toEqual([]);
  const of = <K extends ExportRecord["kind"]>(kind: K) => records.filter((one): one is Extract<ExportRecord, { kind: K }> => one.kind === kind);
  expect(of("character").map(({ id, name }) => [id, name]).sort()).toEqual(
    [[first.character_id, "Wilhelmina"], [second.character_id, "Juno"], [alone.id, "Vane"]].sort(),
  );
  expect(of("conversation").map(({ id }) => id).sort()).toEqual([first.id, second.id].sort());
  for (const convo of [first, second]) {
    expect(of("message").filter((one) => one.conversation === convo.id).map(({ variants }) => variants))
      .toEqual(convo.messages.map(({ variants }) => variants));
  }
  expect(of("persona").map(({ name }) => name)).toEqual(["Tom"]);
  expect(of("fact").map(({ content }) => content)).toEqual(["She keeps the key."]);
  expect(of("image").map(({ id }) => id)).toEqual([of("character").find(({ id }) => id === alone.id)!.avatar]);

  // Marked, and there still after a walk through the app.
  const marked = section(page).getByRole("button", { name: `${t("settings.export.download")}, ${t("settings.export.asked")}` });
  await expect(marked).toBeVisible();
  await go(page, "/personas");
  await expect(page.getByText("A keeper.")).toBeVisible();
  await go(page, "/settings");
  await expect(marked).toBeVisible();
  // A browser may have refused the download, and says nothing of it: the person is told to look.
  for (const [key, yes] of [["again", false], ["drop", true]] as const) {
    await press(page, key, () => expect(page.getByRole("alertdialog")).toBeVisible({ timeout: 200 }));
    await expect(page.getByRole("alertdialog", { name: t(`settings.export.${key}Ask`, { count: 1 }), exact: true }))
      .toContainText(t("settings.export.look", { count: 1 }));
    await expect(page.getByRole("alertdialog").getByRole("button").last()).toHaveText(t(`settings.export.${key}`));
    await answer(page, yes);
  }
  await expect(button(page, "prepare")).toBeVisible();
  expect(downloads).toHaveLength(1);
});

/** Makes a card too large for a file, by more entries than its line holds, each kept as short as one is. */
async function tooLarge(page: Page, id: string): Promise<void> {
  const { lore } = (await stored<{ lore: { set: string } }>(page, `char/${id}`))!;
  await changeStore(page, (entries) => {
    const key = `lore/${id}/${lore.set}/00`;
    entries.set(key, { ...entries.get(key)!, value: { entries: Array.from({ length: 70_000 }, () => ({})) } });
  });
}

/** And a conversation, by the marks of the versions its last message keeps apart. */
async function tooMarked(page: Page, id: string): Promise<void> {
  const { tail } = (await stored<{ tail: { id: string; variants: string[] }[] }>(page, `c/${id}`))!;
  const last = tail.at(-1)!;
  const name = (n: number) => `${String(n).padStart(8, "0")}-0123456789ab`;
  const apart = [1, 2, 3, 4, 5];
  await changeStore(page, (entries) => {
    const root = entries.get(`c/${id}`)!;
    const marked = { ...last, variants: [last.variants[0], ...apart.map(() => "")], away: Object.fromEntries(apart.map((n) => [name(n), [n]])) };
    entries.set(`c/${id}`, { ...root, value: { ...root.value as object, tail: [...tail.slice(0, -1), marked] } });
    for (const n of apart) {
      entries.set(`v/${id}/${name(n)}`, entry({ m: last.id, v: { [n]: { t: "Again.", k: { cut: Array.from({ length: 125_000 }, () => 1) } } } }));
    }
  });
}

test("what is too large for a file is named and left whole out of it, and all the rest is in it", async ({ page }) => {
  const small = await conversationWith(page, ["Who keeps the lamp?", "She does."], { name: "Wilhelmina" });
  const lore_entries = [{ keys: ["tide"], content: "It comes in at four." }];
  const large = await conversationWith(page, ["Where to?", "North."], { name: "Juno", lore_entries });
  const long = await conversationWith(page, ["Again?", "Again."], { name: "Ilse" });
  await tooLarge(page, large.character_id);
  await tooMarked(page, long.id);
  await open(page, "/settings");
  await button(page, "prepare").click();
  await expect(spoken(page)).toHaveText(/^Your file is ready \(.*\)\. Not everything is in it: see below\.$/);
  const named = section(page).locator("[data-shortfall] > div");
  await expect(named).toHaveText([
    `${t("settings.export.tooLargeCharacters", { count: 1 })}Juno`, `${t("settings.export.withTheirCharacter", { count: 1 })}Untitled ·\u00a0Juno`,
    `${t("settings.export.tooLargeConversations", { count: 1 })}Untitled ·\u00a0Ilse`,
  ]);
  const asked = page.waitForEvent("download");
  await press(page, "download", () => expect(section(page).locator("svg.lucide-check")).toBeVisible({ timeout: 200 }));
  const { records } = await read(await asked);
  expect(flaws(records)).toEqual([]);
  const told = JSON.stringify(records);
  expect([small, long].every(({ character_id }) => told.includes(character_id))).toBe(true);
  expect([large.character_id, large.id, long.id].filter((id) => told.includes(id))).toEqual([]);
  const said = records.filter((one) => one.kind === "message");
  expect(said.map(({ conversation, variants }) => [conversation, variants])).toEqual(small.messages.map(({ variants }) => [small.id, variants]));
});

test("stopped while it reads, it is back at the start, and asks for nothing more", async ({ page }) => {
  // More than are asked for at once.
  await conversations(page, 8);
  await open(page, "/settings");
  await hold(page, "c/");
  // The second press of a double tap is not for the button that takes the place of the first.
  await button(page, "prepare").dblclick();
  // The card is read, the conversations are not.
  await expect(section(page).getByRole("progressbar")).toHaveAttribute("aria-valuetext", "1 of 9");
  await expect(spoken(page)).toHaveText("Reading…");
  await press(page, "stop", () => expect(button(page, "prepare")).toBeVisible({ timeout: 200 }));
  await expect(section(page).getByRole("alert")).toHaveCount(0);
  await expect(spoken(page)).toHaveText("");

  const before = await calls(page);
  expect(before.filter((call) => /^get c\//.test(call)), "some of the conversations were being read").toHaveLength(4);
  await letGo(page);
  // The page has its turn many times over: what would have been read after them would be by now.
  await page.evaluate(() => new Promise((done) => setTimeout(done, 100)));
  expect(await calls(page)).toEqual(before);

  await press(page, "prepare", () => expect(button(page, "download")).toBeVisible({ timeout: 1000 }));
});

test("it goes on while the person plays, and is found where it is", async ({ page }) => {
  const played = await conversationWith(page, ["Who keeps the lamp?", "She does."], { name: "Wilhelmina" });
  const held = await conversationWith(page, ["Where to?", "North."], { name: "Juno" });
  await open(page, "/settings");
  await hold(page, `c/${held.id}`);
  await button(page, "prepare").click();
  const bar = section(page).getByRole("progressbar");
  await expect(bar).toHaveAttribute("aria-valuemax", "4");

  await go(page, `/chat/${played.id}`);
  await expect(page.locator("[data-message-id]").last()).toContainText("She does.");
  await go(page, "/settings");
  // The one under way, not another: still held at the same conversation, which was asked for once.
  await expect(bar).toHaveAttribute("aria-valuetext", /^[23] of 4$/);
  expect((await calls(page)).filter((call) => call === `get c/${held.id}`)).toHaveLength(1);

  await go(page, "/personas");
  await letGo(page);
  await go(page, "/settings");
  await expect(button(page, "download")).toBeVisible();
});

test("an export that fails says why in its place, and can be prepared again", async ({ page }) => {
  await seed(page, ({ data }) => data.settings.update({ auto_memory: false }));
  await open(page, "/settings");
  // The name it gives the storage, the first time: refused once, by a refusal nobody waits behind.
  await page.evaluate(() => window.evermindFake!.host.failNext("set", "value_too_large"));
  await button(page, "prepare").click();
  await expect(section(page).getByRole("alert")).toHaveText(t("errors.valueTooLarge"));
  await expect(spoken(page)).toHaveText("");
  await press(page, "prepare", () => expect(button(page, "download")).toBeVisible({ timeout: 1000 }));
  await expect(section(page).getByRole("alert")).toHaveCount(0);
});

test("the page stays where the person reads it when the file is ready", async ({ page }) => {
  await conversationWith(page, ["Who?", "Her."]);
  await open(page, "/settings");
  await hold(page, "c/");
  // Its focus goes with it to what takes its place, at the bottom of the page.
  await button(page, "prepare").click();
  await expect(button(page, "stop")).toBeFocused();
  const main = page.locator("main");
  await main.evaluate((node) => node.scrollTo(0, 0));
  await letGo(page);
  await expect(button(page, "download")).toBeFocused();
  expect(await main.evaluate((node) => node.scrollTop)).toBe(0);
});

test("at the keyboard, the focus goes to the control that takes the place of the one pressed", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "a keyboard");
  await conversationWith(page, ["Who?", "Her."]);
  await open(page, "/settings");
  await hold(page, "c/");
  await button(page, "prepare").focus();
  await page.keyboard.press("Enter");
  await expect(button(page, "stop")).toBeFocused();
  // Enter twice, as a double click is.
  await page.keyboard.press("Enter");
  await expect(button(page, "stop")).toBeFocused();
  // Held down for longer than a step stays deaf, it is one press.
  await page.evaluate(() => new Promise((done) => setTimeout(done, 600)));
  await page.keyboard.down("Enter");
  await expect(button(page, "prepare")).toBeFocused();
  await page.evaluate(() => new Promise((done) => setTimeout(done, 600)));
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(button(page, "prepare")).toBeFocused();
  await expect(async () => {
    await page.keyboard.press("Enter");
    await expect(button(page, "stop")).toBeFocused({ timeout: 100 });
  }).toPass({ intervals: [100, 250, 250] });
  await expect(async () => {
    await page.keyboard.press("Enter");
    await expect(button(page, "prepare")).toBeFocused({ timeout: 100 });
  }).toPass({ intervals: [100, 250, 250] });
  await expect(async () => {
    await page.keyboard.press("Enter");
    await expect(button(page, "stop")).toBeFocused({ timeout: 100 });
  }).toPass({ intervals: [100, 250, 250] });
  // Another window in front takes it from the button, and gives it back to what is there by then.
  await page.evaluate(() => {
    document.hasFocus = () => false;
    (document.activeElement as HTMLElement).blur();
  });
  await letGo(page);
  await expect(button(page, "download")).toBeFocused();
  await page.evaluate(() => Reflect.deleteProperty(document, "hasFocus"));

  // Through the box that asks first too.
  await expect(async () => {
    if (!(await page.getByRole("alertdialog").isVisible())) {
      await button(page, "drop").focus();
      await page.keyboard.press("Enter");
    }
    await expect(page.getByRole("alertdialog")).toBeVisible({ timeout: 100 });
  }).toPass({ intervals: [100, 250, 250] });
  await answer(page, true);
  await expect(button(page, "prepare")).toBeFocused();

  // Moved elsewhere meanwhile, it stays there.
  const elsewhere = page.getByRole("checkbox").first();
  await press(page, "prepare", () => expect(button(page, "prepare")).toBeHidden({ timeout: 100 }));
  await elsewhere.focus();
  await expect(button(page, "download")).toBeVisible();
  await expect(elsewhere).toBeFocused();
});

/** The characters drawn at the start of a line, apart from the title they are beside, where a line would hold
 *  them with its last word. */
const partedFromTheirTitle = (page: Page) => page.locator("[data-shortfall] li").evaluateAll((items) => items.flatMap((item) => {
  const places: { letter: string; line: number; left: number; right: number }[] = [];
  const texts = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
  for (let node = texts.nextNode(); node; node = texts.nextNode()) {
    for (let at = 0; at < node.textContent!.length; at++) {
      const letter = document.createRange();
      letter.setStart(node, at);
      letter.setEnd(node, at + 1);
      const box = [...letter.getClientRects()].find(({ width }) => width > 0);
      if (box) places.push({ letter: node.textContent![at], line: Math.round(box.bottom), left: box.left, right: box.right });
    }
  }
  const dot = places.findIndex(({ letter }) => letter === "·");
  if (dot === -1) return [];
  const same = (a: number, b: number) => Math.abs(places[a].line - places[b].line) < 6;
  let last = dot - 1;
  while (!places[last].letter.trim()) last--;
  if (same(last, dot)) return [];
  let first = last;
  while (first > 0 && places[first - 1].letter.trim()) first--;
  const room = item.getBoundingClientRect().width;
  const together = places[last].right - places[first].left + places.at(-1)!.right - places[dot].left;
  return together < room - 12 ? [`${item.textContent} in ${Math.round(room)}px`] : [];
}));

for (const locale of ["en", "fr", "de", "es"] as const) {
  test(`each of its steps fits a small phone, with the largest text too, and has its words, in ${locale}`, async ({ page }, info) => {
    test.skip(info.project.name !== "phone", "a phone's widths");
    const say = (key: string, vars?: Record<string, string | number>) => t(`settings.export.${key}`, vars, locale);
    /** The section as it stands, at each width and size of text. `folded`: names are hidden on purpose. */
    const holds = async (step: string, { folded = false } = {}) => {
      for (const [width, root] of [[390, ""], [320, ""], [320, "32px"]] as const) {
        await page.setViewportSize({ width, height: 800 });
        await page.evaluate(rootAt, root);
        // A button takes its new size little by little.
        await settled(page, true);
        const where = `${step}, at ${width}px ${root}`;
        expect.soft(await misfits(page, "[data-export]", { words: !folded, syllables: !folded }), where).toEqual([]);
        for (const one of await section(page, locale).getByRole("button").all()) {
          expect.soft((await one.boundingBox())!.height, `${await one.innerText()}, ${where}`).toBeGreaterThanOrEqual(44);
          // In the frame it is in, which is narrower than the page.
          expect.soft(await one.evaluate((node) => node.closest("[data-shortfall], .panel")!.getBoundingClientRect().right - node.getBoundingClientRect().right),
            `${await one.innerText()}, ${where}`).toBeGreaterThan(0);
        }
        if (!folded) expect.soft(await partedFromTheirTitle(page), where).toEqual([]);
        // A key with no sentence is shown as it is written in the code, and so is a name left unfilled.
        expect.soft(await section(page, locale).innerText(), where).not.toMatch(/settings\.|\{|\}|undefined/);
      }
    };
    await page.emulateMedia({ reducedMotion: "reduce" });

    // One of each thing an export cannot have whole, and more conversations than it shows unfolded.
    const made = [];
    const lore_entries = [{ keys: ["tide"], content: "It comes in at four." }];
    for (const name of ["Wilhelmina", "Juno", "Ilse", "Alma", "Tom", "Mirela", "Vane", "Nemo"]) {
      made.push(await conversationWith(page, ["Who?", "Her."], { name, lore_entries }));
    }
    const [written, lost, gone, large, long, ...cut] = made;
    const many = [...cut.map(({ id }) => id), ...await conversations(page, 12)];
    const titles = ["The night of the storm", "A long evening by the harbour lamp 🌊⚓", "She waits for the tide to turn, and for the road"];
    await seed(page, async ({ data }, { ids, titles }) => {
      for (const [n, title] of titles.entries()) await data.conversations.update(ids[n], { title });
    }, { ids: many, titles });
    const portrait = await withPortrait(page, written.character_id);
    expect(portrait.avatar_url).toBeTruthy();
    const persona = await seed(page, ({ data }) => data.personas.create({ name: "Tom" } as never));
    const { avatar } = (await stored<{ avatar: { media: string } }>(page, `char/${written.character_id}`))!;
    await changeStore(page, (entries) => {
      entries.delete(`media/${avatar.media}`);
      for (const id of many) entries.delete(`f/${id}`);
      entries.set(`c/${lost.id}`, { ...entries.get(`c/${lost.id}`)!, value: { id: lost.id } });
      entries.set(`char/${gone.character_id}`, { ...entries.get(`char/${gone.character_id}`)!, value: { id: gone.character_id } });
      entries.set(`per/${persona.id}`, { ...entries.get(`per/${persona.id}`)!, value: { id: persona.id } });
      entries.set(`t/${written.id}`, { ...entry({ turn: null, last: null }), metadata: { run: "run_1" } });
    });

    await tooLarge(page, large.character_id);
    await tooMarked(page, long.id);

    await speaks(page, locale);
    await open(page, "/settings");
    await expect(button(page, "prepare", locale)).toBeVisible();
    await holds("the start");
    await hold(page, `c/${written.id}`);
    await button(page, "prepare", locale).click();
    await expect(section(page, locale).getByRole("progressbar")).toHaveAttribute("aria-valuetext", /\d+/);
    await holds("while it reads");
    await letGo(page);
    await expect(button(page, "download", locale)).toBeVisible();
    const shortfall = section(page, locale).locator("[data-shortfall]");
    for (const [key, count] of [
      ["tooLargeCharacters", 1], ["withTheirCharacter", 1], ["tooLargeConversations", 1], ["unreadConversations", 2], ["unreadCharacters", 1], ["unreadPersonas", 1], ["incompleteConversations", 15], ["unfinished", 1], ["unreadPictures", 1],
    ] as const) await expect.soft(shortfall.getByText(say(key, { count: String(count) }), { exact: true })).toBeVisible();
    await holds("its file ready", { folded: true });
    const more = shortfall.getByRole("button", { name: t("ui.folded.more", undefined, locale) });
    await more.click();
    await holds("every name shown");
    await press(page, "download", () => expect(section(page, locale).locator("svg.lucide-check")).toBeVisible({ timeout: 200 }), locale);
    await holds("its file downloaded");
    const box = page.getByRole("alertdialog");
    for (const [width, root] of [[390, ""], [320, ""], [320, "32px"]] as const) {
      await page.setViewportSize({ width, height: 800 });
      await page.evaluate(rootAt, root);
      for (const key of ["again", "drop"]) {
        await press(page, key, () => expect(box).toBeVisible({ timeout: 200 }), locale);
        await settled(page, true);
        const where = `the box of "${key}", at ${width}px ${root}`;
        // It opens on what it asks, however far down its buttons are, one of which has the focus.
        await expect(box.getByRole("heading"), where).toBeInViewport({ ratio: 1 });
        await expect(box.getByRole("heading")).toHaveText(say(`${key}Ask`, { count: 1 }));
        await expect(box.getByText(say("look", { count: 1 }), { exact: true }), where).toBeInViewport();
        await expect(box.getByRole("button").nth(-2), where).toBeFocused();
        expect.soft(await misfits(page, "[role=alertdialog]", { words: true, syllables: true }), where).toEqual([]);
        await page.keyboard.press("Escape");
        await expect(box).toHaveCount(0);
      }
    }
  });
}
