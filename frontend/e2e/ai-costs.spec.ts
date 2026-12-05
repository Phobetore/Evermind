import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { estimateOf, readerOfAi } from "../src/lib/estimate";
import { per100 } from "../src/lib/money";
import type { Ai, Ways } from "../src/types";
import { MOCK_ROOT, chat, forgetServices, inLocale, makeCharacter, misfits, rootAt, stamp, t } from "./fixtures";

/**
 * What an AI really costs and how fast it answers, played against the mock model as OpenRouter
 * (its /many/ address): replies charged three times the price it lists, a speed test of a model
 * that thinks, and Spending after thirty cheap calls.
 */

const MANY = `${MOCK_ROOT}/many/api/v1`;
/** The testers' DeepSeek, at the price OpenRouter lists for it. */
const LISTED = { input: 0.051, output: 0.567 };
/** Each reply of these conversations: 10,000 tokens read and MOCK_SAYS_rain's 62 characters
 *  written, 20 tokens as the mock counts them, is 0.00052134 at the listed price; the service is
 *  made to charge three times that. */
const TRIPLE = "MOCK_READS_10000 MOCK_SAYS_rain MOCK_COSTS_1564";

test.beforeEach(({ request }) => forgetServices(request, "/many/"));
test.afterEach(({ request }) => forgetServices(request, "/many/"));

/** An AI on the mock's OpenRouter, at the price it lists; `model` may hold the mock's switches. */
async function openRouterAi(request: APIRequestContext, model: string, name: string): Promise<Ai> {
  const made = await request.post(`${API}/api/models`, {
    data: {
      service: { provider: "openai-compatible", base_url: MANY, api_key: `sk-e2e-costs-${stamp()}`, family: "openrouter" },
      models: [{ model, name, read: { price: LISTED } }],
    },
  });
  expect(made.ok()).toBe(true);
  return (await made.json()).models[0];
}

async function aiOf(request: APIRequestContext, id: string): Promise<Ai> {
  const ais = (await (await request.get(`${API}/api/models`)).json()) as Ai[];
  return ais.find((ai) => ai.id === id)!;
}

/** A conversation answered by this AI under Balanced, whose replies the mock answers as `said`. */
async function conversationOn(request: APIRequestContext, ai: Ai, said: string) {
  const card = await makeCharacter(request);
  const convo = await (await request.post(`${API}/api/conversations`, { data: { character_id: card.id, model_id: ai.id } })).json();
  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { author_note: said, play_style: "balanced" } });
  return convo;
}

/** The page of an AI, once its own read on opening has come back; loaded again when it is the
 *  page already shown, which a move to the same address would not do. */
async function openPage(page: Page, id: string) {
  const read = page.waitForResponse((r) => r.url().endsWith(`/api/models/${id}/refresh`));
  const address = `/#/settings/ai/${id}`;
  if (page.url().endsWith(address)) await page.reload();
  else await page.goto(address);
  await read;
}

test("replies charged three times the price say so, and every estimate follows", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const ai = await openRouterAi(request, `deepseek/flash-${stamp()}`, "Flash Paid");
  const convo = await conversationOn(request, ai, TRIPLE);

  // Before any reply: the price OpenRouter lists, said as one.
  await openPage(page, ai.id);
  await expect(page.getByText(t("ai.listedByOpenRouter"))).toBeVisible();
  await expect(page.locator("[data-paid]")).toHaveCount(0);

  for (let n = 0; n < 6; n++) await chat(request, { conversation_id: convo.id, mode: "send", content: `Turn ${n}.` });
  const paid = await aiOf(request, ai.id);
  expect(paid.price.paid).toEqual({ ratio: 3, n: 6 });
  const sentence = t("ai.paidMore", { count: 6, ratio: 3, service: `⁨${paid.service.name}⁩` });

  await openPage(page, ai.id);
  await expect(page.locator("header [data-paid]")).toHaveText(sentence);
  await expect(page.getByText(t("ai.listedByOpenRouter"))).toHaveCount(0);
  // What its six replies took in play, above the test.
  expect(paid.speed?.n).toBe(6);
  await expect(page.locator("[data-in-play]")).toHaveText(t("ai.inPlay", { seconds: paid.speed!.seconds, count: 6 }));

  // Under its line in My AIs.
  await page.goto("/#/settings");
  await expect(page.locator(`main a[href="#/settings/ai/${ai.id}"]`)).toContainText(sentence);

  // In the conversation's sheet of the ways, three times what the listed price makes.
  const ways = (await (await request.get(`${API}/api/ways`)).json()) as Ways;
  const balanced = ways.ways.find((way) => way.id === "balanced")!;
  const charged = estimateOf(readerOfAi(paid), balanced);
  const listed = estimateOf({ ...readerOfAi(paid), paidRatio: null }, balanced);
  if (charged.kind !== "amount" || listed.kind !== "amount") throw new Error("no amount");
  expect(charged.per100 / listed.per100).toBeCloseTo(3, 10);
  await page.goto(`/#/chat/${convo.id}`);
  await page.locator("[data-status-row]").getByRole("button", { name: /^Way to play:/ }).click();
  const sheet = page.getByRole("dialog", { name: "Way to play" });
  await expect(sheet.getByRole("list").getByRole("button", { name: /^Balanced/ }).locator("[data-estimate]"))
    .toHaveText(t("money.estimate", { amount: per100(charged.per100, "en") }));
});

