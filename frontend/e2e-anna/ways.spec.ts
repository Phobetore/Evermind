import { expect, test, type Page } from "@playwright/test";
import { conversationWith, makeConversation, open, seed } from "./fixtures";

/** The ways to play, kept by the edition: chosen for a conversation, adjusted for it alone, and
 *  set for every conversation on their own page. What the AI reads under each is worked out in the
 *  page, and the sheet shows it. */

const statusRow = (page: Page) => page.locator("[data-status-row]");
const chipOf = (page: Page) => statusRow(page).getByRole("button", { name: /^Way to play:/ });
const sheetOf = (page: Page) => page.getByRole("dialog", { name: "Way to play" });
const rowOf = (page: Page, name: string) => sheetOf(page).getByRole("list").getByRole("button", { name: new RegExp(`^${name}`) });
const length = (page: Page, name: string) =>
  sheetOf(page).getByRole("group", { name: "Reply length to aim for" }).getByRole("button", { name, exact: true });

const stored = (page: Page, id: string) =>
  seed(page, ({ data }, id) => data.conversations.withoutMessages(id).then((c) => ({ play_style: c.play_style, play_overrides: c.play_overrides })), id);

async function openSheet(page: Page) {
  await chipOf(page).click();
  await expect(sheetOf(page)).toBeVisible();
  // The rows come with what the AI reads under each way, worked out as the sheet opens.
  await expect(sheetOf(page).getByRole("listitem")).toHaveCount(4);
}

test("a way chosen for a conversation is kept through a reload", async ({ page }) => {
  const convo = await makeConversation(page);
  await open(page, `/chat/${convo.id}`);
  await expect(chipOf(page)).toHaveAccessibleName("Way to play: Balanced. Change.");

  await openSheet(page);
  await expect(rowOf(page, "Balanced")).toHaveAttribute("aria-current", "true");
  await rowOf(page, "Light").click();
  await expect(sheetOf(page)).toHaveCount(0);
  await expect(chipOf(page)).toHaveAccessibleName("Way to play: Light. Change.");

  await page.reload();
  await expect(chipOf(page)).toHaveAccessibleName("Way to play: Light. Change.");
  expect(await stored(page, convo.id)).toEqual({ play_style: "light", play_overrides: null });
});

test("a way adjusted for one conversation leaves the others as they were", async ({ page }) => {
  const convo = await makeConversation(page);
  const other = await makeConversation(page);
  await open(page, `/chat/${convo.id}`);
  await openSheet(page);
  await sheetOf(page).getByText("Adjust for this conversation").click();
  await length(page, "Long").click();
  await expect(chipOf(page)).toHaveText("Balanced · adjusted");
  await expect(length(page, "Long")).toHaveAttribute("aria-pressed", "true");

  await page.reload();
  await expect(chipOf(page)).toHaveText("Balanced · adjusted");
  expect(await stored(page, convo.id)).toEqual({ play_style: "balanced", play_overrides: { reply_length: "long" } });
  await open(page, `/chat/${other.id}`);
  await expect(chipOf(page)).toHaveAccessibleName("Way to play: Balanced. Change.");
  expect((await stored(page, other.id)).play_overrides).toBeNull();
});

test("a story longer than the AI rereads says how much it rereads, and nothing of a capacity nobody told", async ({ page }) => {
  const said = Array.from({ length: 40 }, (_, i) => `Line ${i}. ${"The waves come and go. ".repeat(110)}`);
  const convo = await conversationWith(page, said);
  await seed(page, ({ data }, id) => data.conversations.update(id, { play_style: "maximum" }), convo.id);
  await open(page, `/chat/${convo.id}`);
  await expect(chipOf(page)).toHaveText(/^Maximum · rereads \d\d of 41$/);
  // Read aloud, the same: the platform does not say how much its model reads at once.
  await expect(chipOf(page)).toHaveAccessibleName(/^Way to play: Maximum\. It rereads \d\d messages of 41\. Change\.$/);
  await openSheet(page);
  await expect(sheetOf(page).getByText(/^Rereads \d\d of the 41 asked$/)).toBeVisible();
  await expect(sheetOf(page)).not.toContainText(/capacity|≈|\$/);
  await expect(sheetOf(page).locator("[data-reading-bar], [data-estimate]")).toHaveCount(0);
});

test("a way's figure set on its page is kept, and the way offered is the one a new conversation gets", async ({ page }) => {
  await open(page, "/settings/way/immersive");
  const reread = page.getByRole("group", { name: "Messages reread before each reply" });
  await expect(reread).toBeVisible();
  await reread.getByRole("button", { name: "16", exact: true }).click();
  await expect(reread.getByText("Saved.")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("group", { name: "Messages reread before each reply" })
    .getByRole("button", { name: "16", exact: true })).toHaveAttribute("aria-pressed", "true");

  const offer = page.getByRole("button", { name: "Offer Immersive to new conversations" });
  await offer.click();
  // Said once it is kept: a page left before that takes the change away with it.
  await expect(page.getByText("Offered to new conversations.", { exact: true })).toBeVisible();
  await expect(offer).toHaveCount(0);
  expect(await seed(page, ({ data }) => data.ways.list().then((ways) => ways.default))).toBe("immersive");
  const convo = await makeConversation(page);
  expect(convo.play_style).toBe("immersive");
  await open(page, `/chat/${convo.id}`);
  await expect(chipOf(page)).toHaveAccessibleName("Way to play: Immersive. Change.");
});
