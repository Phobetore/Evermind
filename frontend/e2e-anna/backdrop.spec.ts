import { expect, test, type Page } from "@playwright/test";
import { makeConversation, open, picture, seed, withPortrait } from "./fixtures";

/** The picture behind a conversation: its card's portrait, or a picture of the conversation's own,
 *  kept by the edition and drawn again after a reload. */

const drawn = (page: Page) => page.locator("[data-backdrop] img");
const choice = (page: Page, name: string) => page.getByRole("radio", { name, exact: true });

async function openConversation(page: Page, id: string) {
  await open(page, `/chat/${id}`);
  await expect(page.locator("[data-message-id]").first()).toBeVisible();
}

/** The side panel, opened if it is not already beside the conversation. */
async function openPanel(page: Page) {
  const opener = page.getByRole("button", { name: "Conversation memory and settings" });
  const close = page.getByRole("button", { name: "Close panel" });
  await expect(opener.or(close).first()).toBeVisible();
  if (await opener.isVisible()) await opener.click();
  await expect(close).toBeVisible();
}

test("a backdrop set shows behind the story", async ({ page }) => {
  const convo = await makeConversation(page);
  const card = await withPortrait(page, convo.character_id);
  await openConversation(page, convo.id);
  await expect(drawn(page)).toHaveAttribute("src", card.avatar_url!);
  await expect(page.locator("[data-story]")).toHaveClass(/\bover-backdrop\b/);
  expect(await drawn(page).evaluate((img) => Number(getComputedStyle(img).opacity))).toBeCloseTo(0.2, 5);
});

test("a conversation's own backdrop is there after a reload, and taking it away brings the portrait back", async ({ page }) => {
  const convo = await makeConversation(page);
  const card = await withPortrait(page, convo.character_id);
  await openConversation(page, convo.id);
  await openPanel(page);

  const chooser = page.waitForEvent("filechooser");
  await choice(page, "Another picture").click();
  await (await chooser).setFiles({ name: "backdrop.png", mimeType: "image/png", buffer: await picture(page, 800, 500) });
  await expect(choice(page, "Another picture")).toBeChecked();
  await expect(drawn(page)).not.toHaveAttribute("src", card.avatar_url!);

  await page.reload();
  await expect(drawn(page)).toHaveAttribute("src", /^data:image\//);
  await expect(drawn(page)).not.toHaveAttribute("src", card.avatar_url!);
  expect(await seed(page, ({ data }, id) => data.conversations.get(id).then((c) => c.backdrop), convo.id)).toBe("image");

  await openConversation(page, convo.id);
  await openPanel(page);
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(choice(page, "The character's picture")).toBeChecked();
  await expect(drawn(page)).toHaveAttribute("src", card.avatar_url!);
  await page.reload();
  await expect(drawn(page)).toHaveAttribute("src", card.avatar_url!);
});
