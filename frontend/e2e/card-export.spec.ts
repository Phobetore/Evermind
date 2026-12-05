import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { crc32, deflateSync } from "node:zlib";
import { API } from "../playwright.config";
import { badGateway, inLocale, makeCharacter, misfits, rootAt, stamp, t, withPortrait } from "./fixtures";

const EXPORT_FAILED = t("characters.form.exportError");

/** A card whose portrait the server will be made to refuse to hand back. */
async function cardWithPortrait(request: APIRequestContext) {
  const card = await makeCharacter(request);
  await withPortrait(request, card.id);
  return card;
}

const refusePortraits = (page: Page) => page.route("**/api/media/**", (route) => route.fulfill(badGateway));

/** Exporting is a click that starts a download. When the file cannot be made, the
 *  page has to say so: a click that does nothing, and says nothing, looks like a
 *  button that is broken. */
test("a card that cannot be exported says so, where the buttons are", async ({ page, request }) => {
  const card = await cardWithPortrait(request);
  await page.goto(`/#/characters/${card.id}/edit`);
  await refusePortraits(page);

  await page.getByRole("button", { name: "PNG" }).click();
  // An alert of its own beside the buttons: the line at the bottom of the form
  // is a screen below them on a phone, and nothing there would have scrolled
  // into view.
  const message = page.getByRole("alert").filter({ hasText: EXPORT_FAILED });
  await expect(message).toBeVisible();
  await expect(message).toBeInViewport();
  // What the server answered is said too, in words and not as a code alone.
  await expect(message).toContainText("HTTP 500");

  // The next try starts clean, and works once the server does.
  await page.unroute("**/api/media/**");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "PNG" }).click();
  expect((await download).suggestedFilename()).toBe("Vane.png");
  await expect(page.getByText(EXPORT_FAILED)).toBeHidden();
});

test("a failed export leaves a save error alone", async ({ page, request }) => {
  const card = await cardWithPortrait(request);
  await page.goto(`/#/characters/${card.id}/edit`);

  // The save fails for lack of a name, and says so at the bottom of the form.
  await page.getByLabel("Name", { exact: true }).fill("");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Name is required.")).toBeVisible();

  await refusePortraits(page);
  await page.getByRole("button", { name: "PNG" }).click();

  await expect(page.getByRole("alert").filter({ hasText: EXPORT_FAILED })).toBeVisible();
  // Two different problems, each in its own place.
  await expect(page.getByText("Name is required.")).toBeVisible();
});

/** The chunks of a PNG, each with its CRC checked. */
function chunksOf(png: Buffer) {
  const chunks: { type: string; data: Buffer }[] = [];
  for (let at = 8; at < png.length; at += png.readUInt32BE(at) + 12) {
    const length = png.readUInt32BE(at);
    const type = png.toString("latin1", at + 4, at + 8);
    expect(png.readUInt32BE(at + 8 + length), `the CRC of ${type}`).toBe(crc32(png.subarray(at + 4, at + 8 + length)));
    chunks.push({ type, data: png.subarray(at + 8, at + 8 + length) });
  }
  return chunks;
}

/** The card a tEXt chunk of this keyword holds, in base64. */
function cardIn(chunks: { type: string; data: Buffer }[], keyword: string) {
  const text = chunks.find((c) => c.type === "tEXt" && c.data.toString("latin1").startsWith(`${keyword}\0`));
  expect(text, `a ${keyword} chunk`).toBeTruthy();
  return JSON.parse(Buffer.from(text!.data.toString("latin1").slice(keyword.length + 1), "base64").toString("utf8"));
}

const NAME = "The Elmswood Vigil";
/** What a card that came in shows under its name: the import's report, which asks what the card is. A
 *  card that did not come in shows its error instead. */
const IMPORT_REPORT = t("cards.report.kindQuestion");

async function installed(request: APIRequestContext): Promise<{ id: string; avatar_url: string }[]> {
  const all = await (await request.get(`${API}/api/characters`)).json();
  return all.filter((c: { name: string }) => c.name === NAME);
}

