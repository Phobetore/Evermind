import { expect, test } from "@playwright/test";
import { makeConversation, open } from "./fixtures";

/** The self-hosted edition's page in sight glances at the turn every five seconds, for a reply
 *  begun on another device. This edition keeps what it does: a conversation in sight that nobody
 *  touches asks the store nothing more. */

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
