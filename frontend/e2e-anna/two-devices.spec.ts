import { expect, test, type Page } from "@playwright/test";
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

const alert = (page: Page) => page.getByRole("alert");
const RUNNING = "A reply is already being written, so this was not sent.";
const NOT_SENT = "This message was not sent. Press Send to send it again.";

/** Two windows on one conversation, each call of the platform taking the quarter of a second it takes there, and a
 *  message pressed in both at the same instant. `storyMs`: how long each call for the story itself takes. Gives the
 *  one that writes the reply and the one that was refused. */
async function pressedInBoth(page: Page, reply: { pieces: string[]; every: number }, storyMs = 250): Promise<{ writes: Page; refused: Page }> {
  const convo = await makeConversation(page);
  await scriptModel(page, "run", [{ ...reply, firstAfter: 100 }]);
  await open(page, `/chat/${convo.id}`);
  const other = await openTab(page);
  const both = [page, other];
  for (const [n, tab] of both.entries()) {
    await tab.locator("textarea").first().fill(`From window ${n}.`);
    await tab.evaluate((ofStory) => {
      window.evermindFake!.host.beforeCall = (_, key) => new Promise((resolve) => setTimeout(resolve, key.startsWith("c/") ? ofStory : 250));
    }, storyMs);
  }
  await Promise.all(both.map((tab) => tab.getByTitle("Send", { exact: true }).click()));
  // Told as soon as it is refused: well before it has read again how things stand.
  const told = await Promise.any(both.map(async (tab, n) => {
    await expect(alert(tab)).toHaveText(RUNNING, { timeout: 3_000 });
    return n;
  }));
  return { writes: both[1 - told], refused: both[told] };
}

test("of two windows that send at the same instant, the one refused says why until the reply is over, then that its message is still to be sent", async ({ page }) => {
  const { writes, refused } = await pressedInBoth(page, { pieces: Array.from({ length: 24 }, (_, i) => `Word ${i + 1}. `), every: 400 }, 1_500);
  await expect(refused.getByTitle("Stop generation")).toBeVisible();
  await expect(alert(refused)).toHaveText(RUNNING);
  await expect(refused.locator("textarea").first()).toHaveValue(/^From window \d\.$/);

  await expect(refused.locator("[data-message-id]").last()).toContainText("Word 24.", { timeout: 30_000 });
  await expect(alert(refused)).toHaveText(NOT_SENT);
  await expect(refused.locator("textarea").first()).toHaveValue(/^From window \d\.$/);
  await expect(alert(writes)).toHaveCount(0);
  expect(await hostRuns(page)).toBe(1);
});

test("a reply already over when the refused window looks leaves it saying that its message was not sent", async ({ page }) => {
  const { refused } = await pressedInBoth(page, { pieces: ["Yes."], every: 10 });
  await expect(refused.locator("[data-message-id]").last()).toContainText("Yes.", { timeout: 20_000 });
  await expect(alert(refused)).toHaveText(NOT_SENT);
  // Sent as the sentence says, it goes, and nothing more is said.
  await scriptModel(refused, "run", [{ pieces: ["And yes again."] }]);
  await refused.getByTitle("Send", { exact: true }).click();
  await expect(refused.locator("[data-message-id]").last()).toContainText("And yes again.", { timeout: 20_000 });
  await expect(alert(refused)).toHaveCount(0);
});

test("the person who types is no longer told why the message before was refused", async ({ page }) => {
  const { refused } = await pressedInBoth(page, { pieces: Array.from({ length: 40 }, (_, i) => `Word ${i + 1}. `), every: 400 });
  await expect(alert(refused)).toHaveText(RUNNING);
  await refused.locator("textarea").first().press("End");
  await refused.locator("textarea").first().pressSequentially(" And more.");
  await expect(alert(refused)).toHaveCount(0);
  await expect(refused.getByTitle("Stop generation")).toBeVisible();
});
