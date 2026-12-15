import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { crc32, deflateRawSync, constants } from "node:zlib";
import { API } from "../playwright.config";
import { badGateway, cardPortrait, inLocale, makeCharacter, misfits, PNG, rootAt, stamp, t } from "./fixtures";

test("Import explains itself before asking for a file", async ({ page, request }) => {
  await makeCharacter(request);
  await page.goto("/");
  await page.waitForLoadState("networkidle");

  let pickerOpened = false;
  page.on("filechooser", () => { pickerOpened = true; });

  // By title: the label is hidden on a phone, where only the icon is left.
  await page.getByTitle(/^import a card/i).click();

  const dialog = page.locator('[role="dialog"]');
  await expect(dialog).toBeVisible();
  expect(pickerOpened, "the file picker opened instead of the window").toBe(false);
  await expect(dialog).toContainText(/png/i);
  await expect(dialog).toContainText(/lorebook/i);
  await expect(dialog.getByRole("button", { name: /drop a card/i })).toBeVisible();
});

/** A zlib stream of `megabytes` of zeros, made without ever holding them: one megabyte deflated
 *  and flushed so that it stands alone, repeated, then the end and the checksum of that many zeros. */
function zerosDeflated(megabytes: number) {
  const block = deflateRawSync(Buffer.alloc(1 << 20), { finishFlush: constants.Z_FULL_FLUSH });
  const adler = Buffer.alloc(4);
  // Of zeros alone, the first sum stays 1 and the second counts them.
  adler.writeUInt32BE((((megabytes * 2 ** 20) % 65521) * 65536 + 1) >>> 0);
  return Buffer.concat([Buffer.from([0x78, 0x9c]), ...Array(megabytes).fill(block), deflateRawSync(Buffer.alloc(0)), adler]);
}

/** The PNG with a zTXt chunk under this keyword, before its end. */
function withZtxt(keyword: string, compressed: Buffer) {
  const typed = Buffer.concat([Buffer.from(`zTXt${keyword}\0\0`, "latin1"), compressed]);
  const chunk = Buffer.alloc(typed.length + 8);
  chunk.writeUInt32BE(typed.length - 4, 0);
  typed.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(typed), typed.length + 4);
  return Buffer.concat([PNG.subarray(0, -12), chunk, PNG.subarray(-12)]);
}

test("a PNG whose card inflates without end is refused, and the page still answers", async ({ page, request }) => {
  await makeCharacter(request);
  const bomb = withZtxt("chara", zerosDeflated(3 * 1024));
  expect(bomb.length).toBeLessThan(15 * 1024 * 1024);
  // Time alone does not hold the bound: Chromium inflates 3 GB given at once in about two seconds.
  // What the page hands the inflater is counted instead, behind the real stream.
  await page.addInitScript(() => {
    const Inflate = globalThis.DecompressionStream;
    const counted = window as unknown as { inflaterGiven: number };
    counted.inflaterGiven = 0;
    globalThis.DecompressionStream = class {
      readonly readable: ReadableStream<Uint8Array>;
      readonly writable: WritableStream<BufferSource>;
      constructor(format: CompressionFormat) {
        const inflate = new Inflate(format);
        const writer = inflate.writable.getWriter();
        this.readable = inflate.readable;
        this.writable = new WritableStream<BufferSource>({
          write(piece) {
            counted.inflaterGiven += piece.byteLength;
            return writer.write(piece);
          },
          close: () => writer.close(),
          abort: (reason) => writer.abort(reason),
        });
      }
    } as typeof DecompressionStream;
  });

  await page.goto("/");
  await page.waitForLoadState("networkidle");
  await page.getByTitle(/^import a card/i).click();
  const dialog = page.getByRole("dialog");
  const input = dialog.locator('input[type="file"]');

  const started = Date.now();
  await input.setInputFiles({ name: "bomb.png", mimeType: "image/png", buffer: bomb });
  await expect(dialog.locator("li", { hasText: "bomb.png" }))
    .toContainText(t("errors.cardTooLarge"), { timeout: 5_000 });
  expect(Date.now() - started, "the chunk was inflated far past the bound").toBeLessThan(5_000);
  const given = await page.evaluate(() => (window as unknown as { inflaterGiven: number }).inflaterGiven);
  expect(given, "the doubling of DecompressionStream saw nothing, so the count below proves nothing").toBeGreaterThan(0);
  expect(given, "the page handed the inflater the whole body, not a slice at a time").toBeLessThan(bomb.length / 10);

  const card = JSON.stringify({ spec: "chara_card_v2", spec_version: "2.0", data: { name: "After the bomb" } });
  await input.setInputFiles({ name: "after.json", mimeType: "application/json", buffer: Buffer.from(card) });
  await expect(dialog.locator("li", { hasText: "after.json" }).filter({ hasText: t("cards.report.kindQuestion") })).toBeVisible();

  const listed: { id: string; name: string }[] = await (await request.get(`${API}/api/characters`)).json();
  for (const made of listed.filter((c) => c.name === "After the bomb")) {
    await request.delete(`${API}/api/characters/${made.id}`);
  }
});

