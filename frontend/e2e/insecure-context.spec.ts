import { expect, test } from "@playwright/test";
import { conversationWithReply } from "./fixtures";

/**
 * The suite's servers listen on this computer's address on the network, so the
 * page is what a phone gets over plain HTTP: the browser withholds a handful of
 * APIs that exist on localhost (crypto.randomUUID, the clipboard).
 */
test.describe("on a page that is not a secure context", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
    // A machine with no network address has only the loopback, which is secure.
    test.skip(await page.evaluate(() => window.isSecureContext), "no network address");
  });

  test("a lorebook entry can still be added to a new card", async ({ page }) => {
    await page.goto("/#/characters/new");

    const keys = page.getByPlaceholder("Trigger keywords, then Enter");
    await keys.scrollIntoViewIfNeeded();
    await keys.click();
    await page.keyboard.type("obsidian throne");
    await page.keyboard.press("Enter");
    await page.getByPlaceholder("What the model should know when these words appear…").fill("The throne burns anyone not of the bloodline.");
    await page.getByRole("button", { name: /add entry/i }).click();

    // Building the entry needed an identifier, and asking for one is what threw.
    await expect(page.getByText(/no entries yet/i)).toBeHidden();
    await expect(page.getByText("obsidian throne")).toBeVisible();
    await expect(page.getByText(/crypto\.randomUUID/)).toHaveCount(0);
  });

  test("copying a message still reports that it worked", async ({ page, request }) => {
    const convo = await conversationWithReply(request);
    await page.goto(`/#/chat/${convo.id}`);

    // No hover: on a touch screen the actions are simply always visible, and
    // asking for one there hangs.
    await page.locator('button[title="Copy"]').first().click({ force: true });

    // The button only says "Copied!" if the copy came back true, so it stands in for
    // the fallback having run rather than the call having thrown.
    await expect(page.locator("[data-message-id]").first().getByTitle("Copied!", { exact: true })).toBeVisible();
  });

  // The clipboard cannot be read from such a page: the phone's own long press is the way to paste a key.
  test("no paste button over plain http, and the long press is said", async ({ page }) => {
    await page.goto("/#/settings");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    const box = page.getByRole("dialog", { name: "Add an AI" });
    await box.getByRole("button", { name: "OpenRouter", exact: true }).click();
    await expect(box.getByPlaceholder("Paste the key here")).toBeVisible();
    await expect(box.getByRole("button", { name: "Paste", exact: true })).toHaveCount(0);
    await expect(box.getByText('Long press in the field, then "Paste".')).toBeVisible();
  });

  // Copying selects a box of its own. Left there, the focus fell to the page: the row, shown
  // while one of its buttons has it, faded with its tick, and the next Tab began at the top.
  test("copying a message from the keyboard leaves the focus on its button", { tag: "@desktop" }, async ({ page, request }) => {
    const convo = await conversationWithReply(request);
    await page.goto(`/#/chat/${convo.id}`);
    const reply = page.locator("[data-message-id]").last();
    await reply.getByTitle("Copy", { exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(reply.getByTitle("Copied!", { exact: true })).toBeFocused();
    await expect(reply.locator(".hover-actions")).toHaveCSS("opacity", "1");
  });
});
