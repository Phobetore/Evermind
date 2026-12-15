import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { open, picture, seed } from "./fixtures";

/** A card leaves as a file and comes back from one, with nothing of it lost on the way. */

/** The card a PNG carries in its tEXt chunk of this keyword. */
function cardIn(png: Buffer, keyword: string) {
  for (let at = 8; at < png.length; at += png.readUInt32BE(at) + 12) {
    const length = png.readUInt32BE(at);
    const body = png.subarray(at + 8, at + 8 + length).toString("latin1");
    if (png.toString("latin1", at + 4, at + 8) === "tEXt" && body.startsWith(`${keyword}\0`)) {
      return JSON.parse(Buffer.from(body.slice(keyword.length + 1), "base64").toString("utf8"));
    }
  }
  throw new Error(`No ${keyword} chunk.`);
}

async function importFile(page: Page, file: { name: string; mimeType: string; buffer: Buffer }) {
  await open(page, "/");
  await page.getByTitle(/^import a card/i).click();
  const importing = page.getByRole("dialog");
  await importing.locator('input[type="file"]').setInputFiles(file);
  await expect(importing.locator("li", { hasText: file.name }).locator("svg.lucide-check")).toBeVisible();
}

/** What a card made here has of its own: its name in the store, its dates, its portrait's addresses,
 *  and whether it came from a file. */
const MADE_HERE = ["id", "created_at", "updated_at", "avatar_url", "avatar_thumb_url", "avatar_backdrop_url", "has_card"];
const same = (card: object) => Object.fromEntries(Object.entries(card).filter(([key]) => !MADE_HERE.includes(key)));

const ids = (page: Page) => seed(page, ({ data }) => data.characters.list().then((all) => all.map((c) => c.id)));

test("a card exported as PNG is downloaded, and imports back the same", async ({ page }) => {
  await open(page, "/characters/new");
  await page.getByLabel("Name", { exact: true }).fill("Travelling");
  await page.getByLabel("Description").fill("Packs light. Leaves at dawn.");
  await page.locator('input[type="file"]').setInputFiles({
    name: "face.png", mimeType: "image/png", buffer: await picture(page, 600, 800),
  });
  await page.getByRole("button", { name: "Create card" }).click();
  await expect(page).toHaveURL(/#\/characters\/(?!new$)[^/]+$/);
  const id = page.url().slice(page.url().lastIndexOf("/") + 1);

  await open(page, `/characters/${id}/edit`);
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "PNG" }).click();
  expect((await download).suggestedFilename()).toBe("Travelling.png");
  const png = await readFile(await (await download).path());
  expect(cardIn(png, "chara").data).toMatchObject({ name: "Travelling", description: "Packs light. Leaves at dawn." });

  await importFile(page, { name: "travelling.png", mimeType: "image/png", buffer: png });
  const copy = (await ids(page)).find((other) => other !== id)!;
  const [first, second] = await seed(page, ({ data }, both) => Promise.all(both.map((one) => data.characters.get(one))), [id, copy]);
  expect(same(second)).toEqual(same(first));
  expect(second.avatar_url, "the portrait came back with it").toMatch(/^data:image\//);
});

test("a file imported again asks first, after a reload too, and makes a copy only when asked", async ({ page }) => {
  const file = (name: string, card: string) => ({
    name, mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ spec: "chara_card_v2", spec_version: "2.0", data: { name: card, description: "Written elsewhere.", first_mes: "Hello." } })),
  });
  await open(page, "/");
  await importFile(page, file("twice.json", "Twice"));
  const [first] = await ids(page);

  // With another, which goes in without a question.
  await open(page, "/");
  await page.getByTitle(/^import a card/i).click();
  const importing = page.getByRole("dialog");
  await importing.locator('input[type="file"]').setInputFiles([file("twice.json", "Twice"), file("other.json", "Other")]);
  const row = importing.locator("li", { hasText: "twice.json" });
  await expect(row.getByRole("status")).toContainText("Twice");
  await expect(importing.locator("li", { hasText: "other.json" }).locator("svg.lucide-check")).toBeVisible();
  await expect(row.getByRole("link")).toHaveAttribute("href", new RegExp(`#/characters/${first}$`));
  const count = () => page.evaluate(() => [...window.evermindFake!.store.dump().matchAll(/"char\/[0-9a-f]{32}"/g)].length);
  expect(await count()).toBe(2);
  await row.getByRole("button", { name: "Import a copy" }).click();
  await expect(row.locator("svg.lucide-check")).toBeVisible();
  expect(await count()).toBe(3);
});

test("a card imported keeps its card through a reload, and its JSON export carries what Evermind does not read", async ({ page }) => {
  const card = {
    spec: "chara_card_v2", spec_version: "2.0",
    data: {
      name: "Annotated", description: "Written elsewhere.", first_mes: "Hello.",
      extensions: { another_app: { mood: "wistful", depth: 3 } },
    },
  };
  await open(page, "/");
  await importFile(page, { name: "annotated.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(card)) });
  const [id] = await ids(page);

  await page.reload();
  await open(page, `/characters/${id}/edit`);
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "JSON" }).click();
  const exported = JSON.parse(await readFile(await (await download).path(), "utf8"));
  expect(exported.data.name).toBe("Annotated");
  expect(exported.data.extensions.another_app).toEqual({ mood: "wistful", depth: 3 });
});
