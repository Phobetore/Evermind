import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { cheapestKey, estimateOf, estimateOfEntry, estimateOfSent, estimateText, readerOfAi } from "../src/lib/estimate";
import { per100 } from "../src/lib/money";
import { offeredWay } from "../src/lib/ways";
import type { Ai, Outlook, ProbeModel, Ways } from "../src/types";
import { MOCK_ROOT, chat, forgetServices, inLocale, makeCharacter, misfits, rootAt, stamp, t } from "./fixtures";

/**
 * What an AI really costs and how fast it answers, played against the mock model as OpenRouter
 * (its /many/ address): replies charged three times the price it lists, then that price typed; the
 * row of such an AI in its service's list; replies read again mostly from a cache; a speed test of a
 * model that thinks; and Spending after thirty cheap calls. Beside it, a price another service lists.
 */

const MANY = `${MOCK_ROOT}/many/api/v1`;
/** The testers' DeepSeek, at the price OpenRouter lists for it. */
const LISTED = { input: 0.051, output: 0.567 };
/** Each reply of these conversations: 10,000 tokens read and MOCK_SAYS_rain's 62 characters
 *  written, 20 tokens as the mock counts them, is 0.00052134 at the listed price; the service is
 *  made to charge three times that. */
const TRIPLE = "MOCK_READS_10000 MOCK_SAYS_rain MOCK_COSTS_1564";
/** The same, read again from a cache at a tenth of the price. */
const CACHE_LISTED = { ...LISTED, cache_read: 0.0051 };

test.beforeEach(({ request }) => forgetServices(request, "/many/"));
test.afterEach(({ request }) => forgetServices(request, "/many/"));

/** An AI on the mock's OpenRouter, at the price it lists; `model` may hold the mock's switches. */
async function openRouterAi(request: APIRequestContext, model: string, name: string, price: object = LISTED): Promise<Ai> {
  const made = await request.post(`${API}/api/models`, {
    data: {
      service: { provider: "openai-compatible", base_url: MANY, api_key: `sk-e2e-costs-${stamp()}`, family: "openrouter" },
      models: [{ model, name, read: { price } }],
    },
  });
  expect(made.ok()).toBe(true);
  return (await made.json()).models[0];
}

async function aiOf(request: APIRequestContext, id: string): Promise<Ai> {
  const ais = (await (await request.get(`${API}/api/models`)).json()) as Ai[];
  return ais.find((ai) => ai.id === id)!;
}

/** Once `calls` calls of this AI have their end written. A reply's turn can end before the end of its
 *  call is: on a busy machine the database holds that write back, and it is written a moment later. */
async function endsWritten(request: APIRequestContext, id: string, calls: number) {
  await expect.poll(async () => (await (await request.get(`${API}/api/spending/total?model=${id}`)).json()).calls, {
    message: "the ends of the calls written",
    timeout: 30_000,
  }).toBe(calls);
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
  await endsWritten(request, ai.id, 6);
  const paid = await aiOf(request, ai.id);
  expect(paid.price.paid).toEqual({ ratio: 3, n: 6, read: 3, written: 3 });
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

  // In the conversation's sheet of the ways, three times what the listed price makes of what
  // Balanced, the way it plays, would send of it now.
  const { current } = (await (await request.get(`${API}/api/conversations/${convo.id}/outlook?only=current`)).json()) as Outlook;
  const charged = estimateOfSent(readerOfAi(paid), current.way, current.used_tokens);
  const listed = estimateOfSent({ ...readerOfAi(paid), paid: null }, current.way, current.used_tokens);
  if (charged.kind !== "amount" || listed.kind !== "amount") throw new Error("no amount");
  expect(charged.per100 / listed.per100).toBeCloseTo(3, 10);
  await page.goto(`/#/chat/${convo.id}`);
  await page.locator("[data-status-row]").getByRole("button", { name: /^Way to play:/ }).click();
  const sheet = page.getByRole("dialog", { name: "Way to play" });
  await expect(sheet.getByRole("list").getByRole("button", { name: /^Balanced/ }).locator("[data-estimate]"))
    .toHaveText(t("money.estimate", { amount: per100(charged.per100, "en") }));

  // The price they were really charged, typed on its page: they cost that price, and nothing more
  // is said, nor multiplied.
  expect((await request.put(`${API}/api/models/${ai.id}`, { data: { price_own_in: 0.153, price_own_out: 1.701 } })).ok()).toBe(true);
  expect((await aiOf(request, ai.id)).price.paid).toEqual({ ratio: 1, n: 6, read: 1, written: 1 });
  await openPage(page, ai.id);
  await expect(page.locator("header [data-estimate]")).toBeVisible();
  await expect(page.locator("[data-paid]")).toHaveCount(0);
});