/** A V2 card written by hand: three entries, one always on, and data of another application. */
function harborCard(name: string) {
  const entry = (keys: string[], content: string, constant = false) => ({
    keys, content, enabled: true, insertion_order: 0, constant, extensions: {},
  });
  return Buffer.from(JSON.stringify({
    spec: "chara_card_v2",
    spec_version: "2.0",
    data: {
      name,
      description: "A lighthouse keeper.",
      creator_notes: "A quiet harbor at the end of the world. Visitors are rare.",
      extensions: { zz_other_tool: { mood: "calm" } },
      character_book: {
        entries: [
          entry(["lamp"], "The lamp is never lit.", true),
          entry(["boat"], "One boat, no oars."),
          entry(["bell"], "The bell rings alone."),
        ],
      },
    },
  }));
}

type Listed = { id: string; name: string; kind: string; tagline: string };

async function listed(request: import("@playwright/test").APIRequestContext): Promise<Listed[]> {
  return (await request.get(`${API}/api/characters`)).json();
}

/** The cards that were not there before: the one this test imported, whatever an earlier run left
 *  behind under the same name. */
async function madeSince(request: import("@playwright/test").APIRequestContext, before: Set<string>) {
  return (await listed(request)).filter((c) => !before.has(c.id));
}

test("an imported card says what was used and what was only kept", async ({ page, request }) => {
  const before = new Set((await listed(request)).map((c) => c.id));
  try {
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await page.getByTitle(/^import a card/i).click();
    const dialog = page.getByRole("dialog");
    await dialog.locator('input[type="file"]').setInputFiles({
      name: "harbor.json", mimeType: "application/json", buffer: harborCard("Harbor report"),
    });

    const row = dialog.locator("li", { hasText: "harbor.json" });
    await expect(row).toContainText("3 entries");
    await expect(row).toContainText("always on");
    // What is only kept is folded away until asked for.
    await expect(row.getByText("zz_other_tool")).toBeHidden();
    await row.getByText(t("cards.report.kept")).click();
    await expect(row.getByText("zz_other_tool")).toBeVisible();
  } finally {
    // Removed even when the test fails, so that a retry starts from the same data.
    for (const made of await madeSince(request, before)) await request.delete(`${API}/api/characters/${made.id}`);
  }
});

