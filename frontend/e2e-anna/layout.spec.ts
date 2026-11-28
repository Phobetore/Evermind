import { expect, test } from "@playwright/test";
import { conversationWith, open, withPortrait } from "./fixtures";

/** The narrowest frame the platform gives an app on a phone. */
test.use({ viewport: { width: 320, height: 640 } });

test("nothing scrolls sideways at 320 px", async ({ page }) => {
  const convo = await conversationWith(page, ["A question with a word far too long to fit: " + "x".repeat(80), "An answer."], {
    name: "A name long enough to run past the edge of a narrow phone",
  });
  await withPortrait(page, convo.character_id);

  for (const route of [
    "/", "/chat", `/chat/${convo.id}`, `/characters/${convo.character_id}`, `/characters/${convo.character_id}/edit`,
    "/characters/new", "/personas", "/settings", "/settings/way/balanced",
  ]) {
    await open(page, route);
    await expect(page.locator("main")).not.toBeEmpty();
    // What a page draws once its data has come.
    await page.waitForLoadState("networkidle");
    const wider = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(wider, `${route} scrolls sideways`).toBeLessThanOrEqual(0);
  }
});
