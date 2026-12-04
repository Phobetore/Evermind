import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { addModel, conversationWithReply, inLocale, misfits, MOCK, noSidewaysScroll, replyEnds, rootAt, t } from "./fixtures";

/**
 * A model that spends the whole of a ceiling typed by hand thinking, as DeepSeek did under 400 and
 * 600 tokens (see scripts/mock_llm.py, MOCK_REASONS_UNDER_<n>): the note says why trying again
 * fails, and offers in one touch what works, letting Evermind set the ceiling. A message left without
 * its reply keeps a mark while another follows it.
 */

test.use({ viewport: { width: 390, height: 844 } });

/** A conversation with one exchange in it, answered from now on by an AI of its own whose ceiling is
 *  `tokens` typed by hand, and whose model thinks through any ceiling of 600 or less. */
async function underCeiling(request: APIRequestContext, tokens = 400) {
  const convo = await conversationWithReply(request);
  const ai = await addModel(request, {
    base_url: MOCK, model: `thought-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    changes: { reply_cap: { mode: "fixed", tokens } },
  });
  await request.patch(`${API}/api/conversations/${convo.id}`, {
    data: { model_id: ai.id, author_note: "MOCK_REASONS_UNDER_600" },
  });
  return { convo, ai };
}

async function send(page: Page, id: string, words: string) {
  await page.locator("textarea").first().fill(words);
  const ends = replyEnds(page, id);
  await page.locator('button[title="Send"]').click();
  await ends;
}

const lift = (page: Page) => page.getByRole("button", { name: t("chat.unreplied.letEvermindRetry") });
const retry = (page: Page) => page.getByRole("button", { name: "Retry", exact: true });

test("under a ceiling typed by hand, a reply that only thought says why, and one touch lets Evermind set it and answers", async ({ page, request }) => {
  const { convo, ai } = await underCeiling(request);
  await page.goto(`/#/chat/${convo.id}`);
  await send(page, convo.id, "What now?");

  const said = page.getByRole("alert");
  await expect(said).toHaveText(t("chat.unreplied.thoughtFixed", { tokens: "400" }));
  await expect(lift(page)).toBeVisible();
  await expect(retry(page)).toBeVisible();
  await noSidewaysScroll(page);

  // Retry alone asks under the same ceiling, and fails the same way.
  let ends = replyEnds(page, convo.id);
  await retry(page).click();
  await ends;
  await expect(said).toHaveText(t("chat.unreplied.thoughtFixed", { tokens: "400" }));

  ends = replyEnds(page, convo.id);
  await lift(page).click();
  await ends;
  await expect(said).toHaveCount(0);
  const read = await (await request.get(`${API}/api/conversations/${convo.id}`)).json();
  expect(read.messages.at(-1).role).toBe("assistant");

  // Its own page says the ceiling is Evermind's now.
  await page.goto(`/#/settings/ai/${ai.id}`);
  await page.getByText("Advanced", { exact: true }).click();
  await expect(page.getByRole("group", { name: "Reply ceiling" }).getByRole("button", { name: t("ai.page.capAuto") }))
    .toHaveAttribute("aria-pressed", "true");
});

test("a ceiling that stays when it is lifted says why, and asks for nothing", async ({ page, request }) => {
  const { convo } = await underCeiling(request);
  await page.goto(`/#/chat/${convo.id}`);
  await send(page, convo.id, "What now?");
  await expect(lift(page)).toBeVisible();

  let asked = 0;
  page.on("request", (sent) => {
    if (sent.method() === "POST" && sent.url().endsWith("/api/chat")) asked += 1;
  });
  await page.route("**/api/models/*", (route) => (route.request().method() === "PUT"
    ? route.fulfill({ status: 500, json: { error: "The ceiling stays.", kind: "internal" } })
    : route.fallback()));
  await lift(page).click();
  await expect(page.locator("[data-chat-toast]")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveText(t("chat.unreplied.thoughtFixed", { tokens: "400" }));
  expect(asked).toBe(0);
});

test("a reply that only thought under a ceiling Evermind set offers only Retry", async ({ page, request }) => {
  const { convo, ai } = await underCeiling(request);
  await page.goto(`/#/chat/${convo.id}`);
  await send(page, convo.id, "What now?");
  await expect(lift(page)).toBeVisible();

  // Lifted since, elsewhere: the note no longer speaks of a ceiling.
  expect((await request.put(`${API}/api/models/${ai.id}`, { data: { reply_cap: { mode: "auto" } } })).ok()).toBe(true);
  await page.reload();
  await expect(page.getByRole("alert")).toHaveText(t("chat.unreplied.thought"));
  await expect(lift(page)).toHaveCount(0);
  await expect(retry(page)).toBeVisible();
});

test("a message left without its reply keeps a mark while another follows it, until a reply answers both", async ({ page, request }) => {
  const { convo } = await underCeiling(request);
  await page.goto(`/#/chat/${convo.id}`);
  await send(page, convo.id, "First words.");
  await send(page, convo.id, "Second words.");

  const first = page.locator("[data-message-id]").filter({ hasText: "First words." });
  const second = page.locator("[data-message-id]").filter({ hasText: "Second words." });
  await expect(first.locator("[data-unanswered-mark]")).toHaveText(t("chat.unreplied.mark"));
  // The newest has the note under the story instead.
  await expect(second.locator("[data-unanswered-mark]")).toHaveCount(0);
  await expect(page.getByRole("alert")).toBeVisible();
  await noSidewaysScroll(page);

  const ends = replyEnds(page, convo.id);
  await lift(page).click();
  await ends;
  await expect(page.locator("[data-unanswered-mark]")).toHaveCount(0);
  await page.reload();
  await expect(page.locator("[data-message-id]").last()).toBeVisible();
  await expect(page.locator("[data-unanswered-mark]")).toHaveCount(0);
});

test("a reply its thinking cut under a ceiling typed by hand offers to let Evermind set it and write it again", async ({ page, request }) => {
  const { convo, ai } = await underCeiling(request, 1024);
  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { author_note: "MOCK_THINKS MOCK_HITS_CEILING" } });
  await page.goto(`/#/chat/${convo.id}`);
  await send(page, convo.id, "What now?");

  const reply = page.locator("[data-message-id]").last();
  await expect(reply.locator("[data-ceiling]")).toContainText("1,024 tokens");
  const again = reply.getByRole("button", { name: t("chat.unreplied.letEvermindRetry") });
  await expect(again).toBeVisible();
  await expect(reply.getByRole("button", { name: "Let Evermind set it", exact: true })).toHaveCount(0);
  await noSidewaysScroll(page);

  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { author_note: "" } });
  await page.waitForLoadState("networkidle");
  const ends = replyEnds(page, convo.id);
  await again.click();
  await ends;
  await expect(reply).toContainText("2/2");
  await expect(reply.locator("[data-ceiling]")).toHaveCount(0);
  const ais = await (await request.get(`${API}/api/models`)).json();
  expect(ais.find((one: { id: string }) => one.id === ai.id).reply_cap.mode).toBe("auto");
});