test("the kind and the tagline asked after an import are saved, and only when asked", async ({ page, request }) => {
  const name = "Harbor questions";
  const tagline = "A quiet harbor at the end of the world.";
  const before = new Set((await listed(request)).map((c) => c.id));
  try {
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await page.getByTitle(/^import a card/i).click();
    const dialog = page.getByRole("dialog");
    await dialog.locator('input[type="file"]').setInputFiles({
      name: "harbor.json", mimeType: "application/json", buffer: harborCard(name),
    });
    const row = dialog.locator("li", { hasText: "harbor.json" });
    await expect(row).toContainText("3 entries");

    // By the card this import made, not by its name, which a failed earlier run may have left too.
    const made = await madeSince(request, before);
    expect(made.map((c) => c.name)).toEqual([name]);
    const stored = async () => (await listed(request)).find((c) => c.id === made[0].id)!;
    // The tagline is offered, not written: nothing was clicked.
    await expect(row.getByRole("textbox")).toHaveValue(tagline);
    expect((await stored()).tagline).toBe("");
    expect((await stored()).kind).toBe("character");

    // The report's buttons are told apart from another file's by the card's name.
    await expect(dialog.getByRole("group", { name })).toBeVisible();
    // A save that fails is said aloud, not only shown.
    await page.route(`**/api/characters/${made[0].id}`, (route) =>
      route.request().method() === "PUT" ? route.abort("connectionfailed") : route.continue(), { times: 1 });
    await row.getByRole("button", { name: "Save" }).click();
    await expect(row.getByRole("alert")).toBeVisible();

    await row.getByRole("button", { name: "Scenario" }).click();
    await row.getByRole("button", { name: "Save" }).click();
    await expect(row.getByText("Saved")).toBeVisible();
    const saved = await stored();
    expect(saved.kind).toBe("scenario");
    expect(saved.tagline).toBe(tagline);

    // The list behind the window follows the save, without a reload.
    await dialog.getByRole("button", { name: "Close" }).click();
    await page.getByRole("button", { name: /^Scenarios/ }).click();
    const card = page.locator(`a[href$="/characters/${made[0].id}"]`);
    await expect(card).toBeVisible();
    // Read as text: the card hides its tagline on a phone.
    await expect(card).toContainText(tagline);
  } finally {
    // Removed even when the test fails, so that a retry starts from the same data.
    for (const made of await madeSince(request, before)) await request.delete(`${API}/api/characters/${made.id}`);
  }
});

// Over a slow road the server may make the character and its answer never come back.
test("an import whose answer is lost finds what it made rather than make it twice", async ({ page, request }) => {
  const name = "Lost answer";
  const before = new Set((await listed(request)).map((c) => c.id));
  try {
    let lost = false;
    await page.route("**/api/characters", async (route) => {
      if (lost || route.request().method() !== "POST") return route.continue();
      lost = true;
      await route.fetch();
      await route.abort("connectionfailed");
    });
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await page.getByTitle(/^import a card/i).click();
    const dialog = page.getByRole("dialog");
    await dialog.locator('input[type="file"]').setInputFiles({
      name: "lost.png", mimeType: "image/png",
      buffer: cardPortrait({ spec: "chara_card_v2", spec_version: "2.0", data: { name, description: "Gone and back." } }),
    });
    await expect(dialog.getByRole("group", { name })).toBeVisible();
    expect(lost).toBe(true);
    const made = await madeSince(request, before);
    expect(made.map((c) => c.name)).toEqual([name]);
    // Its portrait went too, the upload sent once the character was found.
    expect(((await (await request.get(`${API}/api/characters/${made[0].id}`)).json()) as { avatar_url: string | null }).avatar_url)
      .toBeTruthy();
  } finally {
    for (const made of await madeSince(request, before)) await request.delete(`${API}/api/characters/${made.id}`);
  }
});

// The whole list carries every long field of every card: the import needs only ids and names.
test("the import dialog and the lost-answer search ask only for the light list", async ({ page, request }) => {
  const before = new Set((await listed(request)).map((c) => c.id));
  const whole: string[] = [];
  page.on("request", (r) => {
    const url = new URL(r.url());
    if (r.method() === "GET" && url.pathname.endsWith("/api/characters") && url.searchParams.get("fields") !== "card") {
      whole.push(r.url());
    }
  });
  const portrait = (name: string) => ({
    name: `${name}.png`, mimeType: "image/png",
    buffer: cardPortrait({ spec: "chara_card_v2", spec_version: "2.0", data: { name, description: "Light." } }),
  });
  try {
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await page.getByTitle(/^import a card/i).click();
    const dialog = page.getByRole("dialog");
    await dialog.locator('input[type="file"]').setInputFiles(portrait("Light first"));
    await expect(dialog.getByRole("group", { name: "Light first" })).toBeVisible();

    let lost = false;
    await page.route((url) => url.pathname.endsWith("/api/characters"), async (route) => {
      if (lost || route.request().method() !== "POST") return route.continue();
      lost = true;
      await route.fetch();
      await route.abort("connectionfailed");
    });
    await dialog.locator('input[type="file"]').setInputFiles(portrait("Light lost"));
    await expect(dialog.getByRole("group", { name: "Light lost" })).toBeVisible();
    expect(lost).toBe(true);
    expect((await madeSince(request, before)).map((c) => c.name).sort()).toEqual(["Light first", "Light lost"]);
    expect(whole, "the whole list was asked for").toEqual([]);
  } finally {
    for (const made of await madeSince(request, before)) await request.delete(`${API}/api/characters/${made.id}`);
  }
});

