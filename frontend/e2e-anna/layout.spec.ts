import { expect, test } from "@playwright/test";
import { conversationWith, open, seed, spent, withPortrait } from "./fixtures";

/** The narrowest frame the platform gives an app on a phone. */
test.use({ viewport: { width: 320, height: 640 } });

test("nothing scrolls sideways at 320 px", async ({ page }) => {
  const convo = await conversationWith(page, ["A question with a word far too long to fit: " + "x".repeat(80), "An answer."], {
    name: "A name long enough to run past the edge of a narrow phone",
  });
  await withPortrait(page, convo.character_id);
  const title = `An evening ${"y".repeat(80)}`;
  await seed(page, ({ data }, { id, title }) => data.conversations.update(id, { title }), { id: convo.id, title });
  await spent(page, { id: convo.id, title, character: { id: convo.character_id, name: "A name long enough to run past the edge of a narrow phone" } }, 3);

  for (const route of [
    "/", "/chat", `/chat/${convo.id}`, `/characters/${convo.character_id}`, `/characters/${convo.character_id}/edit`,
    "/characters/new", "/personas", "/settings", "/settings/way/balanced",
    "/spending", "/spending?cut=card", "/spending?cut=conversation", "/spending?cut=use",
    "/spending?cut=model&key=qwen3.8-flash", `/spending?cut=card&key=${convo.character_id}`, `/spending?cut=conversation&key=${convo.id}`,
  ]) {
    await open(page, route);
    // Spending already open would keep the cut it was on.
    if (route.startsWith("/spending")) await page.reload();
    if (route.includes("key=")) await expect(page.locator("[data-line-detail] h3").first()).toBeVisible();
    await expect(page.locator("main")).not.toBeEmpty();
    // What a page draws once its data has come.
    await page.waitForLoadState("networkidle");
    // The document never grows wider: the shell hides what overflows it, and a page scrolls inside
    // `main` and the boxes made to scroll up and down. Those are what must not scroll sideways;
    // the rows made to scroll sideways (tags, code) are not among them.
    const { measured, wider } = await page.evaluate(() => {
      const boxes = [document.scrollingElement!, ...document.querySelectorAll<HTMLElement>(".overflow-y-auto")];
      return {
        measured: boxes.map((box) => box.tagName.toLowerCase()),
        wider: boxes.filter((box) => box.scrollWidth > box.clientWidth).map((box) => box.tagName.toLowerCase() + "." + box.className),
      };
    });
    expect(measured, `${route} scrolls inside main`).toContain("main");
    expect(wider, `${route} scrolls sideways`).toEqual([]);
  }
});