/** The mock's OpenRouter list, as the server relays it to the page. */
async function relayed(request: APIRequestContext): Promise<ProbeModel[]> {
  const read = await request.post(`${API}/api/connections/probe`, {
    data: { provider: "openai-compatible", base_url: MANY, api_key: "sk-e2e-any", family: "openrouter" },
  });
  return (await read.json()).models;
}

test("a row of a service's list already among the ais is that ai: what it was charged, and its place under Cheapest", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const all = await relayed(request);
  // Ardoise Flash 7B, added as the page adds it from its row: 0.10 read and 0.15 written the
  // million, which make 0.001003 of a reply here; the service charges three times that.
  const flash = all.find((row) => row.id === "ardoise/ardoise-flash-7b")!;
  const made = await request.post(`${API}/api/models`, {
    data: {
      service: { provider: "openai-compatible", base_url: MANY, api_key: `sk-e2e-costs-${stamp()}`, family: "openrouter" },
      models: [{ model: flash.id, read: flash }],
    },
  });
  expect(made.ok()).toBe(true);
  const ai = (await made.json()).models[0] as Ai;
  const convo = await conversationOn(request, ai, "MOCK_READS_10000 MOCK_SAYS_rain MOCK_COSTS_3009");
  for (let n = 0; n < 6; n++) await chat(request, { conversation_id: convo.id, mode: "send", content: `Turn ${n}.` });
  await endsWritten(request, ai.id, 6);
  const paid = await aiOf(request, ai.id);
  expect(paid.price.paid).toEqual({ ratio: 3, n: 6, read: 3, written: 3 });

  // The page's own order under Cheapest (lib/ai.ts, sortRows): what 100 messages cost, the row read
  // as that AI, then what it reads, then the service's order. Then at its price alone, the AI's
  // ratio left out: its place moves with what it was charged.
  const way = offeredWay((await (await request.get(`${API}/api/ways`)).json()) as Ways);
  const reads = (row: ProbeModel) => row.context.served ?? row.context.configured ?? row.context.max ?? -Infinity;
  const placeOf = (as: Ai) => {
    const weight = (row: ProbeModel) => cheapestKey(row, "openrouter", way, row.id === flash.id ? as : null) ?? Infinity;
    return [...all].sort((a, b) => weight(a) - weight(b) || reads(b) - reads(a)).findIndex((row) => row.id === flash.id);
  };
  const at = placeOf(paid);
  expect(at).not.toBe(placeOf({ ...paid, price: { ...paid.price, paid: null } }));

  await page.goto("/#/settings");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  const box = page.getByRole("dialog", { name: "Add an AI" });
  await box.getByRole("button", { name: /see its other models/ }).filter({ hasText: "/many/" }).click();
  await expect(box.getByText(/^List read/)).toBeVisible();
  await box.getByRole("combobox").selectOption({ label: "Cheapest" });
  // Drawn a slice at a time: down to its place.
  const rows = box.getByRole("checkbox");
  await expect(rows.first()).toBeVisible();
  while (await rows.count() <= at) {
    const drawn = await rows.count();
    await rows.last().scrollIntoViewIfNeeded();
    await expect.poll(() => rows.count()).toBeGreaterThan(drawn);
  }
  const line = box.locator("li").nth(at);
  await expect(line).toContainText(flash.id);
  // Under it, what the AI's own line says: its estimate tripled, and why.
  await expect(line.locator("[data-paid]")).toHaveText(t("ai.paidMore", { count: 6, ratio: 3, service: `⁨${paid.service.name}⁩` }));
  await expect(line.locator("[data-estimate]")).toHaveText(estimateText(estimateOf(readerOfAi(paid), way), "en", (key, vars) => t(key, vars)));
});

