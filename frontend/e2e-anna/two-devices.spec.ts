import { expect, test } from "@playwright/test";
import { hostRuns, makeConversation, open, openTab, scriptModel } from "./fixtures";

/** The self-hosted edition's page in sight glances at the turn every five seconds, for a reply
 *  begun on another device. This edition keeps what it does: a conversation in sight that nobody
 *  touches asks the store nothing more, and shows what another window began once it is come back to. */

type Asked = Window & { asked: string[] };

test("a conversation in sight that nobody touches asks the store nothing on a timer", async ({ page }) => {
  const convo = await makeConversation(page);
  await open(page, `/chat/${convo.id}`);
  await expect(page.locator("[data-message-id]").first()).toContainText("The door was already open.");

  await page.evaluate(() => {
    const asked: string[] = [];
    (window as unknown as Asked).asked = asked;
    window.evermindFake!.host.beforeCall = (call, key) => {
      asked.push(`${call} ${key}`);
    };
  });
  // More than a glance's time.
  await page.waitForTimeout(6_500);
  const asked = await page.evaluate(() => (window as unknown as Asked).asked);
  expect(asked.filter((call) => call.includes(convo.id)), "the conversation was asked for on a timer").toEqual([]);
});

test("a window come back to while another's message is still on its way shows it over the reply, as soon as it is kept", async ({ page }) => {
  const convo = await makeConversation(page);
  await scriptModel(page, "run", [{ pieces: Array.from({ length: 30 }, (_, i) => `Word ${i + 1}. `), firstAfter: 100, every: 500 }]);
  await open(page, `/chat/${convo.id}`);
  const other = await openTab(page);
  // A slow link: the message takes a while to be kept, where the turn it begins is already told.
  await other.evaluate((id) => {
    window.evermindFake!.host.beforeCall = async (call, key) => {
      if (call === "set" && key === `c/${id}`) await new Promise((resolve) => setTimeout(resolve, 2_000));
    };
  }, convo.id);
  await other.locator("textarea").first().fill("Are you there?");
  await other.getByTitle("Send", { exact: true }).click();
  await page.waitForTimeout(500);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByTitle("Stop generation")).toBeVisible();
  const messages = page.locator("[data-message-id]");
  await expect(messages).toHaveCount(1);

  await expect(messages.nth(1)).toContainText("Are you there?", { timeout: 8_000 });
  await expect(page.locator(".msg-body").last()).toContainText("Word 3.");
  await expect(page.locator(".msg-body").last()).not.toContainText("Word 30.");
});

test("a reply begun in another window is seen, as it is written, by the window come back to", async ({ page }) => {
  const convo = await makeConversation(page);
  await scriptModel(page, "run", [{ pieces: Array.from({ length: 24 }, (_, i) => `Word ${i + 1}. `), firstAfter: 100, every: 600 }]);
  await open(page, `/chat/${convo.id}`);
  const messages = page.locator("[data-message-id]");
  const newest = page.locator(".msg-body").last();
  await expect(messages).toHaveCount(1);

  const other = await openTab(page);
  await other.locator("textarea").first().fill("Are you there?");
  await other.getByTitle("Send", { exact: true }).click();
  await expect(other.locator(".msg-body").last()).toContainText("Word 3.");
  // In sight beside it, and not come back to: what the other window does is not shown yet.
  await expect(messages).toHaveCount(1);
  await expect(newest).toContainText("The door was already open.");

  // What a window hears as the person comes back to it.
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(messages.nth(1)).toContainText("Are you there?");
  await expect(newest).toContainText("Word 3.");
  await expect(newest).not.toContainText("Word 24.");
  await expect(page.getByTitle("Stop generation")).toBeVisible();
  // Followed from there to its end, and asked of the model by the window that began it alone.
  await expect(messages).toHaveCount(3, { timeout: 30_000 });
  await expect(messages.last()).toContainText("Word 24.");
  expect(await hostRuns(page)).toBe(1);
});