/** A library card's portrait is a JPEG; a portrait that does not go leaves no card behind. */
test("a library card exported as a PNG keeps its portrait and its lorebook, and comes back with them", async ({ page, request }) => {
  for (const card of await installed(request)) await request.delete(`${API}/api/characters/${card.id}`);
  await page.goto("/#/");
  await page.getByTitle("Starter library").click();
  const library = page.getByRole("dialog");
  const row = library.locator(".rounded-xl", { has: page.getByRole("heading", { name: NAME }) });
  await page.route("**/api/library/*/avatar", (route) => route.fulfill(badGateway));
  await row.getByRole("button", { name: "Install" }).click();
  await expect(library.getByText("HTTP 500")).toBeVisible();
  expect(await installed(request)).toEqual([]);
  await page.unroute("**/api/library/*/avatar");
  await row.getByRole("button", { name: "Install" }).click();
  await expect(row.getByText("Installed")).toBeVisible();
  const [card] = await installed(request);

  await page.goto(`/#/characters/${card.id}/edit`);
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "PNG" }).click();
  const file = await (await download).path();
  const chunks = chunksOf(await readFile(file));
  const header = chunks[0].data;
  expect([header.readUInt32BE(0), header.readUInt32BE(4)], "not the portrait's size").toEqual([960, 615]);
  for (const [keyword, spec] of [["chara", "chara_card_v2"], ["ccv3", "chara_card_v3"]]) {
    const exported = cardIn(chunks, keyword);
    expect(exported.spec).toBe(spec);
    expect(exported.data.name).toBe(NAME);
    expect(exported.data.character_book.entries).toHaveLength(6);
  }

  await page.goto("/#/");
  await page.getByTitle(/^import a card/i).click();
  const importing = page.getByRole("dialog");
  const vigil = { name: "vigil.png", mimeType: "image/png", buffer: await readFile(file) };
  await page.route("**/api/characters/*/avatar", (route) => route.fulfill(badGateway));
  await importing.locator('input[type="file"]').setInputFiles(vigil);
  await expect(importing.locator("li", { hasText: "vigil.png" })).toContainText("HTTP 500");
  expect(await installed(request)).toHaveLength(1);
  await page.unroute("**/api/characters/*/avatar");
  await importing.locator('input[type="file"]').setInputFiles(vigil);
  await expect(importing.locator("li", { hasText: "vigil.png" }).filter({ hasText: IMPORT_REPORT })).toBeVisible();

  const copy = (await installed(request)).find((c) => c.id !== card.id)!;
  const read = await (await request.get(`${API}/api/characters/${copy.id}`)).json();
  expect(read).toMatchObject({ kind: "scenario", lore_entries: expect.arrayContaining([expect.objectContaining({ keys: ["rule", "rules", "three rules"] })]) });
  expect(read.lore_entries).toHaveLength(6);
  const portrait = await request.get(`${API}/${copy.avatar_url}`);
  expect(portrait.headers()["content-type"]).toBe("image/png");
  for (const made of await installed(request)) await request.delete(`${API}/api/characters/${made.id}`);
});

/** A chunk of this type, its length and CRC as a PNG has them. */
function chunk(type: string, body: Buffer) {
  const typed = Buffer.concat([Buffer.from(type, "latin1"), body]);
  const out = Buffer.alloc(typed.length + 8);
  out.writeUInt32BE(body.length, 0);
  typed.copy(out, 4);
  out.writeUInt32BE(crc32(typed), typed.length + 4);
  return out;
}

/** A grey PNG of this size, with these chunks before its image. */
function greyPng(width: number, height: number, ...extra: Buffer[]) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bits per sample; colour type 0, grey, and the rest 0
  // Each row: its filter byte, 0, then a sample per pixel.
  const rows = Buffer.alloc((width + 1) * height, 0x80);
  for (let y = 0; y < height; y++) rows[y * (width + 1)] = 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header), ...extra, chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** A portrait is not drawn again: wider than the 1536 the canvas would bring it down to, and with a
 *  chunk of another application, it comes back as it went in. */
test("a PNG card comes back with its own image bytes and every chunk it had", async ({ page, request }) => {
  const name = "The Wide Portrait";
  const card = { spec: "chara_card_v2", spec_version: "2.0", data: { name, description: "A long, thin picture." } };
  const own = chunk("evMd", Buffer.from("a chunk Evermind does not know", "latin1"));
  const text = chunk("tEXt", Buffer.from(`chara\0${Buffer.from(JSON.stringify(card)).toString("base64")}`, "latin1"));
  const png = greyPng(2000, 10, own, text);

  await page.goto("/#/");
  await page.getByTitle(/^import a card/i).click();
  const importing = page.getByRole("dialog");
  await importing.locator('input[type="file"]').setInputFiles({ name: "wide.png", mimeType: "image/png", buffer: png });
  await expect(importing.locator("li", { hasText: "wide.png" }).filter({ hasText: IMPORT_REPORT })).toBeVisible();
  const all: { id: string; name: string }[] = await (await request.get(`${API}/api/characters`)).json();
  const made = all.filter((c) => c.name === name);
  try {
    expect(made).toHaveLength(1);
    await page.goto(`/#/characters/${made[0].id}/edit`);
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "PNG" }).click();
    const chunks = chunksOf(await readFile(await (await download).path()));
    const header = chunks[0].data;
    expect([header.readUInt32BE(0), header.readUInt32BE(4)]).toEqual([2000, 10]);
    expect(chunks.find((c) => c.type === "evMd")?.data).toEqual(own.subarray(8, -4));
    expect(chunks.find((c) => c.type === "IDAT")?.data).toEqual(chunksOf(png).find((c) => c.type === "IDAT")!.data);
    expect(cardIn(chunks, "chara").data).toMatchObject(card.data);
    expect(cardIn(chunks, "ccv3").data).toMatchObject(card.data);
  } finally {
    for (const { id } of made) await request.delete(`${API}/api/characters/${id}`);
  }
});

