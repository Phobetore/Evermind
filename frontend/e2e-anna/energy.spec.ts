import { expect, test, type Page } from "@playwright/test";
import { misfits, t } from "../e2e/fixtures";
import { answer, conversationWith, makeConversation, open, openPanel, scriptModel, send, slowLink, speaks } from "./fixtures";

/** What each action takes of the person's Energy, said before it can be asked for. The stand-in of the platform lists
 *  our model at what it took on 27 December 2026, unless a test says otherwise. */

const line = (page: Page) => page.locator("[data-energy-line]");
const sendButton = (page: Page) => page.getByTitle("Send", { exact: true });
const pen = (page: Page) => page.getByTitle(t("chat.input.ghostwriteTitle"), { exact: true });
const reply = (page: Page) => page.locator("[data-message-id]").last();
/** An amount as the page says one ahead. */
const AMOUNT = String.raw`\d+(?:\.\d+)?`;

/** Seven exchanges after the greeting: the next reply is the eighth, which sets an update of the memory off. */
const SEVEN = Array.from({ length: 14 }, (_, n) => (n % 2 ? `Reply ${(n + 1) / 2}.` : `Message ${n / 2 + 1}.`));
const FACTS = { pieces: [JSON.stringify({ facts: [{ content: "She keeps the key.", turn: 2 }], summary: "So far." })], credits: 0.18 };

test("what a reply and the pen take is there before either can be asked for, and says it is being worked out until it is known", async ({ page }) => {
  const convo = await makeConversation(page);
  await slowLink(page, 1_500);
  await open(page, `/chat/${convo.id}`);
  await expect(line(page)).toHaveText("Estimated cost: working it out…", { timeout: 30_000 });
  await page.locator("textarea").first().fill("Is there bread?");
  await expect(sendButton(page)).toBeDisabled();
  await expect(pen(page)).toBeDisabled();
  await expect(line(page)).toHaveText(new RegExp(`^Estimated cost: reply ${AMOUNT} · quill ${AMOUNT}\u00a0Energy$`), { timeout: 30_000 });
  await expect(sendButton(page)).toBeEnabled();
  await expect(pen(page)).toBeEnabled();
});

test("the line says what a reply takes, then with the update of the memory the eighth sets off, and each button that asks for one names it", async ({ page }) => {
  const convo = await conversationWith(page, SEVEN);
  await scriptModel(page, "run", [{ pieces: ["The eighth."] }]);
  await scriptModel(page, "complete", [FACTS]);
  await open(page, `/chat/${convo.id}`);
  await expect(line(page)).toHaveText(new RegExp(`^Estimated cost: reply and memory ${AMOUNT} · quill ${AMOUNT}\u00a0Energy$`));
  const said = (await line(page).innerText()).match(new RegExp(`memory (${AMOUNT})`))![1];
  for (const name of ["Regenerate", "Continue the reply"]) {
    await expect(reply(page).getByTitle(`${name} · ${said}\u00a0Energy`, { exact: true })).toBeVisible();
  }

  await send(page, "Message 8.", 17);
  await expect(reply(page)).toContainText("The eighth.");
  await expect(line(page)).toHaveText(new RegExp(`^Estimated cost: reply ${AMOUNT} · quill`));
});

test("a long message is counted in the reply's cost as it is typed, and a short one moves nothing", async ({ page }) => {
  const convo = await makeConversation(page);
  await open(page, `/chat/${convo.id}`);
  const cost = async () => Number((await line(page).innerText()).match(new RegExp(`reply (${AMOUNT})`))![1]);
  await expect(line(page)).toContainText("reply");
  const before = await cost();
  await page.locator("textarea").first().fill("Is there bread?");
  expect(await cost()).toBe(before);
  await page.locator("textarea").first().fill("A long evening at the harbour. ".repeat(400));
  await expect.poll(cost).toBeGreaterThan(before);
});

test("a story cut back by hand says what its next reply takes from then on", async ({ page }) => {
  const convo = await conversationWith(page, SEVEN);
  await open(page, `/chat/${convo.id}`);
  await expect(line(page)).toContainText("reply and memory");
  await page.locator(`[data-message-id="${convo.messages[9].id}"]`).getByTitle("Delete from here").click();
  await answer(page, true);
  await expect(line(page)).toHaveText(new RegExp(`^Estimated cost: reply ${AMOUNT} · quill`));
});