/** The import window, opened from the home page in the language the page is in. */
async function importWindow(page: import("@playwright/test").Page, locale = "en") {
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  await page.getByTitle(t("home.importTitle", undefined, locale), { exact: true }).click();
  const dialog = page.getByRole("dialog");
  return { dialog, input: dialog.locator('input[type="file"]') };
}

/** The tiny PNG with a tEXt chunk of this keyword and text, before its end. */
function withText(keyword: string, text: string) {
  const typed = Buffer.from(`tEXt${keyword}\0${text}`, "latin1");
  const chunk = Buffer.alloc(typed.length + 8);
  chunk.writeUInt32BE(typed.length - 4, 0);
  typed.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(typed), typed.length + 4);
  return Buffer.concat([PNG.subarray(0, -12), chunk, PNG.subarray(-12)]);
}

test("a JSON cut short, a PNG whose card is spoiled and a file that is no card each say what they are", async ({ page }) => {
  const json = harborCard("Cut short").toString("utf8");
  const chunk = Buffer.from(harborCard("Spoiled").toString("utf8")).toString("base64");
  const whole = withText("chara", Buffer.from(harborCard("Stopped").toString("utf8")).toString("base64"));
  const files = [
    { name: "cut.json", mimeType: "application/json", buffer: Buffer.from(json.slice(0, json.length / 2)) },
    // Its base64 cut on a group of four, as a site that trims a file leaves it: half a card.
    { name: "spoiled.png", mimeType: "image/png", buffer: withText("chara", chunk.slice(0, 4 * Math.floor(chunk.length / 8))) },
    // A download stopped part way: the file ends 200 bytes into its card chunk, which comes last.
    { name: "stopped.png", mimeType: "image/png", buffer: whole.subarray(0, PNG.length - 12 + 200) },
    { name: "notes.json", mimeType: "application/json", buffer: Buffer.from("Name: Vane\nA ferryman.") },
  ];
  const { dialog, input } = await importWindow(page);
  await input.setInputFiles(files);

  const said = [t("errors.cardFileDamaged"), t("errors.pngCardDamaged"), t("errors.pngCardDamaged"), t("errors.unrecognizedCardFile")];
  expect(new Set(said).size).toBe(3);
  for (const [i, file] of files.entries()) {
    // Said aloud as it appears, not only shown.
    await expect(dialog.locator("li", { hasText: file.name }).getByRole("alert")).toHaveText(said[i]);
  }
});

/** A name as a sentence of the page holds it: between the marks that keep its direction its own. */
const isolated = (name: string) => String.fromCodePoint(0x2068) + name + String.fromCodePoint(0x2069);

/** A card's tile on the home page, behind the import window. */
const tileOf = (page: import("@playwright/test").Page, id: string) => page.locator(`main a.card-tile[href$="/characters/${id}"]`);

test("a file imported again asks first, and each answer does what it says", async ({ page, request }) => {
  const name = `Twice ${stamp()}`;
  const twice = { name: "twice.json", mimeType: "application/json", buffer: harborCard(name) };
  const other = { name: "other.json", mimeType: "application/json", buffer: harborCard(`${name}, other`) };
  const before = new Set((await listed(request)).map((c) => c.id));
  const named = async () => (await madeSince(request, before)).filter((c) => c.name === name);
  try {
    const { dialog, input } = await importWindow(page);
    // A card not here yet goes in at once, as ever.
    await input.setInputFiles(twice);
    await expect(dialog.getByRole("group", { name })).toBeVisible();
    const [first] = await named();
    const made: { created_at: string } = await (await request.get(`${API}/api/characters/${first.id}`)).json();

    // The same file again, with another: the other goes in without a question, this one waits.
    await input.setInputFiles([twice, other]);
    await expect(dialog.getByRole("group", { name: `${name}, other` })).toBeVisible();
    const row = dialog.locator("li", { hasText: "twice.json" });
    const date = new Intl.DateTimeFormat("en", { day: "numeric", month: "long" }).format(new Date(made.created_at));
    await expect(row.getByRole("status")).toHaveText(t("home.importModal.already", { name: isolated(name), date }));
    expect(await named(), "the same file made a second card without a word").toHaveLength(1);

    // Imported as a copy: a second card, and its report.
    await row.getByRole("button", { name: t("home.importModal.copyAnyway") }).click();
    await expect(row.getByRole("group", { name })).toBeVisible();
    expect(await named()).toHaveLength(2);
    // The home page behind the window has it too: closing the window loads nothing again.
    await dialog.getByRole("button", { name: t("common.close") }).click();
    await expect(dialog).toHaveCount(0);
    for (const { id } of await named()) await expect(tileOf(page, id)).toHaveCount(1);

    // Once more, and the one there is opens: the first, on its page.
    await page.getByTitle(t("home.importTitle"), { exact: true }).click();
    await input.setInputFiles(twice);
    await dialog.locator("li", { hasText: "twice.json" }).getByRole("link", { name: t("home.importModal.openMine") }).click();
    await expect(page).toHaveURL(new RegExp(`/characters/${first.id}$`));
    await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
    expect(await named()).toHaveLength(2);
  } finally {
    for (const made of await madeSince(request, before)) await request.delete(`${API}/api/characters/${made.id}`);
  }
});