test("replies read again mostly from the service's cache bring the estimate down, and the sentence says why", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const ai = await openRouterAi(request, `deepseek/flash-${stamp()}`, "Flash Cached", CACHE_LISTED);
  const way = offeredWay((await (await request.get(`${API}/api/ways`)).json()) as Ways);
  const said = (as: Ai) => estimateText(estimateOf(readerOfAi(as), way), "en", (key, vars) => t(key, vars));
  const costOf = (as: Ai) => {
    const estimate = estimateOf(readerOfAi(as), way);
    if (estimate.kind !== "amount") throw new Error(estimate.kind);
    return estimate.per100;
  };
  const inMyAis = page.locator(`main a[href="#/settings/ai/${ai.id}"]`);

  // Its service says what it read, and nothing of a cache: what the price makes of it, and no word.
  const convo = await conversationOn(request, ai, "MOCK_READS_10000 MOCK_SAYS_rain");
  await chat(request, { conversation_id: convo.id, mode: "send", content: "First turn." });
  const silent = await aiOf(request, ai.id);
  expect(silent.reply_cached).toEqual({ short: null, medium: null, long: null });
  expect(silent.cache_silent).toEqual({ short: false, medium: true, long: false });
  expect(silent.price.read_cache).toBe(0.0051);
  await openPage(page, ai.id);
  await expect(page.locator("header [data-estimate]")).toHaveText(said(silent));
  await expect(page.locator("[data-cached]")).toHaveCount(0);
  await page.goto("/#/settings");
  await expect(inMyAis.locator("[data-estimate]")).toHaveText(said(silent));
  await expect(inMyAis.locator("[data-cached]")).toHaveCount(0);

  // Four fifths of it from the cache, at a tenth of the price: what is read of this story costs 28 %
  // of what it did, the writing as much. My AIs prices a long one, of which a cache holds the card
  // alone: that comes down a little.
  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { author_note: "MOCK_READS_10000 MOCK_SAYS_rain MOCK_CACHES_80" } });
  await chat(request, { conversation_id: convo.id, mode: "send", content: "Second turn." });
  const cached = await aiOf(request, ai.id);
  expect(cached.reply_cached).toEqual({ short: null, medium: 0.8, long: null });
  expect(cached.cache_silent).toEqual({ short: false, medium: false, long: false });
  expect(cached.reply_tokens).toEqual(silent.reply_tokens);
  const { current } = (await (await request.get(`${API}/api/conversations/${convo.id}/outlook`)).json()) as Outlook;
  expect(current.messages_included).toBe(current.messages_total);
  const hereOf = (as: Ai) => {
    const estimate = estimateOfEntry(readerOfAi(as), way, current);
    if (estimate.kind !== "amount") throw new Error(estimate.kind);
    return estimate.per100;
  };
  const written = cached.reply_tokens.medium! * LISTED.output;
  expect(hereOf(silent)).toBeCloseTo((current.used_tokens * LISTED.input + written) / 10_000, 8);
  expect(hereOf(cached)).toBeCloseTo((current.used_tokens * 0.28 * LISTED.input + written) / 10_000, 8);
  expect(costOf(cached) / costOf(silent)).toBeGreaterThan(0.8);
  expect(costOf(cached) / costOf(silent)).toBeLessThan(0.95);
  expect(said(cached)).not.toBe(said(silent));
  const sentence = t("ai.cachedLess.medium", { percent: 80 });
  await openPage(page, ai.id);
  await expect(page.locator("header [data-cached]")).toHaveText(sentence);
  await expect(page.locator("header [data-estimate]")).toHaveText(said(cached));
  // Charged nothing its price does not make: no word of that.
  await expect(page.locator("[data-paid]")).toHaveCount(0);
  await page.goto("/#/settings");
  await expect(inMyAis.locator("[data-cached]")).toHaveText(sentence);
  await expect(inMyAis.locator("[data-estimate]")).toHaveText(said(cached));
});

