import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { answer, badGateway, makeCharacter, PNG, t } from "./fixtures";

/** What a press of Save writes: all of the form, and once, even pressed again after
 *  part of it failed. */


const personas = async (request: APIRequestContext) =>
  (await request.get(`${API}/api/personas`)).json() as Promise<{ id: string; name: string; is_default: boolean }[]>;

test("a new persona whose portrait did not go is made once, and stays the default it was made", async ({ page, request }) => {
  // The first one there is is made the default: saving it again must not undo that.
  for (const p of await personas(request)) await request.delete(`${API}/api/personas/${p.id}`);
  await page.goto("/#/personas");
  await page.getByRole("button", { name: "New persona" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill("Once");
  await dialog.locator('input[type="file"]').setInputFiles({ name: "me.png", mimeType: "image/png", buffer: PNG });
  await page.route("**/api/personas/*/avatar", (route) => route.fulfill(badGateway));
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog.getByText("HTTP 500")).toBeVisible();

  await page.unroute("**/api/personas/*/avatar");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toHaveCount(0);
  const made = await personas(request);
  expect(made.map((p) => p.name), "the persona was made twice").toEqual(["Once"]);
  expect(made[0].is_default).toBe(true);
  await expect(page.getByRole("heading", { name: "Once" })).toBeVisible();
  await request.delete(`${API}/api/personas/${made[0].id}`);
});

const lore = {
  harbour: "The harbour freezes in winter.", bell: "The bell rings at noon.", gate: "The gate shuts at dusk.",
};

/** An entry of the lorebook, by its keyword. */
const entry = (page: Page, key: string) =>
  page.locator(".rounded-lg", { has: page.getByText(key, { exact: true }) });

async function loreOf(request: APIRequestContext, id: string): Promise<string[]> {
  const card = await (await request.get(`${API}/api/characters/${id}`)).json();
  return card.lore_entries.map((e: { content: string }) => e.content);
}

test("a new card whose portrait did not go is made once, with its lorebook as it was left", async ({ page, request }) => {
  const name = `Once ${Date.now()}`;
  await page.goto("/#/characters/new");
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.locator('input[type="file"]').setInputFiles({ name: "face.png", mimeType: "image/png", buffer: PNG });
  for (const [key, content] of Object.entries(lore)) {
    await page.getByPlaceholder(t("lorebook.keysPlaceholder")).fill(key);
    await page.getByPlaceholder(t("lorebook.keysPlaceholder")).press("Enter");
    await page.getByPlaceholder(t("lorebook.contentPlaceholder")).fill(content);
    await page.getByRole("button", { name: "Add entry" }).click();
  }
  await page.route("**/api/characters/*/avatar", (route) => route.fulfill(badGateway));
  await page.getByRole("button", { name: "Create card" }).click();
  await expect(page.getByText("HTTP 500")).toBeVisible();

  // One is rewritten, and one emptied, which takes it out, before saving again.
  await entry(page, "harbour").locator("textarea").fill("The harbour never freezes.");
  await entry(page, "bell").locator("textarea").fill("");
  await page.unroute("**/api/characters/*/avatar");
  await page.getByRole("button", { name: "Create card" }).click();
  await expect(page).toHaveURL(/#\/characters\/(?!new$)[^/]+$/);
  const made = (await (await request.get(`${API}/api/characters`)).json())
    .filter((c: { name: string }) => c.name === name);
  expect(made, "the card was made twice").toHaveLength(1);
  expect(made[0].avatar_url).toBeTruthy();
  expect(await loreOf(request, made[0].id)).toEqual(["The harbour never freezes.", "The gate shuts at dusk."]);
});

test("a card's lorebook changes when the card is saved, and not when it is left", async ({ page, request }) => {
  const card = await makeCharacter(request, {
    lore_entries: Object.entries(lore).map(([key, content]) => ({ keys: [key], content })),
  });
  await page.goto(`/#/characters/${card.id}`);
  await page.getByRole("link", { name: "Edit" }).click();
  await entry(page, "gate").getByRole("button", { name: "Delete entry" }).click();
  await page.getByRole("button", { name: "Cancel" }).click();
  // A changed form asks before it is left.
  await answer(page, true);
  await expect(page).toHaveURL(new RegExp(`#/characters/${card.id}$`));
  expect(await loreOf(request, card.id)).toEqual(Object.values(lore));

  await page.getByRole("link", { name: "Edit" }).click();
  await entry(page, "harbour").locator("textarea").fill("The harbour never freezes.");
  await entry(page, "bell").locator("textarea").fill("");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#/characters/${card.id}$`));
  expect(await loreOf(request, card.id)).toEqual(["The harbour never freezes.", "The gate shuts at dusk."]);
});

test("a new opening takes the focus in view, and a removed one gives it to the one before, or to Add", async ({ page, request }) => {
  const card = await makeCharacter(request, {
    alternate_greetings: ["The first.", "The second.", "The third.", "The fourth.", "The fifth."],
  });
  try {
    await page.goto(`/#/characters/${card.id}/edit`);
    const add = page.getByRole("button", { name: t("characters.form.addGreetingButton"), exact: true });
    const remove = t("characters.form.deleteGreetingAriaLabel");
    const boxes = page.locator(`div:has(> button[aria-label="${remove}"]) > textarea`);
    await expect(boxes).toHaveCount(5);

    await add.click();
    await expect(boxes).toHaveCount(6);
    await expect(boxes.nth(5)).toBeFocused();
    // On the screen, and clear of the bar at its foot.
    await expect(boxes.nth(5)).toBeInViewport({ ratio: 1 });
    const bar = (await page.locator("nav.fixed.bottom-0").boundingBox())!;
    const box = (await boxes.nth(5).boundingBox())!;
    expect(box.y + box.height, "the new opening is under the bar at the foot of the screen").toBeLessThanOrEqual(bar.y);
    await page.keyboard.type("The sixth.");
    await expect(boxes.nth(5)).toHaveValue("The sixth.");

    await page.getByRole("button", { name: remove }).nth(5).click();
    await expect(boxes).toHaveCount(5);
    await expect(boxes.nth(4)).toBeFocused();
    await expect(boxes.nth(4)).toHaveValue("The fifth.");
    await page.getByRole("button", { name: remove }).first().click();
    await expect(boxes).toHaveCount(4);
    await expect(add).toBeFocused();
  } finally {
    await request.delete(`${API}/api/characters/${card.id}`);
  }
});

test("an edit page that cannot read its card says so, and offers no form to save over its lorebook", async ({ page, request }) => {
  const card = await makeCharacter(request, { lore_entries: [{ keys: ["gate"], content: lore.gate }] });
  await page.route(`**/api/characters/${card.id}`, (route) => route.abort("internetdisconnected"));
  await page.goto(`/#/characters/${card.id}/edit`);
  await expect(page.getByText(t("errors.unreachable"))).toBeVisible();
  await expect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
  expect(await loreOf(request, card.id)).toEqual([lore.gate]);
});