test("a speed test of a model that thinks says its thinking, a rate that counts it, and what it cost", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  // It thinks twenty pieces, then writes twelve words, and costs 0.0003.
  const ai = await openRouterAi(request, `deepseek/flash-MOCK_THINKS_20-MOCK_SAYS_rain-MOCK_COSTS_300-${stamp()}`, "Flash Thinks");
  await openPage(page, ai.id);
  await expect(page.getByText(t("ai.benchmarkHint"))).toBeVisible();
  await expect(page.getByRole("button", { name: t("ai.page.benchmark") })).toHaveAccessibleDescription(t("ai.benchmarkHint"));

  const answered = page.waitForResponse((r) => r.url().endsWith(`/api/models/${ai.id}/benchmark`));
  await page.getByRole("button", { name: t("ai.page.benchmark") }).click();
  const got = await (await answered).json();
  // The mock thinks a word's time per piece before its first word: most of the wait is thinking.
  expect(got.thought_tokens).toBeGreaterThan(0);
  expect(got.thinking_seconds).toBeGreaterThan(0.5);
  expect(got.thinking_seconds).toBeLessThanOrEqual(got.first_token_seconds);
  // What it wrote, its thinking with it, over the time from its first thought: a rate a model
  // streaming a word every 50 ms can have, not hundreds a second.
  const rate = (got.tokens + got.thought_tokens) / (got.total_seconds - (got.first_token_seconds - got.thinking_seconds));
  expect(Math.abs(got.tokens_per_s - rate)).toBeLessThan(rate * 0.1);
  expect(got.cost).toBe(0.0003);

  const tenths = (value: number) => Math.round(value * 10) / 10;
  await expect(page.locator("[data-bench]")).toHaveText(
    `${t("ai.benchmarkThought", { first: tenths(got.first_token_seconds), thinking: tenths(got.thinking_seconds), rate: Math.round(got.tokens_per_s) })} ${t("ai.benchmarkCost", { amount: "$0.0003" })}`,
  );
  await expect(page.locator("[data-bench]")).not.toContainText("token");
});

test("thirty calls of a cheap model are each said, with none 'less than'", async ({ page, request }) => {
  await request.delete(`${API}/api/spending`);
  const ai = await openRouterAi(request, `deepseek/flash-${stamp()}`, "Flash Cheap");
  // Six conversations of five replies at 0.0004: 0.002 each, 0.012 in all.
  for (let c = 0; c < 6; c++) {
    const convo = await conversationOn(request, ai, "MOCK_SAYS_rain MOCK_COSTS_400");
    for (let n = 0; n < 5; n++) await chat(request, { conversation_id: convo.id, mode: "send", content: `Turn ${n}.` });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/spending");
  await expect(page.locator("[data-total]")).toHaveText("$0.012");
  for (const cut of ["By AI", "By character", "By conversation", "By use"]) {
    await page.getByRole("button", { name: cut }).click();
    await expect(page.locator("[data-cut-list]")).toBeVisible();
    await expect(page.locator("main")).not.toContainText("less than");
  }
  await page.getByRole("button", { name: "By conversation" }).click();
  await expect(page.locator("[data-cut-list]").getByRole("button").filter({ hasText: "$0.002" })).toHaveCount(6);
});

test("the page of an ai holds at 320 px and a 32 px root, in every language", async ({ page, request }) => {
  const ai = await openRouterAi(request, `deepseek/flash-${stamp()}`, "Flash Narrow");
  const convo = await conversationOn(request, ai, TRIPLE);
  for (let n = 0; n < 5; n++) await chat(request, { conversation_id: convo.id, mode: "send", content: `Turn ${n}.` });
  await page.addInitScript(rootAt, "32px");
  for (const [width, height] of [[390, 844], [320, 640]] as const) {
    await page.setViewportSize({ width, height });
    for (const locale of ["en", "fr", "de", "es"]) {
      await inLocale(page, locale);
      await page.goto("about:blank");
      await openPage(page, ai.id);
      await expect(page.locator("header [data-paid]")).toBeVisible();
      await expect(page.locator("[data-in-play]")).toBeVisible();
      await page.getByRole("button", { name: t("ai.page.benchmark", undefined, locale) }).click();
      await expect(page.locator("[data-bench]")).toContainText(t("ai.benchmarkResult", { first: "", rate: "" }, locale).split(" ")[0]);
      expect(await misfits(page), `${locale} at ${width}`).toEqual([]);
    }
  }
});