/** The person's last message as the server would have it after `unanswered`. */
function lastUnanswered(page: Page, id: string, unanswered: Record<string, unknown>) {
  return page.route(`**/api/conversations/${id}`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const body = await response.json();
    body.messages.at(-1).meta.unanswered = unanswered;
    await route.fulfill({ response, json: body });
  });
}

test("a service on the Internet that does not answer says to check the connection, not that it is not running", async ({ page, request }) => {
  // A message of the person's left without its reply, which the server is then made to say it
  // could not reach.
  const { convo } = await underCeiling(request);
  await page.goto(`/#/chat/${convo.id}`);
  await send(page, convo.id, "Hello?");
  await expect(page.getByRole("alert")).toBeVisible();

  const failure = { kind: "unreachable", message: "https://api.example.com/v1" };
  await lastUnanswered(page, convo.id, { ...failure, local: false });
  await page.reload();
  await expect(page.getByRole("alert")).toContainText(t("chat.unreplied.hostedHint"));
  await expect(page.getByRole("alert")).not.toContainText(t("chat.modelSilent.hint"));

  // On this network, or not said: as before.
  for (const said of [{ ...failure, local: true }, failure]) {
    await page.unrouteAll();
    await lastUnanswered(page, convo.id, said);
    await page.reload();
    await expect(page.getByRole("alert")).toContainText(t("chat.modelSilent.hint"));
    await expect(page.getByRole("alert")).not.toContainText(t("chat.unreplied.hostedHint"));
  }
});

test("a reply that only thought, kept from before its ceiling was said, says what it always said", async ({ page, request }) => {
  const { convo } = await underCeiling(request);
  await page.goto(`/#/chat/${convo.id}`);
  await send(page, convo.id, "What now?");
  await expect(lift(page)).toBeVisible();

  await lastUnanswered(page, convo.id, { kind: "model_only_thought", message: "Only thought." });
  await page.reload();
  await expect(page.getByRole("alert")).toHaveText(t("errors.modelOnlyThought"));
  await expect(lift(page)).toHaveCount(0);
  await expect(retry(page)).toBeVisible();
});

test("while the AIs are read, a reply that only thought says its ceiling, and offers to lift it once they are", async ({ page, request }) => {
  const { convo } = await underCeiling(request);
  await page.goto(`/#/chat/${convo.id}`);
  await send(page, convo.id, "What now?");
  await expect(lift(page)).toBeVisible();

  let read!: () => void;
  const held = new Promise<void>((done) => { read = done; });
  await page.route((url) => url.pathname === "/api/models", async (route) => {
    if (route.request().method() === "GET") await held;
    await route.fallback();
  });
  await page.reload();
  const said = page.getByRole("alert");
  await expect(said).toHaveText(t("chat.unreplied.thoughtFixed", { tokens: "400" }));
  await expect(lift(page)).toHaveCount(0);

  read();
  await expect(lift(page)).toBeVisible();
  await expect(said).toHaveText(t("chat.unreplied.thoughtFixed", { tokens: "400" }));
});

// The note and its two buttons on a phone, in each language, at the largest text.
for (const locale of ["en", "fr", "de", "es"]) {
  test(`the note of a reply that only thought fits a phone, in ${locale}`, { tag: "@desktop" }, async ({ page, request }) => {
    const { convo } = await underCeiling(request);
    await page.goto(`/#/chat/${convo.id}`);
    await send(page, convo.id, "What now?");
    await inLocale(page, locale);
    for (const root of ["16px", "32px"]) {
      await page.addInitScript(rootAt, root);
      for (const size of [{ width: 390, height: 844 }, { width: 320, height: 640 }]) {
        await page.setViewportSize(size);
        await page.goto("about:blank");
        await page.goto(`/#/chat/${convo.id}`);
        expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe(root);
        const shown = page.getByRole("button", { name: t("chat.unreplied.letEvermindRetry", undefined, locale) });
        await expect(shown).toBeVisible();
        await shown.scrollIntoViewIfNeeded();
        expect(await misfits(page, ".chat-banner"), `${root} at ${size.width}`).toEqual([]);
      }
    }
  });
}