/** A V3 card with something in every place the reader fills. */
function fullCard(name: string) {
  return {
    spec: "chara_card_v3",
    spec_version: "3.0",
    data: {
      name,
      nickname: "Mira",
      description: "A keeper of the light.",
      personality: "Patient.",
      scenario: "A rock at sea.",
      first_mes: "The lamp is lit.",
      alternate_greetings: ["The fog is in.", "A boat comes."],
      mes_example: "<START>\n{{user}}: Hello.\n{{char}}: Hm.",
      system_prompt: "Stay terse.",
      post_history_instructions: "Short answers.",
      creator_notes: "Written for the tests.",
      creator_notes_multilingual: { fr: "Écrite pour les tests." },
      tags: ["sea", "light"],
      creator: "Tests",
      character_version: "2",
      group_only_greetings: [],
      extensions: { depth_prompt: { prompt: "The lamp must not go out.", depth: 3, role: "user" } },
      character_book: {
        entries: [
          { keys: ["lamp"], content: "Whale oil.", enabled: true, insertion_order: 10, extensions: {} },
          {
            keys: ["fog"], content: "It rolls in at dusk.", enabled: true, insertion_order: 20, constant: true,
            extensions: { position: 4, depth: 2, role: "assistant" },
          },
        ],
      },
    },
  };
}

/** A character as the server holds it, less what makes it this one: its id, its dates, its pictures. */
function fieldsOf(character: Record<string, unknown>) {
  const own = ["id", "character_id", "created_at", "updated_at", "avatar_url", "avatar_thumb_url", "avatar_backdrop_url"];
  const without = (fields: Record<string, unknown>) => Object.fromEntries(Object.entries(fields).filter(([key]) => !own.includes(key)));
  return { ...without(character), lore_entries: (character.lore_entries as Record<string, unknown>[]).map(without) };
}