test("the price another service lists is not said to be OpenRouter's", async ({ page, request }) => {
  const base_url = `${MOCK_ROOT}/priced/v1`;
  await forgetServices(request, "/priced/");
  try {
    const made = await request.post(`${API}/api/models`, {
      data: { service: { provider: "openai-compatible", base_url, api_key: `sk-e2e-costs-${stamp()}` }, models: [{ model: "evermind-demo", read: { price: LISTED } }] },
    });
    expect(made.ok()).toBe(true);
    const ai = (await made.json()).models[0] as Ai;
    expect(ai.service.family).not.toBe("openrouter");
    await page.setViewportSize({ width: 390, height: 844 });
    await openPage(page, ai.id);
    await expect(page.getByText(t("ai.page.priceKnown", { input: "0.051", output: "0.567" }))).toBeVisible();
    await expect(page.getByText(t("ai.listedByOpenRouter"))).toHaveCount(0);
  } finally {
    await forgetServices(request, "/priced/");
  }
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
  await endsWritten(request, ai.id, 30);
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

test("the page of an ai and its line in My AIs hold at 320 px and a 32 px root, in every language", async ({ page, request }) => {
  const ai = await openRouterAi(request, `deepseek/flash-${stamp()}`, "Flash Narrow", CACHE_LISTED);
  // Its 10,000 read, 8,000 of them from the cache, and its 20 written are 0.00015414 as listed:
  // charged three times that, both sentences are under its line.
  const convo = await conversationOn(request, ai, "MOCK_READS_10000 MOCK_SAYS_rain MOCK_CACHES_80 MOCK_COSTS_462");
  for (let n = 0; n < 5; n++) await chat(request, { conversation_id: convo.id, mode: "send", content: `Turn ${n}.` });
  await page.addInitScript(rootAt, "32px");
  for (const [width, height] of [[390, 844], [320, 640]] as const) {
    await page.setViewportSize({ width, height });
    for (const locale of ["en", "fr", "de", "es"]) {
      await inLocale(page, locale);
      await page.goto("about:blank");
      await openPage(page, ai.id);
      await expect(page.locator("header [data-paid]")).toBeVisible();
      await expect(page.locator("header [data-cached]")).toHaveText(t("ai.cachedLess.medium", { percent: 80 }, locale));
      await expect(page.locator("[data-in-play]")).toBeVisible();
      await page.getByRole("button", { name: t("ai.page.benchmark", undefined, locale) }).click();
      await expect(page.locator("[data-bench]")).toContainText(t("ai.benchmarkResult", { first: "", rate: "" }, locale).split(" ")[0]);
      expect(await misfits(page), `${locale} at ${width}`).toEqual([]);
      expect(await misfits(page, "header [data-cached]", { words: true }), `${locale} at ${width}`).toEqual([]);
      await page.goto("/#/settings");
      const line = page.locator(`main a[href="#/settings/ai/${ai.id}"]`);
      await expect(line.locator("[data-cached]")).toHaveText(t("ai.cachedLess.medium", { percent: 80 }, locale));
      expect(await misfits(page), `My AIs, ${locale} at ${width}`).toEqual([]);
      expect(await misfits(page, "main [data-cached]", { words: true }), `My AIs, ${locale} at ${width}`).toEqual([]);
    }
  }
});