test("a file whose twin cannot be asked about now is imported as any other, with no question and no error", async ({ page, request }) => {
  const name = `Unasked ${stamp()}`;
  const text = harborCard(name).toString("utf8");
  const kept = await makeCharacter(request, { name, card: { text, format: "json", read: { name } } });
  const before = new Set((await listed(request)).map((c) => c.id));
  try {
    let asked = 0;
    await page.route("**/api/characters/same-card", (route) => {
      asked++;
      return route.fulfill(badGateway);
    });
    const { dialog, input } = await importWindow(page);
    await input.setInputFiles([
      { name: "kept.json", mimeType: "application/json", buffer: Buffer.from(text) },
      { name: "new.json", mimeType: "application/json", buffer: harborCard(`${name}, new`) },
    ]);
    await expect(dialog.getByRole("group", { name: `${name}, new` })).toBeVisible();
    await expect(dialog.locator("li", { hasText: "kept.json" }).getByRole("group", { name })).toBeVisible();
    expect(asked, "the source was never asked, so this proves nothing").toBe(2);
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await expect(dialog.getByRole("link", { name: t("home.importModal.openMine") })).toHaveCount(0);
    expect((await madeSince(request, before)).map((c) => c.name).sort()).toEqual([name, `${name}, new`]);
  } finally {
    for (const made of await madeSince(request, before)) await request.delete(`${API}/api/characters/${made.id}`);
    await request.delete(`${API}/api/characters/${kept.id}`);
  }
});

test("a copy whose answer comes after a new drop lands on its own row, never on a row of the new drop", async ({ page, request }) => {
  const name = `Late ${stamp()}`;
  const before = new Set((await listed(request)).map((c) => c.id));
  const named = async () => (await madeSince(request, before)).filter((c) => c.name === name);
  try {
    const { dialog, input } = await importWindow(page);
    const late = { name: "late.json", mimeType: "application/json", buffer: harborCard(name) };
    await input.setInputFiles(late);
    await expect(dialog.getByRole("group", { name })).toBeVisible();
    const [first] = await named();
    await input.setInputFiles(late);
    const row = dialog.locator("li", { hasText: "late.json" });
    await expect(row.getByRole("link", { name: t("home.importModal.openMine") })).toBeVisible();

    // The copy's creation waits, here, until a new drop is in.
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let caught = false;
    await page.route("**/api/characters", async (route) => {
      if (caught || route.request().method() !== "POST") return route.continue();
      caught = true;
      await held;
      await route.continue();
    });
    await row.getByRole("button", { name: t("home.importModal.copyAnyway") }).click();
    await expect.poll(() => caught).toBe(true);
    // A file of the same name, holding another card.
    const other = `${name}, other`;
    await input.setInputFiles({ ...late, buffer: harborCard(other) });
    await expect(row.getByRole("group", { name: other, exact: true })).toBeVisible();

    release();
    await expect.poll(async () => (await named()).length).toBe(2);
    // Once the home page behind shows the copy, its answer has been dealt with.
    const copy = (await named()).find((c) => c.id !== first.id)!;
    await expect(tileOf(page, copy.id)).toHaveCount(1);
    await expect(row.getByRole("group", { name: other, exact: true })).toBeVisible();
    await expect(dialog.getByRole("group", { name, exact: true })).toHaveCount(0);
  } finally {
    for (const made of await madeSince(request, before)) await request.delete(`${API}/api/characters/${made.id}`);
  }
});

