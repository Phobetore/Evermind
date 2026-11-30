import { expect, test } from "@playwright/test";
import { API } from "../playwright.config";
import { chat, inLocale, makeConversation, misfits, openPanel, remembered, t } from "./fixtures";

/**
 * What a person writes of the summary stays at its start, as they wrote it: a pass of the memory
 * writes what follows after their words.
 */

test("a summary typed in the panel is still there, whole, after Remember", async ({ page, request }) => {
  const convo = await makeConversation(request);
  expect((await chat(request, { conversation_id: convo.id, mode: "send", content: "First question." })).ok()).toBe(true);

  await inLocale(page, "en");
  await page.goto(`/#/chat/${convo.id}`);
  await expect(page.locator("textarea").first()).toBeVisible();
  const panel = await openPanel(page);
  const summary = panel.getByPlaceholder(t("chat.panel.summary.placeholder"));
  const typed = "Alex is the keeper's sworn guard.\nShe owes him her life.";
  await summary.fill(typed);
  await panel.getByRole("button", { name: t("chat.panel.summary.saveButton") }).click();
  await expect(panel.getByText(t("chat.panel.summary.kept"))).toBeVisible();

  const passed = remembered(page);
  await panel.getByRole("button", { name: t("chat.panel.facts.extractButton"), exact: true }).click();
  expect((await passed).ok()).toBe(true);

  // The mock's paragraph comes after the words typed, which are as they were typed.
  await expect(summary).toHaveValue(/woke the character in a crypt/);
  expect(await summary.inputValue()).toMatch(new RegExp(`^${typed}\\n\\nThe player woke`));
  const read = await (await request.get(`${API}/api/conversations/${convo.id}`)).json();
  expect(read.summary_own).toBe(typed);
  expect(read.summary.startsWith(`${typed}\n\n`)).toBe(true);
});

for (const locale of ["en", "fr", "de", "es"]) {
  test(`what becomes of the words typed is said, and fits a small phone, in ${locale}`, async ({ page, request }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    const convo = await makeConversation(request);
    await inLocale(page, locale);
    await page.goto(`/#/chat/${convo.id}`);
    await expect(page.locator("textarea").first()).toBeVisible();
    const panel = await openPanel(page, locale);
    const placeholder = t("chat.panel.summary.placeholder", undefined, locale);
    const summary = panel.getByPlaceholder(placeholder);
    await expect(summary).toBeVisible();
    // The summary's own part of the panel: its box, its button, and what is said under it.
    const part = `aside div:has(> textarea[placeholder=${JSON.stringify(placeholder)}])`;
    expect(await page.locator(part).count()).toBe(1);
    await summary.fill("Mine.");
    expect(await misfits(page, part), `typed, at 320px in ${locale}`).toEqual([]);
    await panel.getByRole("button", { name: t("chat.panel.summary.saveButton", undefined, locale) }).click();

    await expect(panel.getByText(t("chat.panel.summary.kept", undefined, locale))).toBeVisible();
    expect(await misfits(page, part), `saved, at 320px in ${locale}`).toEqual([]);
  });
}
