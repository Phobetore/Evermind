import { expect, test, type Page } from "@playwright/test";
import { makeCard, makeConversation, open, speaks } from "./fixtures";

/** What the browser edition leaves out: the platform brings its own models, accounts and updates,
 *  so nothing of the services, the password, the spending or the update check is shown, and
 *  nothing broken stands in their place. */

/** Nothing on the page that belongs to the self-hosted edition. */
async function nothingSelfHosted(page: Page) {
  await expect(page.locator('a[href*="/settings/ai/"], a[href*="/spending"]')).toHaveCount(0);
  await expect(page.locator("[data-ai-chip]")).toHaveCount(0);
  for (const words of ["My AIs", "Sign out", "Spending", "Which AI answers?", "Add an AI"]) {
    await expect(page.getByText(words, { exact: true })).toHaveCount(0);
  }
}

test("the settings of this edition show no connection and no passage budget", async ({ page }) => {
  await open(page, "/settings");
  await expect(page.getByRole("heading", { name: "Display" })).toBeVisible();
  await nothingSelfHosted(page);

  await open(page, "/settings/way/balanced");
  await page.locator("details summary").first().click();
  await expect(page.getByText("Pages of the world: at most (tokens)")).toBeVisible();
  // The story is never searched for old passages here: no budget for them.
  await expect(page.getByText("Old passages brought back")).toHaveCount(0);
  await nothingSelfHosted(page);
});

test("nothing of the self-hosted edition shows, and nothing broken in its place", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const card = await makeCard(page, { name: "Plain" });
  const convo = await makeConversation(page);

  for (const route of ["/", "/chat", `/characters/${card.id}`, "/personas", "/settings"]) {
    await open(page, route);
    await expect(page.locator("main")).not.toBeEmpty();
    await nothingSelfHosted(page);
  }

  // The window that starts a conversation asks for no AI.
  await open(page, `/characters/${card.id}`);
  await page.getByRole("button", { name: "Start a conversation" }).click();
  const starting = page.getByRole("dialog");
  await expect(starting.getByRole("button", { name: "Enter the story" })).toBeEnabled();
  await expect(starting.getByRole("combobox", { name: "AI", exact: true })).toHaveCount(0);
  await nothingSelfHosted(page);

  await open(page, `/chat/${convo.id}`);
  await expect(page.locator("[data-message-id]").first()).toBeVisible();
  await nothingSelfHosted(page);

  // An address of the self-hosted edition leads somewhere that works.
  for (const route of ["/spending", "/settings/ai/anything", "/login"]) {
    await open(page, route);
    await expect(page.locator("main")).not.toBeEmpty();
    await nothingSelfHosted(page);
  }
  expect(errors).toEqual([]);
});

test("the edition opens in the language the platform says, in its own words", async ({ page }) => {
  await speaks(page, "de");
  await open(page, "/");
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Wählen Sie Ihre Geschichte");
  // The sentence of this edition: the models are the platform's, not the person's own.
  await expect(page.getByText("die Anna bereitstellt", { exact: false })).toBeVisible();
  await expect(page.getByText("direkt bei Ihnen zu Hause", { exact: false })).toHaveCount(0);
});