/** A V2 card whose character's note is placed under this role. */
function notedCard(name: string, role: string) {
  return Buffer.from(JSON.stringify({
    spec: "chara_card_v2",
    spec_version: "2.0",
    data: { name, description: "A ferryman.", extensions: { depth_prompt: { prompt: "Keep the fare.", depth: 2, role } } },
  }));
}

/** A V2 card whose lorebook entries are placed at a depth, one under each of these roles, by
 *  SillyTavern's numbers for them. */
function deepCard(name: string, roles: number[]) {
  const entries = roles.map((role, i) => ({
    keys: [`key${i}`], content: `Entry ${i}.`, enabled: true, insertion_order: 0, extensions: { position: 4, depth: 2, role },
  }));
  return Buffer.from(JSON.stringify({
    spec: "chara_card_v2", spec_version: "2.0", data: { name, description: "A ferryman.", character_book: { entries } },
  }));
}

test("the report says a note is slipped in as an author's note, and names a role only when Evermind does not follow it", async ({ page, request }) => {
  const before = new Set((await listed(request)).map((c) => c.id));
  try {
    const { dialog, input } = await importWindow(page);
    await input.setInputFiles([
      { name: "system.json", mimeType: "application/json", buffer: notedCard("Noted system", "system") },
      { name: "user.json", mimeType: "application/json", buffer: notedCard("Noted user", "user") },
      // System, person and character: the two Evermind does not follow, each named.
      { name: "deep.json", mimeType: "application/json", buffer: deepCard("Deep roles", [0, 1, 2]) },
    ]);
    const note = t("cards.report.characterNote", { count: "2" });
    const line = (file: string, said = note) => dialog.locator("li", { hasText: file }).locator("li", { hasText: said });
    await expect(line("system.json")).toHaveText(note);
    // The roles in a player's words, not in the app's: "Person" would read as nobody in French.
    await expect(line("user.json")).toHaveText(`${note} ${t("cards.report.roleKept", { role: t("cards.report.role.user") })}`);
    const deep = t("cards.report.depthEntries", { count: "3" });
    const both = t("cards.report.rolesKept", { first: t("cards.report.role.user"), second: t("cards.report.role.assistant") });
    await expect(line("deep.json", deep)).toHaveText(`${deep} ${both}`);
  } finally {
    for (const made of await madeSince(request, before)) await request.delete(`${API}/api/characters/${made.id}`);
  }
});

