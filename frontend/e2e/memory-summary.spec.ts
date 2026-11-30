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
  await expect(panel.getByText(t("chat.panel.summary.saved"), { exact: true })).toBeVisible();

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
  test(`what becomes of the words typed is said under the summary, and fits a small phone, in ${locale}`, async ({ page, request }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    const convo = await makeConversation(request);
    const memory = "The memory's own piece of the story.";
    expect((await request.patch(`${API}/api/conversations/${convo.id}`, { data: { summary: memory } })).ok()).toBe(true);
    await inLocale(page, locale);
    await page.goto(`/#/chat/${convo.id}`);
    await expect(page.locator("textarea").first()).toBeVisible();
    const panel = await openPanel(page, locale);
    const placeholder = t("chat.panel.summary.placeholder", undefined, locale);
    const summary = panel.getByPlaceholder(placeholder);
    const help = t("chat.panel.summary.help", undefined, locale);
    // The summary's own part of the panel: its box, its button, and what is said under it.
    const part = `aside div:has(> textarea[placeholder=${JSON.stringify(placeholder)}])`;
    expect(await page.locator(part).count()).toBe(1);

    // Said before anything is typed, under a summary that has words, and read with the box.
    await expect(summary).toHaveValue(memory);
    await expect(panel.getByText(help, { exact: true })).toBeVisible();
    await expect(summary).toHaveAccessibleDescription(help);
    expect(await misfits(page, part), `read, at 320px in ${locale}`).toEqual([]);

    await summary.fill(`Mine.

${memory}`);
    expect(await misfits(page, part), `typed, at 320px in ${locale}`).toEqual([]);
    await panel.getByRole("button", { name: t("chat.panel.summary.saveButton", undefined, locale) }).click();
    await expect(panel.getByText(t("chat.panel.summary.saved", undefined, locale), { exact: true })).toBeVisible();
    await expect(panel.getByText(help, { exact: true })).toHaveCount(1);
    expect(await misfits(page, part), `saved, at 320px in ${locale}`).toEqual([]);

    // Emptied, nothing of theirs is left to stay: it says so, and nothing else twice.
    await summary.fill("");
    await panel.getByRole("button", { name: t("chat.panel.summary.saveButton", undefined, locale) }).click();
    await expect(panel.getByText(t("chat.panel.summary.cleared", undefined, locale), { exact: true })).toBeVisible();
    await expect(panel.getByText(t("chat.panel.summary.saved", undefined, locale), { exact: true })).toHaveCount(0);
    await expect(panel.getByText(help, { exact: true })).toHaveCount(1);
    expect(await misfits(page, part), `emptied, at 320px in ${locale}`).toEqual([]);
  });
}

test("a second save soon after the first keeps its own note for its whole time", async ({ page, request }) => {
  const convo = await makeConversation(request);
  await page.clock.install();
  await inLocale(page, "en");
  await page.goto(`/#/chat/${convo.id}`);
  await expect(page.locator("textarea").first()).toBeVisible();
  const panel = await openPanel(page);
  const summary = panel.getByPlaceholder(t("chat.panel.summary.placeholder"));
  const save = panel.getByRole("button", { name: t("chat.panel.summary.saveButton") });
  const saved = panel.getByText(t("chat.panel.summary.saved"), { exact: true });
  const cleared = panel.getByText(t("chat.panel.summary.cleared"), { exact: true });

  await summary.fill("Alex owes the keeper a boat.");
  await save.click();
  await expect(saved).toBeVisible();
  // A second away from the first note's end, the time stands still while the second is saved.
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await summary.fill("");
  await save.click();
  await expect(cleared).toBeVisible();
  // The first note's time runs out: the second note stays until its own does.
  await page.clock.runFor(800);
  await expect(cleared).toBeVisible();
  await page.clock.runFor(800);
  await expect(cleared).toHaveCount(0);
});

test("a panel that goes before its note ends leaves no timer to run after it", async ({ page, request }) => {
  const convo = await makeConversation(request);
  await page.clock.install();
  await inLocale(page, "en");
  await page.goto(`/#/chat/${convo.id}`);
  await expect(page.locator("textarea").first()).toBeVisible();
  // Counts the notes' ends that run once the page has left the conversation.
  await page.evaluate(() => {
    const seen = window as unknown as { left: boolean; late: number };
    seen.left = false;
    seen.late = 0;
    const real = window.setTimeout;
    window.setTimeout = ((run: () => void, ms?: number) =>
      real(() => {
        if (seen.left && ms === 1500) seen.late += 1;
        run();
      }, ms)) as typeof window.setTimeout;
  });
  const panel = await openPanel(page);
  await panel.getByPlaceholder(t("chat.panel.summary.placeholder")).fill("Alex owes the keeper a boat.");
  await panel.getByRole("button", { name: t("chat.panel.summary.saveButton") }).click();
  await expect(panel.getByText(t("chat.panel.summary.saved"), { exact: true })).toBeVisible();
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 100));

  await page.evaluate(() => {
    (window as unknown as { left: boolean }).left = true;
  });
  await page.goto("/#/");
  await expect(page.locator("aside:has(textarea)")).toHaveCount(0);
  await page.clock.runFor(3000);

  expect(await page.evaluate(() => (window as unknown as { late: number }).late)).toBe(0);
});
