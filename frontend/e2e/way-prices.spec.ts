import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { estimateOfSent, estimateText, pages, readerOfAi } from "../src/lib/estimate";
import type { Ai, Outlook } from "../src/types";
import { addModel, chat, inLocale, makeConversation, misfits, MOCK, rootAt, stamp, t, waysAsStarted } from "./fixtures";

/**
 * What the ways cost, said where they are chosen: in a conversation's sheet, what each would send
 * of that story now; in Settings and on a way's page, what 100 messages of a story cost, said of
 * which story, and up to what for the way that rereads all of it. Priced as the testers' DeepSeek:
 * 0.051 read and 0.567 written the million, a million tokens read at once.
 */

test.beforeEach(async ({ request }) => waysAsStarted(request));
test.afterEach(async ({ request }) => waysAsStarted(request));

const DEEPSEEK = { price_own_in: 0.051, price_own_out: 0.567, context_own: 1_048_576 };
const said = (key: string, vars?: Record<string, string | number>) => t(key, vars);

const sheetOf = (page: Page) => page.getByRole("dialog", { name: "Way to play" });
const rowOf = (page: Page, name: string) => sheetOf(page).getByRole("list").getByRole("button", { name: new RegExp(`^${name}`) });

async function openSheet(page: Page) {
  await page.locator("[data-way-chip]").click();
  await expect(sheetOf(page).getByRole("listitem")).toHaveCount(4);
}

async function aiOf(request: APIRequestContext, id: string): Promise<Ai> {
  return ((await (await request.get(`${API}/api/models`)).json()) as Ai[]).find((ai) => ai.id === id)!;
}

/** The AI the server falls back on in these tests, made the default again. */
async function defaultBack(request: APIRequestContext) {
  const e2e = ((await (await request.get(`${API}/api/models`)).json()) as Ai[]).find((ai) => ai.name === "e2e");
  if (e2e) await request.put(`${API}/api/models/${e2e.id}`, { data: { is_default: true } });
}

/** Each row of the sheet says what the server counts its way would send now, at the AI's price. */
async function rowsPriceWhatIsSent(page: Page, request: APIRequestContext, convoId: string, aiId: string) {
  const ai = await aiOf(request, aiId);
  const outlook = (await (await request.get(`${API}/api/conversations/${convoId}/outlook`)).json()) as Outlook;
  for (const entry of outlook.ways) {
    // The way it plays is counted as it plays it.
    const shown = entry.way.id === outlook.current.way.id ? outlook.current : entry;
    const name = t(`ways.names.${entry.way.id}`);
    await expect(rowOf(page, name).locator("[data-estimate]"))
      .toHaveText(estimateText(estimateOfSent(readerOfAi(ai), shown.way, shown.used_tokens), "en", said));
  }
  return outlook;
}

test("in a conversation's sheet a way costs what it would send of the story now, two that reread all of it alike", async ({ page, request }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const ai = await addModel(request, { base_url: MOCK, model: `way-prices-${stamp()}`, name: `Seek ${stamp().slice(-4)}`, changes: DEEPSEEK });
  try {
    const convo = await makeConversation(request);
    await request.patch(`${API}/api/conversations/${convo.id}`, { data: { model_id: ai.id } });

    // Its greeting alone: every way rereads it, Immersive and Maximum send it alike.
    await page.goto(`/#/chat/${convo.id}`);
    await openSheet(page);
    const first = await rowsPriceWhatIsSent(page, request, convo.id, ai.id);
    const immersive = rowOf(page, "Immersive").locator("[data-estimate]");
    await expect(rowOf(page, "Maximum").locator("[data-estimate]")).toHaveText((await immersive.textContent())!);
    await expect(sheetOf(page)).toContainText(t("ways.card.priceNow"));
    await expect(sheetOf(page)).not.toContainText(t("ways.card.reference"));
    // Nothing played yet: the length of a reply is assumed, and said to be.
    await expect(sheetOf(page)).toContainText(t("ways.card.guessedLength"));
    await sheetOf(page).getByRole("button", { name: "Close" }).click();

    // Five long exchanges: the story grows, and so does what each way sends of it.
    const long = "The rain kept on over the harbour and nobody spoke of the ship. ".repeat(30);
    for (let turn = 0; turn < 5; turn++) await chat(request, { conversation_id: convo.id, mode: "send", content: `${turn}. ${long}` });
    await page.reload();
    await openSheet(page);
    const later = await rowsPriceWhatIsSent(page, request, convo.id, ai.id);
    const sentBy = (outlook: Outlook, id: string) => outlook.ways.find((entry) => entry.way.id === id)!.used_tokens;
    expect(sentBy(later, "balanced")).toBeGreaterThan(sentBy(first, "balanced"));
    // Both reread all eleven messages: the same price.
    for (const name of ["Immersive", "Maximum"]) await expect(rowOf(page, name)).toContainText("Rereads 11 of the 11 messages");
    await expect(rowOf(page, "Maximum").locator("[data-estimate]")).toHaveText((await immersive.textContent())!);
    await expect(sheetOf(page)).not.toContainText("at least");
    await expect(sheetOf(page)).not.toContainText("up to");
  } finally {
    await request.delete(`${API}/api/models/${ai.id}`);
  }
});