test("a card's notes in the interface's language are said to be used, and shown first on its page", async ({ page, request }) => {
  const name = `Ilse ${stamp()}`;
  const card = {
    spec: "chara_card_v3",
    spec_version: "3.0",
    data: {
      name, description: "A keeper.", creator_notes: "The keeper of the north light.",
      creator_notes_multilingual: { fr: "La gardienne de la lumière du nord." },
    },
  };
  const before = new Set((await listed(request)).map((c) => c.id));
  try {
    await inLocale(page, "fr");
    const { dialog, input } = await importWindow(page, "fr");
    await input.setInputFiles({ name: "ilse.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(card)) });
    const row = dialog.locator("li", { hasText: "ilse.json" });
    const notes = t("cards.report.multilingualNotes", { names: "fr" }, "fr");
    // Under what is used, not under what is only kept: the page shows them.
    const used = row.locator("div", { has: page.getByText(t("cards.report.used", undefined, "fr"), { exact: true }) }).last();
    await expect(used).toContainText(notes);
    await expect(row.getByText(notes)).toHaveCount(1);

    const [made] = await madeSince(request, before);
    await page.goto(`/#/characters/${made.id}`);
    const region = page.getByRole("region", { name: t("characters.detail.fromTheAuthor", undefined, "fr") });
    await expect(region.locator(".card-presentation")).toContainText("La gardienne de la lumière du nord.");
    const select = page.getByLabel(t("characters.detail.notesLanguage", undefined, "fr"));
    await expect(select.locator("option:checked")).toHaveText("français");
    await select.selectOption({ label: t("characters.detail.notesMain", undefined, "fr") });
    await expect(region.locator(".card-presentation")).toContainText("The keeper of the north light.");
  } finally {
    for (const made of await madeSince(request, before)) await request.delete(`${API}/api/characters/${made.id}`);
  }
});

for (const locale of ["en", "fr", "de", "es"]) {
  test(`the question of a card imported again fits a phone, and a small one with very large text, in ${locale}`, async ({ page, request }) => {
    const text = JSON.stringify({ spec: "chara_card_v2", spec_version: "2.0", data: { name: `Again ${stamp()}`, description: "D." } });
    // Made with the same file kept beside it, as an import keeps it.
    const kept = await makeCharacter(request, { name: "Kept already", card: { text, format: "json", read: { name: "Kept already" } } });
    try {
      await inLocale(page, locale);
      for (const [size, root] of [[{ width: 390, height: 844 }, 16], [{ width: 320, height: 640 }, 32]] as const) {
        if (root !== 16) await page.addInitScript(rootAt, `${root}px`);
        await page.setViewportSize(size);
        const { dialog, input } = await importWindow(page, locale);
        await input.setInputFiles({ name: "again.json", mimeType: "application/json", buffer: Buffer.from(text) });
        await expect(dialog.getByRole("link", { name: t("home.importModal.openMine", undefined, locale) })).toBeVisible();
        expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe(`${root}px`);
        expect(await misfits(page, "dialog"), `${size.width}px`).toEqual([]);
      }
      expect((await listed(request)).filter((c) => c.name.startsWith("Again ")), "a card was made").toEqual([]);
    } finally {
      await request.delete(`${API}/api/characters/${kept.id}`);
    }
  });
}

/** A card of another platform, its report as long as one gets: what that one lacks is added to it. */
function longReport(name: string) {
  const file = new URL("../src/lib/cards/fixtures/chub-v2.json", import.meta.url);
  const card = JSON.parse(readFileSync(file, "utf8")) as { data: Record<string, unknown> & { character_book: { entries: object[] } } };
  Object.assign(card.data, {
    name, system_prompt: "Stay in the harbor.", nickname: "Oye",
    group_only_greetings: ["All of you, papers."], assets: [{ type: "icon", uri: "ccdefault:", name: "main", ext: "png" }],
    creator_notes_multilingual: { fr: "Le port." },
  });
  card.data.character_book.entries.push({ keys: [], content: "The sea is always loud.", constant: true, enabled: true });
  return Buffer.from(JSON.stringify({ ...card, spec: "chara_card_v3", spec_version: "3.9" }));
}

for (const locale of ["en", "fr", "de", "es"]) {
  test(`the report of an import, all of it opened, is read whole on a phone, and on a small one with very large text, in ${locale}`, async ({ page, request }) => {
    const before = new Set((await listed(request)).map((c) => c.id));
    const say = (key: string) => t(key, undefined, locale);
    try {
      await inLocale(page, locale);
      for (const [size, root] of [[{ width: 390, height: 844 }, 16], [{ width: 320, height: 640 }, 32]] as const) {
        if (root !== 16) await page.addInitScript(rootAt, `${root}px`);
        await page.setViewportSize(size);
        const { dialog, input } = await importWindow(page, locale);
        const name = `Long ${stamp()}`;
        await input.setInputFiles({ name: "long.json", mimeType: "application/json", buffer: longReport(name) });
        const report = dialog.getByRole("group", { name });
        await report.getByText(say("cards.report.kept"), { exact: true }).click();
        for (const line of ["cards.report.systemPrompt", "cards.report.postHistory", "cards.report.newer"]) {
          await expect(report.getByText(say(line), { exact: true })).toBeVisible();
        }
        expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe(`${root}px`);
        // The window scrolls: what is under its edge is reached, what is past its side is not. And a
        // word of a sentence may be cut at the end of its line.
        const past = (await misfits(page, "dialog", { words: true }))
          .filter((line) => !/are hidden by their box$|broken in the middle/.test(line));
        expect.soft(past, `${size.width}px`).toEqual([]);
      }
    } finally {
      for (const made of await madeSince(request, before)) await request.delete(`${API}/api/characters/${made.id}`);
    }
  });
}