test("the panel says what Remember and Condense take, and nothing once they would ask nothing", async ({ page }) => {
  const convo = await conversationWith(page, ["Where is the key?", "Under the mat."]);
  await scriptModel(page, "complete", [FACTS]);
  await open(page, `/chat/${convo.id}`);
  await openPanel(page);
  const cost = page.locator("aside:has(textarea) [data-cost]");
  await expect(cost).toHaveText(new RegExp(`^Estimated cost: Remember 0\\.\\d+ · Condense 0\u00a0Energy$`));
  await page.getByRole("button", { name: "Remember", exact: true }).click();
  await expect(page.getByRole("button", { name: "She keeps the key.", exact: true })).toBeVisible();
  // Everything is read: the button would ask nothing.
  await expect(cost).toHaveText("Estimated cost: Remember 0 · Condense 0\u00a0Energy");
});

test("a card says what it takes before Generate can be pressed, and a brief that grows moves it once the typing pauses", async ({ page }) => {
  await open(page, "/characters/new");
  const cost = page.locator("[data-cost]");
  const brief = page.getByPlaceholder(/^Describe the character you want/);
  await expect(cost).toHaveText(new RegExp(`^Estimated cost: ${AMOUNT}\u00a0Energy$`));
  const before = await cost.innerText();
  await brief.fill("A thief of the docks, wary of everyone. ".repeat(150));
  await expect(page.getByRole("button", { name: "Generate the card" })).toBeEnabled();
  // What it said stays until the typing pauses: it never goes back to working it out.
  await expect(cost).toHaveText(new RegExp(`^Estimated cost: ${AMOUNT}\u00a0Energy$`));
  await expect(cost).not.toHaveText(before);
});

test("the settings say what each update of the automatic memory takes, where it is switched on", async ({ page }) => {
  await open(page, "/settings");
  await expect(page.locator("label", { has: page.getByRole("checkbox") }))
    .toContainText(new RegExp(`about every 6 replies\\. Each update takes about ${AMOUNT}\u00a0Energy, announced under the message box`));
});

// The ordinary text of a phone, then the largest it sets, which a page draws from a root twice as large.
for (const locale of ["en", "fr", "de", "es"] as const) {
  test(`what each action takes is read whole on a phone, in ${locale}`, async ({ page, hasTouch }) => {
    test.skip(!hasTouch, "a phone's widths");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await speaks(page, locale);
    const say = (key: string, vars?: Record<string, string | number>) => t(key, vars, locale);
    const holds = async (screen: string, within: string) => {
      for (const [width, root] of [[390, "16px"], [320, "16px"], [320, "32px"]] as const) {
        await page.setViewportSize({ width, height: 800 });
        await page.evaluate((size) => (document.documentElement.style.fontSize = size), root);
        await page.waitForFunction((size) => getComputedStyle(document.documentElement).fontSize === size, root);
        expect.soft(await misfits(page, within, { words: true }), `${screen}, at ${width}px, a root of ${root}`).toEqual([]);
      }
      await page.evaluate(() => (document.documentElement.style.fontSize = ""));
    };
    /** The words of a sentence around its amounts. */
    const around = (key: string) => say(key).split(/\{\w+\}/);

    for (const [said, key] of [[2, "anna.cost.ahead"], [14, "anna.cost.aheadMemory"]] as const) {
      const convo = await conversationWith(page, SEVEN.slice(0, said));
      await open(page, `/chat/${convo.id}`);
      for (const words of around(key)) await expect(line(page)).toContainText(words);
      await holds(key, "[data-status-row]");
    }
    await page.getByRole("button", { name: say("chat.header.memorySettingsAriaLabel") }).click();
    for (const words of around("anna.cost.panel")) await expect(page.locator("aside:has(textarea) [data-cost]")).toContainText(words);
    await holds("the panel", "aside:has(textarea) div:has(> [data-cost])");
    await open(page, "/characters/new");
    await expect(page.locator("[data-cost]")).toContainText(around("anna.cost.one")[0]);
    await holds("a new card", "div:has(> [data-cost])");
    await open(page, "/settings");
    const [before] = around("settings.autoMemoryHint.after@anna");
    await expect(page.locator("label", { hasText: before })).not.toContainText("…");
    await holds("the settings", "section:has(input[type=checkbox])");
  });
}