test("a card's page exports it as JSON and as PNG, and an imported card comes back from each, field by field", async ({ page, request }) => {
  const name = `Mira ${stamp()}`;
  const ids = async () => ((await (await request.get(`${API}/api/characters`)).json()) as { id: string; name: string }[])
    .filter((c) => c.name === name).map((c) => c.id);
  const importing = async (...files: { name: string; mimeType: string; buffer: Buffer }[]) => {
    await page.goto("/#/");
    await page.getByTitle(t("home.importTitle"), { exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.locator('input[type="file"]').setInputFiles(files);
    await expect(dialog.getByRole("group", { name })).toHaveCount(files.length);
  };
  try {
    await importing({ name: "mira.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(fullCard(name))) });
    const [first] = await ids();

    await page.goto(`/#/characters/${first}`);
    const open = page.getByRole("button", { name: t("characters.detail.export"), exact: true });
    await expect(open).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByRole("button", { name: "JSON", exact: true })).toBeHidden();
    await open.click();
    await expect(open).toHaveAttribute("aria-expanded", "true");
    const files = [];
    for (const format of ["JSON", "PNG"]) {
      const download = page.waitForEvent("download");
      await page.getByRole("button", { name: format, exact: true }).click();
      const file = await download;
      expect(file.suggestedFilename()).toBe(`${name}.${format.toLowerCase()}`);
      files.push({
        name: file.suggestedFilename(), mimeType: format === "PNG" ? "image/png" : "application/json",
        buffer: await readFile(await file.path()),
      });
    }

    // Neither file is the one imported: each goes in without a question.
    await importing(...files);
    const all = await ids();
    expect(all).toHaveLength(3);
    const read = async (id: string) => fieldsOf(await (await request.get(`${API}/api/characters/${id}`)).json());
    const original = await read(first);
    expect(original).toMatchObject({ nickname: "Mira", character_note_role: "user", creator_notes_multilingual: { fr: "Écrite pour les tests." } });
    for (const id of all.filter((id) => id !== first)) expect(await read(id)).toEqual(original);
  } finally {
    for (const id of await ids()) await request.delete(`${API}/api/characters/${id}`);
  }
});

test("a card that cannot be exported from its page says so, under its buttons", async ({ page, request }) => {
  const card = await cardWithPortrait(request);
  try {
    await page.goto(`/#/characters/${card.id}`);
    await refusePortraits(page);
    await page.getByRole("button", { name: t("characters.detail.export"), exact: true }).click();
    await page.getByRole("button", { name: "PNG", exact: true }).click();
    const message = page.getByRole("alert").filter({ hasText: EXPORT_FAILED });
    await expect(message).toBeVisible();
    await expect(message).toBeInViewport();
    await expect(message).toContainText("HTTP 500");
  } finally {
    await request.delete(`${API}/api/characters/${card.id}`);
  }
});

test("a card's page says what an export leaves out, under its buttons, until an export that leaves nothing out", async ({ page, request }) => {
  const name = `Assets ${stamp()}`;
  // A V3 card that points to an image in a chunk of its PNG, and the PNG that carries both.
  const card = {
    spec: "chara_card_v3", spec_version: "3.0",
    data: { name, description: "A keeper.", assets: [{ type: "icon", uri: "__asset:0", name: "main", ext: "png" }] },
  };
  const text = (keyword: string, value: string) => chunk("tEXt", Buffer.from(`${keyword}\0${Buffer.from(value).toString("base64")}`, "latin1"));
  const png = greyPng(10, 10, text("ccv3", JSON.stringify(card)), text("chara-ext-asset_:0", "an image"));
  await page.goto("/#/");
  await page.getByTitle(t("home.importTitle"), { exact: true }).click();
  const importing = page.getByRole("dialog");
  await importing.locator('input[type="file"]').setInputFiles({ name: "assets.png", mimeType: "image/png", buffer: png });
  await expect(importing.getByRole("group", { name })).toBeVisible();
  const made = ((await (await request.get(`${API}/api/characters`)).json()) as { id: string; name: string }[])
    .filter((c) => c.name === name);
  try {
    expect(made).toHaveLength(1);
    await page.goto(`/#/characters/${made[0].id}`);
    await page.getByRole("button", { name: t("characters.detail.export"), exact: true }).click();
    const warning = page.getByRole("status").filter({ hasText: t("cards.exportWarning.assetsLeft") });

    // The JSON cannot hold the image: said under the buttons once the file is written.
    const json = page.waitForEvent("download");
    await page.getByRole("button", { name: "JSON", exact: true }).click();
    await json;
    await expect(warning).toBeVisible();
    const below = (await page.getByRole("button", { name: "PNG", exact: true }).boundingBox())!;
    expect((await warning.boundingBox())!.y).toBeGreaterThanOrEqual(below.y + below.height);

    // The PNG carries the image's chunk along: nothing left out, nothing said.
    const portrait = page.waitForEvent("download");
    await page.getByRole("button", { name: "PNG", exact: true }).click();
    const written = chunksOf(await readFile(await (await portrait).path()));
    expect(written.some((c) => c.type === "tEXt" && c.data.toString("latin1").startsWith("chara-ext-asset_:0\0"))).toBe(true);
    // The buttons come back with what the export said, in the same drawing.
    await expect(page.getByRole("button", { name: "PNG", exact: true })).toBeEnabled();
    await expect(warning).toHaveCount(0);
  } finally {
    for (const { id } of made) await request.delete(`${API}/api/characters/${id}`);
  }
});

for (const locale of ["en", "fr", "de", "es"]) {
  test(`a card's buttons and its export fit a phone, and a small one with very large text, in ${locale}`, async ({ page, request }) => {
    // Openings beside its greeting, so that the page holds their arrows too: a page that slides is
    // found whatever part of it is looked at.
    const card = await makeCharacter(request, { name: "Vane", alternate_greetings: ["The lamp was still warm.", "Rain ran down the glass."] });
    try {
      await inLocale(page, locale);
      const row = "main div:has(> button[aria-expanded])";
      for (const [size, root] of [[{ width: 390, height: 844 }, 16], [{ width: 320, height: 640 }, 32]] as const) {
        if (root !== 16) await page.addInitScript(rootAt, `${root}px`);
        await page.setViewportSize(size);
        // From another page: going to the same address again only moves within it, and runs no script.
        await page.goto("about:blank");
        await page.goto(`/#/characters/${card.id}`);
        expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe(`${root}px`);
        await page.getByRole("button", { name: t("characters.detail.export", undefined, locale), exact: true }).click();
        await expect(page.getByRole("button", { name: "PNG", exact: true })).toBeVisible();
        await expect(page.getByRole("button", { name: t("characters.detail.nextGreeting", undefined, locale) })).toBeVisible();
        expect(await misfits(page, "main"), `${size.width}px`).toEqual([]);
        // Its words wrapping, each button keeps its icon whole beside them.
        const icons = await page.locator(row).locator("svg").evaluateAll((all) => all.map((icon) => icon.getBoundingClientRect()));
        expect(icons.length).toBeGreaterThanOrEqual(6);
        for (const icon of icons) expect(icon.width, `an icon squeezed at ${size.width}px`).toBeGreaterThanOrEqual(icon.height - 0.5);
      }
    } finally {
      await request.delete(`${API}/api/characters/${card.id}`);
    }
  });
}
