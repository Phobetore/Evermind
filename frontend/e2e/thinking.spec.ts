import { expect, test, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { writing } from "./connection";
import { conversationWithReply, stopTurn } from "./fixtures";

/**
 * A model can take long over its first word, reasoning first as DeepSeek does, or reading a long
 * story: the reply's place says which, and for how long, and never that it is typing while nothing
 * is being written.
 */
test.setTimeout(90_000);

const box = (page: Page) => page.locator("textarea").first();
/** The reply's place while no word has come. */
const waits = (page: Page) => page.locator(".msg-body span.italic");
const send = async (page: Page, text: string) => {
  await box(page).fill(text);
  await page.locator('button[title="Send"]').click();
};
/** What the screen reader's line said, every time it changed. */
async function heard(page: Page) {
  await page.evaluate(() => {
    const said: string[] = [];
    (window as unknown as { __heard: string[] }).__heard = said;
    new MutationObserver(() => {
      const now = document.querySelector('[role="status"]')?.textContent ?? "";
      if (now && now !== said.at(-1)) said.push(now);
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  return () => page.evaluate(() => (window as unknown as { __heard: string[] }).__heard);
}

test("a model that thinks before it writes is said to think, with the seconds", async ({ page, request }) => {
  const convo = await conversationWithReply(request);
  // About ten seconds of reasoning before the first word.
  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { author_note: "MOCK_THINKS_200" } });
  await page.goto(`/#/chat/${convo.id}`);
  await expect(box(page)).toBeVisible();
  const told = await heard(page);

  await send(page, "Réfléchis.");

  await expect(waits(page)).toHaveText("Vane is thinking…");
  await expect(waits(page), "no seconds counted").toHaveText(/^Vane is thinking… [3-9] s$/, { timeout: 10_000 });
  await expect(page.getByText(/is typing/)).toHaveCount(0);

  // Another page, opened now, counts from the turn's start, not its own.
  const other = await page.context().newPage();
  await other.goto(`/#/chat/${convo.id}`);
  await expect(waits(other), "the page joined counted from zero")
    .toHaveText(/^Vane is thinking… ([4-9]|1\d) s$/, { timeout: 3_000 });
  await other.close();

  await expect(writing(page), "the words never came").toBeVisible({ timeout: 30_000 });
  await expect(waits(page)).toHaveCount(0);
  await stopTurn(request, convo.id);
  const said = await told();
  expect(said.filter((line) => line.includes("thinking")), "said once, without the count").toEqual(["Vane is thinking…"]);
});

test("a continuation that has added nothing yet says, under the reply, that the model thinks", async ({ page, request }) => {
  const convo = await conversationWithReply(request);
  const reply = (await (await request.get(`${API}/api/conversations/${convo.id}`)).json()).messages.at(-1);
  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { author_note: "MOCK_THINKS_200" } });
  await page.goto(`/#/chat/${convo.id}`);
  await expect(box(page)).toBeVisible();
  await page.waitForLoadState("networkidle");

  await page.getByRole("button", { name: "Continue the reply" }).click();

  // The reply stays on screen, and what it waits for is said under it, with the seconds.
  const said = page.locator(".msg-body").getByText(/^Vane is thinking…/);
  await expect(said).toBeVisible();
  await expect(said, "no seconds counted").toHaveText(/^Vane is thinking… [3-9] s$/, { timeout: 10_000 });
  await expect(page.getByText(reply.content.split("\n")[0].replaceAll("*", "").slice(0, 30), { exact: false }).first())
    .toBeVisible();
  // Once words are added, it no longer waits.
  await expect(said, "the words never came").toHaveCount(0, { timeout: 30_000 });
  await stopTurn(request, convo.id);
});

test("a model that writes its thinking into the reply is said to think, on screen and aloud", async ({ page, request }) => {
  const convo = await conversationWithReply(request);
  // Some seconds of <think>… in the reply itself, which the server passes on as words.
  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { author_note: "MOCK_INLINE_THOUGHTS_100" } });
  await page.goto(`/#/chat/${convo.id}`);
  await expect(box(page)).toBeVisible();
  const told = await heard(page);

  await send(page, "Réfléchis tout haut.");

  await expect(waits(page)).toHaveText(/^Vane is thinking…/);
  await expect(page.getByText("<think>")).toHaveCount(0);
  await expect(writing(page), "the words never came").toBeVisible({ timeout: 30_000 });
  await stopTurn(request, convo.id);
  const said = await told();
  expect(said.filter((line) => line.includes("thinking")), "a screen reader heard otherwise").toEqual(["Vane is thinking…"]);
});

test("a model slow over its first word, which does not think, is said to prepare its reply", async ({ page, request }) => {
  const convo = await conversationWithReply(request, { quiet: true });
  await page.goto(`/#/chat/${convo.id}`);
  await expect(box(page)).toBeVisible();

  await send(page, "Prends ton temps.");

  await expect(waits(page)).toHaveText("Vane is preparing a reply…");
  await expect(waits(page)).toHaveText(/^Vane is preparing a reply… [3-9] s$/, { timeout: 10_000 });
  await expect(page.getByText(/is typing|is thinking/)).toHaveCount(0);
  await expect(writing(page), "the words never came").toBeVisible({ timeout: 30_000 });
  await stopTurn(request, convo.id);
});