test("settings says what maximum costs at most, and a way's page the story its price is of", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const ai = await addModel(request, {
    base_url: MOCK, model: `way-prices-${stamp()}`, name: `Seek ${stamp().slice(-4)}`, changes: { ...DEEPSEEK, is_default: true },
  });
  try {
    await page.goto("/#/settings");
    const line = (id: string) => page.locator(`main a[href="#/settings/way/${id}"]`);
    await expect(line("maximum")).toContainText(/up to \$[\d.]+ per 100 messages/);
    await expect(line("maximum")).not.toContainText("at least");
    for (const id of ["light", "balanced", "immersive"]) await expect(line(id)).toContainText(/≈ \$[\d.]+ per 100 messages/);
    // Each price says of what story it is: all it reads for Maximum, the messages each other rereads.
    await expect(line("maximum")).toContainText(t("ways.card.referenceAll", { count: pages(1_048_576).toLocaleString("en") }));
    for (const [id, count] of [["light", 16], ["balanced", 24], ["immersive", 60]] as const) {
      await expect(line(id)).toContainText(t("ways.card.referenceSome", { count: count.toLocaleString("en") }));
    }

    // Maximum: of a story that fills all the AI reads at once, in its pages.
    await page.goto("/#/settings/way/maximum");
    await expect(page.getByLabel("With", { exact: true })).toHaveValue(ai.id);
    await expect(page.locator("main")).toContainText(t("ways.card.referenceAll", { count: pages(1_048_576).toLocaleString("en") }));
    await expect(page.locator("main")).toContainText(t("ways.card.guessedLength"));
    await expect(page.locator("main")).not.toContainText(t("ways.card.reference"));

    // Balanced: of a story of the 24 messages it rereads.
    await page.goto("/#/settings/way/balanced");
    await expect(page.locator("main")).toContainText(t("ways.card.referenceSome", { count: (24).toLocaleString("en") }));
    await expect(page.locator("main")).toContainText(/≈ \$[\d.]+ per 100 messages/);
  } finally {
    await request.delete(`${API}/api/models/${ai.id}`);
    await defaultBack(request);
  }
});

test("the prices of the ways fit a small phone at a very large text size, in every language", async ({ page, request }) => {
  test.setTimeout(120_000);
  const ai = await addModel(request, { base_url: MOCK, model: `way-prices-${stamp()}`, name: `Seek ${stamp().slice(-4)}`, changes: DEEPSEEK });
  try {
    const convo = await makeConversation(request);
    await request.patch(`${API}/api/conversations/${convo.id}`, { data: { model_id: ai.id } });
    // The default once the conversation is made: making its card makes the tests' own AI the default.
    await request.put(`${API}/api/models/${ai.id}`, { data: { is_default: true } });
    await page.addInitScript(rootAt, "32px");
    await page.setViewportSize({ width: 320, height: 640 });
    for (const locale of ["en", "fr", "de", "es"]) {
      await inLocale(page, locale);
      await page.goto("about:blank");
      await page.goto(`/#/chat/${convo.id}`);
      await page.locator("[data-way-chip]").click();
      const sheet = page.getByRole("dialog", { name: t("ways.sheet.title", undefined, locale) });
      await expect(sheet.getByRole("listitem")).toHaveCount(4);
      await expect(sheet).toContainText(t("ways.card.priceNow", undefined, locale));
      expect(await misfits(page), `the sheet in ${locale}`).toEqual([]);

      await page.goto("/#/settings");
      await expect(page.locator('main a[href="#/settings/way/maximum"]')).toContainText(t("money.upTo", { amount: "" }, locale).trim().split(" ")[0]);
      await expect(page.locator('main a[href="#/settings/way/maximum"]'))
        .toContainText(t("ways.card.referenceAll", { count: pages(1_048_576).toLocaleString(locale) }, locale));
      await expect(page.locator('main a[href="#/settings/way/immersive"]')).toContainText(t("ways.card.referenceSome", { count: (60).toLocaleString(locale) }, locale));
      expect(await misfits(page), `settings in ${locale}`).toEqual([]);

      await page.goto("/#/settings/way/maximum");
      await expect(page.locator("main")).toContainText(t("ways.card.guessedLength", undefined, locale));
      expect(await misfits(page), `maximum's page in ${locale}`).toEqual([]);
    }
  } finally {
    await request.delete(`${API}/api/models/${ai.id}`);
    await defaultBack(request);
  }
});
