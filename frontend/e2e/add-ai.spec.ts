import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { readFileSync } from "node:fs";
import path from "node:path";
import { CREDIT_LINES, KEY_PAGES } from "../src/components/ai/addFlow";
import { BUILT_IN } from "../src/engine";
import { cheapestKey } from "../src/lib/estimate";
import { offeredWay } from "../src/lib/ways";
import type { ProbeModel, WayFields, Ways } from "../src/types";
import {
  MOCK, MOCK_ROOT, addModel, forgetServices, inLocale, makeConversation, misfits, rootAt, routeServiceTo, t,
} from "./fixtures";

/**
 * Adding AIs from Settings. The chips name the real services' addresses: OpenRouter's is sent to
 * the mock server's, whose paths choose its answer (scripts/mock_llm.py): /many/ its list of 471
 * models in OpenRouter's shape, /slow/ the same late, /broken/ a failure, /empty/ no model, and
 * /locked/ a key refused but for one.
 */

const OPENROUTER = "https://openrouter.ai/api/v1";
const MANY = `${MOCK_ROOT}/many/api/v1`;
const LOCKED = `${MOCK_ROOT}/locked/api/v1`;
/** The mock's plain list: two bare ids, nothing said of their size or price. */
const PLAIN = `${MOCK_ROOT}/plain/v1`;

interface Row {
  id: string;
  name: string;
  context: { served: number | null; configured: number | null; max: number | null };
  price: { input: number | null; output: number | null; varies: boolean };
}

/** The list as the server relays it, read as the page reads it, saving nothing. */
async function relayed(request: APIRequestContext): Promise<Row[]> {
  const read = await request.post(`${API}/api/connections/probe`, {
    data: { provider: "openai-compatible", base_url: MANY, api_key: "sk-e2e-any", family: "openrouter" },
  });
  return (await read.json()).models;
}

/** A service with AIs on it, made as the page makes one. */
async function service(request: APIRequestContext, base_url: string, models: string[], api_key = "sk-e2e-bad") {
  const made = await request.post(`${API}/api/models`, {
    data: { service: { provider: "openai-compatible", base_url, api_key, family: "openrouter" }, models: models.map((model) => ({ model })) },
  });
  expect(made.ok()).toBe(true);
}

async function aisOn(request: APIRequestContext, fragment: string): Promise<{ id: string; model: string }[]> {
  const ais = await (await request.get(`${API}/api/models`)).json();
  return ais.filter((ai: { service: { base_url: string } }) => ai.service.base_url.includes(fragment));
}

const dialog = (page: Page) => page.getByRole("dialog", { name: "Add an AI" });

async function openAdd(page: Page) {
  await page.goto("/#/settings");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await expect(dialog(page)).toBeVisible();
}

async function chip(page: Page, label: string) {
  await dialog(page).getByRole("button", { name: label, exact: true }).click();
}

async function withKey(page: Page, key: string) {
  await dialog(page).getByPlaceholder("Paste the key here").fill(key);
  await dialog(page).getByRole("button", { name: "See the models" }).click();
}

async function otherAddress(page: Page, address: string) {
  await dialog(page).getByRole("button", { name: "Other address…" }).click();
  await dialog(page).getByLabel("Server address").fill(address);
  await dialog(page).getByRole("button", { name: "See the models" }).click();
}

const LOCAL_OLLAMA = "http://localhost:11434/v1";
const DOCKER_OLLAMA = "http://host.docker.internal:11434/v1";

/** The server as it answers in a container, where Ollama's own address is the container: the
 *  probe of LOCAL_OLLAMA fails as test_my_ais_api.py holds it, with the flag the suite's server
 *  never has; DOCKER_OLLAMA is read at the mock's server at home. The addresses asked, in order. */
async function answerAsInDocker(page: Page): Promise<string[]> {
  const asked: string[] = [];
  await page.route("**/api/connections/probe", async (route) => {
    const body = route.request().postDataJSON() as { base_url: string };
    asked.push(body.base_url);
    if (body.base_url === LOCAL_OLLAMA) {
      await route.fulfill({
        status: 502,
        contentType: "application/json",
        body: JSON.stringify({ error: LOCAL_OLLAMA, kind: "unreachable", params: { in_container: 1 } }),
      });
      return;
    }
    const base_url = body.base_url === DOCKER_OLLAMA ? `${MOCK_ROOT}/home-ollama/v1` : body.base_url;
    // On to a route set before this one, if any.
    await route.fallback({ postData: JSON.stringify({ ...body, base_url }) });
  });
  return asked;
}

/** Each place a text goes to the next line between two letters or digits, as an address cut in its
 *  port ("…:1143" then "4/v1") or its host's name; a break at a space or a mark is none of them. */
async function cutInsideWords(target: Locator): Promise<string[]> {
  return target.evaluate((element) => {
    const cuts: string[] = [];
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let line = "";
    let last: { char: string; top: number } | null = null;
    let spaced = false;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent ?? "";
      for (let i = 0; i < text.length; i++) {
        if (/\s/.test(text[i])) {
          spaced = true;
          continue;
        }
        const range = document.createRange();
        range.setStart(node, i);
        range.setEnd(node, i + 1);
        const box = range.getClientRects()[0];
        if (!box) continue;
        if (last && box.top > last.top + 1) {
          if (!spaced && /[\p{L}\p{N}]/u.test(last.char) && /[\p{L}\p{N}]/u.test(text[i])) cuts.push(`"${line}" then "${text[i]}"`);
          line = "";
        }
        line += (spaced && line ? " " : "") + text[i];
        last = { char: text[i], top: box.top };
        spaced = false;
      }
    }
    return cuts;
  });
}

/** The row of a model, by its id, which each row prints under its name. */
const row = (page: Page, id: string) => dialog(page).locator("li").filter({ has: page.getByText(id, { exact: true }) });

test.describe("adding AIs", () => {
  test("adding two models of one service asks the key once", async ({ page, request }) => {
    await forgetServices(request, "/many/");
    const [first, second] = await relayed(request);
    await routeServiceTo(page, OPENROUTER, MANY);

    await openAdd(page);
    await chip(page, "OpenRouter");
    await withKey(page, "sk-e2e-once");
    await row(page, first.id).getByRole("checkbox").check();
    await row(page, second.id).getByRole("checkbox").check();
    // A list that gives its prices says nothing of them, and asks none at the end.
    await expect(dialog(page).getByText(t("ai.add.noPrices", { service: "OpenRouter" }))).toHaveCount(0);
    await dialog(page).getByRole("button", { name: "Add 2 AIs" }).click();
    await expect(dialog(page).getByText("2 AIs added")).toBeVisible();
    await expect(dialog(page).getByRole("link", { name: t("ai.add.typePrice") })).toHaveCount(0);
    await dialog(page).getByRole("button", { name: "Back to settings" }).click();
    await expect(dialog(page)).toHaveCount(0);

    let keyAsked = false;
    page.on("request", (sent) => {
      if (sent.url().endsWith("/api/connections/probe") && (sent.postData() ?? "").includes("api_key")) keyAsked = true;
    });
    await page.getByRole("button", { name: "Add", exact: true }).click();
    const saved = dialog(page).getByRole("button", { name: /Already connected · 2 AIs in your list · see its other models/ })
      .filter({ hasText: "/many/" });
    // The end of the key, as the server gives it: with its own ellipsis, and only that one.
    await expect(saved).toContainText(" · …once");
    await saved.click();
    await expect(dialog(page).getByText(/^List read/)).toBeVisible();
    await expect(dialog(page).getByPlaceholder("Paste the key here")).toHaveCount(0);
    for (const { id } of [first, second]) {
      await expect(row(page, id).getByText("Already in your AIs")).toBeVisible();
      await expect(row(page, id).getByRole("checkbox")).toBeDisabled();
    }
    expect(keyAsked).toBe(false);
    expect(await aisOn(request, "/many/")).toHaveLength(2);
  });

  test("every model of a long list can be found, sorted, filtered and ticked on a phone, in a dialog that keeps its height, and is added once", async ({ page, request }) => {
    test.setTimeout(120_000);
    await forgetServices(request, "/many/");
    const rows = await relayed(request);
    expect(rows).toHaveLength(384);
    const last = rows[rows.length - 1];
    const eclair = rows.find((r) => r.name === "Eclair Mini")!;
    const free = rows.filter((r) => r.price.input === 0 && r.price.output === 0);
    // The page's own rule (lib/estimate.ts): 100 messages of the reference story under the way
    // offered, then what it reads. The free ones come first under any way; the two after them are
    // maximum's own, offered here: under balanced, the second would be another.
    const was = (await (await request.get(`${API}/api/ways`)).json() as Ways).default;
    const reads = (r: Row) => r.context.served ?? r.context.configured ?? r.context.max ?? -Infinity;
    const cheapestPricedUnder = (under: WayFields) => {
      const weight = (r: Row) => cheapestKey(r as ProbeModel, "openrouter", under) ?? Infinity;
      return [...rows].sort((a, b) => weight(a) - weight(b) || reads(b) - reads(a)).slice(free.length, free.length + 2);
    };
    expect((await request.put(`${API}/api/ways/default`, { data: { id: "maximum" } })).ok()).toBe(true);
    try {
      const cheapest = cheapestPricedUnder(offeredWay(await (await request.get(`${API}/api/ways`)).json() as Ways));
      expect(cheapest.map((r) => r.id)).not.toEqual(cheapestPricedUnder(BUILT_IN.balanced as WayFields).map((r) => r.id));
      await routeServiceTo(page, OPENROUTER, MANY);
      let adds = 0;
      page.on("request", (sent) => {
        if (sent.method() === "POST" && new URL(sent.url()).pathname === "/api/models") adds += 1;
      });

      await openAdd(page);
      const box = dialog(page);
      // As high as the screen allows at every step, whatever each one holds.
      const panel = box.locator(".panel");
      const high = (await panel.boundingBox())!.height;
      await chip(page, "OpenRouter");
      await withKey(page, "sk-e2e-any");
      await expect(box.getByText('384 models · 87 "batch" copies not listed')).toBeVisible();
      expect(Math.abs((await panel.boundingBox())!.height - high)).toBeLessThan(1);
      const search = box.getByRole("searchbox");
      await expect(search).not.toBeFocused();

      // The foot stays on the dialog's own edge as the list goes by under it: no row shows below it.
      const foot = box.getByRole("button", { name: "Back", exact: true }).locator("xpath=../..");
      const bottom = async (of: typeof panel) => {
        const edge = (await of.boundingBox())!;
        return edge.y + edge.height;
      };
      expect(Math.abs(await bottom(panel) - 1 - await bottom(foot))).toBeLessThan(1);

      // Drawn a slice at a time as the list nears the bottom: down to the last one.
      const boxes = box.getByRole("checkbox");
      await expect(boxes).toHaveCount(30);
      for (let drawn = await boxes.count(); drawn < rows.length; drawn = await boxes.count()) {
        await boxes.last().scrollIntoViewIfNeeded();
        await expect.poll(() => boxes.count()).toBeGreaterThan(drawn);
      }
      await row(page, last.id).getByRole("checkbox").check();
      // The block stuck on top keeps to the dialog's edge too: no row shows above it.
      const stuck = (await search.locator("xpath=../..").boundingBox())!;
      expect(Math.abs(stuck.y - (await panel.boundingBox())!.y - 1)).toBeLessThan(1);

      // A new order, or a filter, shows the results from their first.
      const first = box.locator("li").first();
      await expect(first).not.toBeInViewport();
      await box.getByRole("combobox").selectOption({ label: "By name" });
      await expect(first).toBeInViewport();
      await boxes.last().scrollIntoViewIfNeeded();
      await expect(first).not.toBeInViewport();
      await box.getByRole("button", { name: "Free", exact: true }).click();
      await expect(first).toBeInViewport();
      await box.getByRole("button", { name: "Free", exact: true }).click();
      await box.getByRole("combobox").selectOption({ label: "Service's order" });

      // The newest ones are marked.
      await box.getByRole("combobox").selectOption({ label: "Newest" });
      await expect(first.getByText("new", { exact: true })).toBeVisible();
      await box.getByRole("combobox").selectOption({ label: "Service's order" });

      // While the field is typed in, the sort and the count give it their room, and the field stays
      // where it is: the dialog keeps its height whatever the results, and the rows typing takes away
      // do not take the field with them.
      await panel.evaluate((scrolled) => scrolled.scrollBy(0, 900));
      await search.click();
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done)))));
      const at = (await search.boundingBox())!.y;
      await search.press("a");
      // A keystroke draws the first slice again, never the whole list.
      await expect(boxes).toHaveCount(30);
      for (const key of "ur") await search.press(key);
      await expect(boxes).toHaveCount(1);
      expect((await search.boundingBox())!.y).toBe(at);
      await search.fill("eclair");
      await expect(boxes).toHaveCount(1);
      expect((await search.boundingBox())!.y).toBe(at);
      await expect(box.getByRole("combobox")).toBeHidden();
      await search.press("Enter");
      await expect(box.getByText("1 of 384", { exact: true })).toBeVisible();
      await expect(box.getByRole("combobox")).toBeVisible();
      await row(page, eclair.id).getByRole("checkbox").check();

      await search.fill("osbidienne");
      await expect(box.getByText("Obsidienne", { exact: true })).toBeVisible();
      await search.fill("large");
      await expect(box.getByText("Aurore Large", { exact: true })).toBeVisible();
      await expect(box.getByText("Sillage 7B", { exact: true })).toHaveCount(0);
      await search.fill("");
      await search.press("Enter");

      await box.getByRole("button", { name: "Free", exact: true }).click();
      await expect(box.getByText(`${free.length} of 384 · free only`)).toBeVisible();
      await box.getByRole("button", { name: "Free", exact: true }).click();

      await box.getByRole("combobox").selectOption({ label: "Cheapest" });
      await expect(boxes.first()).toBeVisible();
      for (const [at, priced] of cheapest.entries()) {
        await expect(box.locator("li").nth(free.length + at)).toContainText(priced.id);
      }
      await box.getByRole("combobox").selectOption({ label: "Service's order" });

      // The ticked rows, and no other, can be untouched there.
      await search.fill("aurore");
      await search.press("Enter");
      await box.getByRole("button", { name: "Ticked · 2" }).click();
      await expect(boxes).toHaveCount(2);
      await row(page, eclair.id).getByRole("checkbox").uncheck();
      await expect(box.getByRole("button", { name: "Ticked · 1" })).toBeVisible();
      await row(page, eclair.id).getByRole("checkbox").check();
      await expect(box.getByRole("button", { name: "Ticked · 2" })).toHaveAttribute("aria-pressed", "true");
      await search.press("a");
      await search.press("Enter");
      await expect(box.getByRole("button", { name: "Ticked · 2" })).toHaveAttribute("aria-pressed", "false");

      // A word of three letters has no typo allowed: nothing, and the name it was near.
      await search.fill("aurore lrg");
      await expect(box.getByText(t("ai.list.none", { query: "aurore lrg" }))).toBeVisible();
      await box.getByRole("button", { name: t("ai.list.didYouMean", { name: "Aurore Large" }) }).click();
      await expect(search).toHaveValue("Aurore Large");

      await search.fill("zz-absent");
      await expect(box.getByText(t("ai.list.none", { query: "zz-absent" }))).toBeVisible();
      await box.getByRole("button", { name: 'Use "zz-absent" as it is' }).click();
      await expect(row(page, "zz-absent").getByText("typed by hand")).toBeVisible();
      await expect(row(page, "zz-absent").getByRole("checkbox")).toBeChecked();

      // The copies at batch price are not offered at all.
      await search.fill("batch");
      await expect(box.getByText(t("ai.list.none", { query: "batch" }))).toBeVisible();

      // Two touches in one frame, before the button is drawn disabled, send one request.
      await box.getByRole("button", { name: "Add 3 AIs" }).evaluate((button: HTMLElement) => {
        button.click();
        button.click();
      });
      await expect(box.getByText("3 AIs added")).toBeVisible();
      expect(adds).toBe(1);
      expect((await aisOn(request, "/many/")).map((ai) => ai.model).sort()).toEqual([eclair.id, last.id, "zz-absent"].sort());
    } finally {
      // The suite's ways are shared between tests.
      await request.put(`${API}/api/ways/default`, { data: { id: was } });
    }
  });

  /** The list of the mock's many models, its search field focused and the box scrolled to it. */
  async function searching(page: Page) {
    const box = dialog(page);
    const search = box.getByRole("searchbox");
    await openAdd(page);
    await chip(page, "OpenRouter");
    await withKey(page, "sk-e2e-any");
    await expect(box.getByRole("checkbox")).toHaveCount(30);
    await search.click();
    await frames(page);
    return {
      box, search, panel: box.locator(".panel"), boxes: box.getByRole("checkbox"),
      // The field and, once it lets go, the sort and the count under it.
      block: search.locator("xpath=../.."),
      foot: box.getByRole("button", { name: "Back", exact: true }).locator("xpath=../.."),
    };
  }

  const frames = (page: Page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done)))));
  const edges = async (of: Locator) => {
    const { y, height } = (await of.boundingBox())!;
    return { top: y, bottom: y + height };
  };
  /** Past the moment the sort and the count come back: both drawn again, and the frames after them
   *  in which the list puts the row it holds back in place. */
  const settled = async (page: Page) => {
    await expect(dialog(page).getByRole("combobox")).toBeVisible();
    await expect(dialog(page).locator("p[role=status]").filter({ hasText: /\d/ })).toBeVisible();
    await frames(page);
  };
  // Phones of today, and the smallest one still sold.
  const PHONES = [{ width: 390, height: 844 }, { width: 320, height: 640 }];

  test("a row tapped while the field lets go stays under the finger", async ({ page, request }) => {
    test.setTimeout(120_000);
    await forgetServices(request, "/many/");
    await routeServiceTo(page, OPENROUTER, MANY);

    for (const size of [null, ...PHONES]) {
      if (size) await page.setViewportSize(size);
      const { box, search, panel, boxes, block } = await searching(page);

      // Deep in the results: the rows come back under the sort, and none moves.
      await search.press("a");
      await expect(boxes).toHaveCount(30);
      await panel.evaluate((scrolled) => scrolled.scrollBy(0, 400));
      await frames(page);
      const tappedRow = box.locator("li").nth(6);
      await boxes.nth(6).tap();
      const deep = (await boxes.nth(6).boundingBox())!.y;
      await settled(page);
      await expect(boxes.nth(6)).toBeChecked();
      expect(Math.abs((await boxes.nth(6).boundingBox())!.y - deep)).toBeLessThan(1);
      expect((await edges(tappedRow)).top).toBeGreaterThanOrEqual((await edges(block)).bottom - 0.5);

      await box.getByRole("button", { name: "Close" }).click();
      await expect(box).toHaveCount(0);
    }
  });

  test("a lone result tapped is never left under the sort and the count", async ({ page, request }) => {
    test.setTimeout(120_000);
    await forgetServices(request, "/many/");
    await routeServiceTo(page, OPENROUTER, MANY);

    for (const size of PHONES) {
      await page.setViewportSize(size);
      const { box, search, panel, boxes, block, foot } = await searching(page);
      await search.fill("eclair");
      await expect(boxes).toHaveCount(1);
      await frames(page);
      await boxes.first().tap();
      await settled(page);
      await expect(boxes.first()).toBeChecked();
      const lone = await edges(box.locator("li").first());
      expect(lone.top).toBeGreaterThanOrEqual((await edges(block)).bottom - 0.5);
      // In sight: inside the box that scrolls, above the foot that covers its bottom.
      expect(lone.top).toBeGreaterThanOrEqual((await edges(panel)).top);
      expect(lone.bottom).toBeLessThanOrEqual((await edges(foot)).top + 0.5);

      // The room kept for the search is given back once the view changes: no screen of empty
      // space under the one ticked row.
      await box.getByRole("button", { name: "Ticked · 1" }).click();
      await expect(boxes).toHaveCount(1);
      await frames(page);
      expect(await block.locator("xpath=..").evaluate((whole: HTMLElement) => whole.style.minHeight)).toBe("");
      const [scrollable, shown] = await panel.evaluate((scrolled) => [scrolled.scrollHeight, scrolled.clientHeight]);
      expect(scrollable - shown).toBeLessThan(shown / 2);

      await box.getByRole("button", { name: "Close" }).click();
      await expect(box).toHaveCount(0);
    }
  });

  test("the field left with Enter leaves the first result in sight", async ({ page, request }) => {
    test.setTimeout(120_000);
    await forgetServices(request, "/many/");
    await routeServiceTo(page, OPENROUTER, MANY);

    for (const size of PHONES) {
      await page.setViewportSize(size);
      const { box, search, boxes, block } = await searching(page);
      await search.press("a");
      await expect(boxes).toHaveCount(30);
      await search.press("Enter");
      await settled(page);
      await expect(box.getByRole("combobox")).toBeVisible();
      expect((await edges(box.locator("li").first())).top).toBeGreaterThanOrEqual((await edges(block)).bottom - 0.5);

      await box.getByRole("button", { name: "Close" }).click();
      await expect(box).toHaveCount(0);
    }
  });

  test("a row pressed then scrolled away is not the one held when Enter lets the field go", async ({ page, request }) => {
    test.setTimeout(120_000);
    await forgetServices(request, "/many/");
    await routeServiceTo(page, OPENROUTER, MANY);

    for (const size of PHONES) {
      await page.setViewportSize(size);
      const { box, search, panel, boxes, block } = await searching(page);
      await search.press("a");
      await expect(boxes).toHaveCount(30);
      // A drag that starts on a row: the press lands on it, then the list scrolls.
      await box.locator("li").first().dispatchEvent("pointerdown");
      await panel.evaluate((scrolled) => scrolled.scrollBy(0, 600));
      await frames(page);
      const edge = (await edges(block)).bottom;
      const under = await box.locator("li").evaluateAll(
        (lis, below) => lis.findIndex((li) => li.getBoundingClientRect().top >= below), edge);
      const was = (await edges(box.locator("li").nth(under))).top;
      const scrolled = await panel.evaluate((it) => it.scrollTop);
      await search.press("Enter");
      await settled(page);
      await expect(box.getByRole("combobox")).toBeVisible();
      const back = (await edges(block)).bottom;
      const now = (await edges(box.locator("li").nth(under))).top;
      expect(Math.abs(now - Math.max(was, back))).toBeLessThan(1);
      expect(await panel.evaluate((it) => it.scrollTop)).toBeGreaterThanOrEqual(scrolled - (back - edge) - 1);

      await box.getByRole("button", { name: "Close" }).click();
      await expect(box).toHaveCount(0);
    }
  });

  test("the first of many results tapped is not left under the sort and the count", async ({ page, request }) => {
    test.setTimeout(120_000);
    await forgetServices(request, "/many/");
    await routeServiceTo(page, OPENROUTER, MANY);

    for (const size of PHONES) {
      await page.setViewportSize(size);
      const { box, search, boxes, block } = await searching(page);
      await search.press("a");
      await expect(boxes).toHaveCount(30);
      await frames(page);
      await boxes.first().tap();
      await settled(page);
      await expect(boxes.first()).toBeChecked();
      expect((await edges(box.locator("li").first())).top).toBeGreaterThanOrEqual((await edges(block)).bottom - 0.5);

      await box.getByRole("button", { name: "Close" }).click();
      await expect(box).toHaveCount(0);
    }
  });

  test("a server that fails says what failed and can be asked again", async ({ page, request }) => {
    test.setTimeout(120_000);
    for (const fragment of ["/broken/", "/empty/", "/locked/", "/slow/", "/many/"]) await forgetServices(request, fragment);
    await service(request, LOCKED, ["locked/one"]);
    const [first] = await relayed(request);
    let probes = 0;
    page.on("request", (sent) => {
      if (sent.url().endsWith("/api/connections/probe")) probes += 1;
    });
    const box = dialog(page);
    const back = () => box.getByRole("button", { name: "Back", exact: true }).click();
    const byHand = box.getByRole("button", { name: t("ai.add.byHand") });

    await openAdd(page);
    await otherAddress(page, `${MOCK_ROOT}/broken/v1`);
    await expect(box.getByRole("alert")).toBeVisible();
    await expect(byHand).toBeVisible();
    const before = probes;
    await box.getByRole("button", { name: "Try again" }).click();
    await expect.poll(() => probes).toBe(before + 1);
    await expect(box.getByRole("alert")).toBeVisible();
    await back();

    await otherAddress(page, `${MOCK_ROOT}/empty/v1`);
    await expect(box.getByText(t("ai.add.empty", { service: "The server" }))).toBeVisible();
    await expect(byHand).toBeVisible();
    await back();

    await routeServiceTo(page, OPENROUTER, LOCKED);
    await chip(page, "OpenRouter");
    await withKey(page, "sk-e2e-bad");
    await expect(box.getByText(t("ai.add.keyRefused", { service: "OpenRouter" }))).toBeVisible();
    await expect(byHand).toHaveCount(0);
    await expect(box.getByRole("button", { name: "Change the key" })).toHaveCount(0);
    await back();

    await otherAddress(page, "http://127.0.0.1:1/v1");
    await expect(box.getByText(t("ai.add.unreachableOther", { service: "The server", address: "http://127.0.0.1:1/v1" }))).toBeVisible();
    // Not in a container: nothing of one.
    await expect(box.getByText(t("ai.add.inDocker"))).toHaveCount(0);
    await back();

    // A saved service whose key is refused can be given another.
    await box.getByRole("button", { name: /Already connected/ }).filter({ hasText: "/locked/" }).click();
    await expect(box.getByText(/refuses this key/)).toBeVisible();
    await expect(box.getByRole("button", { name: "Change the key" })).toBeVisible();
    await back();

    // Cancel gives up on a list that is slow to come, and says nothing failed.
    await otherAddress(page, `${MOCK_ROOT}/slow/api/v1`);
    await expect(box.getByText(t("ai.add.readingServer"))).toBeVisible();
    await box.getByRole("button", { name: "Cancel" }).click();
    await expect(box.getByLabel("Server address")).toBeVisible();
    await expect(box.getByRole("alert")).toHaveCount(0);
    await back();

    // A server with no list still takes a model named by hand.
    await otherAddress(page, `${MOCK_ROOT}/broken/v1`);
    await byHand.click();
    await expect(box.getByText(t("ai.add.byHandHint"))).toBeVisible();
    await box.getByRole("searchbox").fill("hand-made");
    await box.getByRole("button", { name: 'Use "hand-made" as it is' }).click();
    await box.getByRole("button", { name: "Add 1 AI" }).click();
    await expect(box.getByText("1 AI added")).toBeVisible();
    expect((await aisOn(request, "/broken/")).map((ai) => ai.model)).toEqual(["hand-made"]);
    await box.getByRole("button", { name: "Back to settings" }).click();

    // A list read again that fails stays on screen, with what was ticked.
    await page.unrouteAll();
    await routeServiceTo(page, OPENROUTER, MANY);
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await chip(page, "OpenRouter");
    await withKey(page, "sk-e2e-any");
    await row(page, first.id).getByRole("checkbox").check();
    await page.route("**/api/connections/probe", (route) =>
      route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ detail: "The list broke.", kind: "model_error" }) }));
    await box.getByRole("button", { name: "Read again" }).click();
    await expect(box.getByRole("alert")).toContainText("The list broke.");
    await expect(box.getByRole("button", { name: "Try again" })).toBeVisible();
    await expect(row(page, first.id).getByRole("checkbox")).toBeChecked();
    await expect(box.getByText('384 models · 87 "batch" copies not listed')).toBeVisible();
  });

  test("a refused key is replaced without adding an ai", async ({ page, request }) => {
    await forgetServices(request, "/locked/");
    const [first, second] = await relayed(request);
    await service(request, LOCKED, [first.id, second.id]);

    await openAdd(page);
    const box = dialog(page);
    await box.getByRole("button", { name: /Already connected · 2 AIs/ }).filter({ hasText: "/locked/" }).click();
    await expect(box.getByText(/refuses this key/)).toBeVisible();
    await box.getByRole("button", { name: "Change the key" }).click();
    await withKey(page, "sk-e2e-good");
    for (const { id } of [first, second]) await expect(row(page, id).getByText("Already in your AIs")).toBeVisible();
    await box.getByRole("button", { name: "Save the key" }).click();
    await expect(box.getByText("Key saved.")).toBeVisible();

    const services = await (await request.get(`${API}/api/connections`)).json();
    const locked = services.find((s: { base_url: string }) => s.base_url.includes("/locked/"));
    expect(locked.api_key_hint).toBe("…good");
    expect(await aisOn(request, "/locked/")).toHaveLength(2);
  });

  test("a key asked again for a second account of a service names the service's site, not the account's name", async ({ page, request }) => {
    await forgetServices(request, "/locked/");
    // A second Groq account, saved under a numbered name, whose key is refused. The mock refuses a
    // key only where OpenRouter checks it: the refusal is answered here, as the server words it.
    const made = await request.post(`${API}/api/models`, {
      data: {
        service: { provider: "openai-compatible", base_url: LOCKED, api_key: "sk-e2e-bad", family: "groq", name: "Groq (2)" },
        models: [{ model: "locked/one" }],
      },
    });
    expect(made.ok()).toBe(true);
    await page.route("**/api/connections/probe", (route) => route.fulfill({
      status: 502,
      contentType: "application/json",
      body: JSON.stringify({ error: "The key was refused.", kind: "model_auth_refused" }),
    }));
    const box = dialog(page);

    await openAdd(page);
    await box.getByRole("button", { name: /Already connected/ }).filter({ hasText: "Groq (2)" }).click();
    await expect(box.getByText(t("ai.add.keyRefused", { service: "Groq (2)" }))).toBeVisible();
    await box.getByRole("button", { name: "Change the key" }).click();
    // The key is the account's; the keys page and what it needs are the site's.
    await expect(box.getByText(t("ai.add.keyTitle", { service: "Groq (2)" }))).toBeVisible();
    await expect(box.getByRole("link", { name: t("ai.add.noKeyYet", { service: "Groq" }) })).toHaveAttribute("href", KEY_PAGES.groq!);
    await expect(box.getByText(t("ai.add.creditFree", { service: "Groq" }))).toBeVisible();
  });

  test("what a service does not say is asked under the ticked row, and sent", async ({ page, request }) => {
    await forgetServices(request, "/plain/");
    // A list of bare ids, as most servers give: no size, no price.
    await routeServiceTo(page, "https://api.groq.com/openai/v1", PLAIN);
    const box = dialog(page);

    await openAdd(page);
    await chip(page, "Groq");
    await withKey(page, "sk-e2e-any");
    await expect(box.getByRole("radio")).toHaveCount(0);
    await row(page, "evermind-demo").getByRole("checkbox").check();
    const ticked = row(page, "evermind-demo");
    await expect(ticked.getByRole("group", { name: t("ai.list.sizeQuestion") })).toBeVisible();
    await expect(ticked.getByRole("radio")).toHaveCount(4);
    await expect(ticked.getByRole("radio", { name: "I don't know" })).toBeChecked();
    await expect(ticked.getByText(
      t("ai.list.sizeUnknownHint", { tokens: "16,384", count: "33" }),
    )).toBeVisible();
    await ticked.getByRole("radio", { name: /^Medium/ }).check();
    await expect(ticked.getByText(t("ai.list.sizeNoted"))).toBeVisible();
    await expect(ticked.getByText(t("ai.list.priceTitle"))).toBeVisible();
    await expect(ticked.getByText(t("ai.list.priceHint", { service: "Groq" }))).toBeVisible();
    await ticked.getByLabel("Read", { exact: true }).fill("0,5");
    await ticked.getByLabel("Written", { exact: true }).fill("1.5");
    // Only under the ticked row.
    await expect(box.getByRole("radio")).toHaveCount(4);

    const sent = page.waitForRequest((asked) => asked.method() === "POST" && new URL(asked.url()).pathname === "/api/models");
    await box.getByRole("button", { name: "Add 1 AI" }).click();
    expect((await sent).postDataJSON().models).toEqual([
      expect.objectContaining({ model: "evermind-demo", context_own: 32_000, price_own_in: 0.5, price_own_out: 1.5 }),
    ]);
    await expect(box.getByText("1 AI added")).toBeVisible();
    // Its price was typed: none is asked again.
    await expect(box.getByRole("link", { name: t("ai.add.typePrice") })).toHaveCount(0);
  });

  test("each paid service says under its key where one is made, and what it needs", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    // A keys page is only opened when touched: nothing is asked of its host meanwhile.
    const hosts = new Set(Object.values(KEY_PAGES).map((address) => new URL(address!).host));
    const elsewhere: string[] = [];
    page.on("request", (sent) => {
      if (hosts.has(new URL(sent.url()).host)) elsewhere.push(sent.url());
    });
    const box = dialog(page);
    await openAdd(page);
    for (const [label, family] of [
      ["OpenRouter", "openrouter"], ["OpenAI", "openai"], ["Anthropic", "anthropic"], ["Groq", "groq"], ["Mistral", "mistral"],
    ] as const) {
      await chip(page, label);
      await expect(box.getByPlaceholder("Paste the key here")).toBeVisible();
      const link = box.getByRole("link", { name: t("ai.add.noKeyYet", { service: label }) });
      await expect(link).toHaveAttribute("href", KEY_PAGES[family]!);
      await expect(link).toHaveAttribute("target", "_blank");
      expect((await link.getAttribute("rel"))?.split(/\s+/)).toEqual(expect.arrayContaining(["noopener", "noreferrer"]));
      await expect(box.getByRole("link")).toHaveCount(1);
      await expect(box.getByText(t(CREDIT_LINES[family]!, { service: label }))).toBeVisible();
      // Groq's free plan answers: it is not told it needs credit.
      if (family === "groq") await expect(box.getByText(t("ai.add.creditOther", { service: label }))).toHaveCount(0);
      expect(await misfits(page, "dialog[open]"), `the key of ${label}`).toEqual([]);
      await box.getByRole("button", { name: "Back", exact: true }).click();
    }
    // Another address has no keys page to name.
    await box.getByRole("button", { name: "Other address…" }).click();
    await expect(box.getByLabel("Server address")).toBeVisible();
    await expect(box.getByRole("link")).toHaveCount(0);
    expect(elsewhere).toEqual([]);
  });

  test("a service that prices none of its models says so above its list, and the price is typed on the AI's page", async ({ page, request }) => {
    await forgetServices(request, "/plain/");
    await page.setViewportSize({ width: 390, height: 844 });
    // The mock's plain list says no price, as OpenAI's, Groq's and Mistral's do.
    await routeServiceTo(page, "https://api.groq.com/openai/v1", PLAIN);
    const box = dialog(page);

    await openAdd(page);
    await chip(page, "Groq");
    await withKey(page, "sk-e2e-any");
    const untold = box.getByText(t("ai.add.noPrices", { service: "Groq" }));
    await expect(untold).toBeVisible();
    // Above the list.
    expect((await untold.boundingBox())!.y).toBeLessThan((await row(page, "evermind-demo").boundingBox())!.y);
    expect(await misfits(page, "dialog[open]"), "the list").toEqual([]);
    await row(page, "evermind-demo").getByRole("checkbox").check();
    await box.getByRole("button", { name: "Add 1 AI" }).click();
    await expect(box.getByText("1 AI added")).toBeVisible();
    const [added] = await aisOn(request, "/plain/");
    const typePrice = box.getByRole("link", { name: t("ai.add.typePrice") });
    expect(await misfits(page, "dialog[open]"), "the end").toEqual([]);
    await typePrice.click();
    await expect(page).toHaveURL(new RegExp(`#/settings/ai/${added.id}$`));
    await expect(dialog(page)).toHaveCount(0);
    // The price's field, open to type in; once: come back to later, the page takes no focus.
    const priceIn = page.getByLabel(t("ai.list.priceIn"), { exact: true });
    await expect(priceIn).toBeFocused();
    await page.goto("/#/settings");
    await page.goBack();
    await expect(priceIn).toBeVisible();
    await expect(priceIn).not.toBeFocused();

    // At home, a server's models cost nothing: nothing is said of their price.
    await page.unrouteAll();
    await routeServiceTo(page, "http://localhost:11434/v1", `${MOCK_ROOT}/home-ollama/v1`);
    await openAdd(page);
    await chip(page, "Ollama");
    await expect(row(page, "evermind-demo")).toBeVisible();
    await expect(box.getByText(t("ai.add.noPrices", { service: "Ollama" }))).toHaveCount(0);
  });

  test("in Docker, a server on this PC that does not answer is offered at the computer's own address", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const asked = await answerAsInDocker(page);
    const box = dialog(page);

    await openAdd(page);
    await chip(page, "Ollama");
    await expect(box.getByText(t("ai.add.unreachableLocal", { service: "Ollama", address: LOCAL_OLLAMA }))).toBeVisible();
    await expect(box.getByText(t("ai.add.inDocker"))).toBeVisible();
    // Said with the failure, in the one announcement a screen reader makes of it.
    await expect(box.getByRole("alert")).toContainText(t("ai.add.unreachableLocal", { service: "Ollama", address: LOCAL_OLLAMA }));
    await expect(box.getByRole("alert")).toContainText(t("ai.add.inDocker"));
    const there = box.getByRole("button", { name: t("ai.add.tryAddress", { address: DOCKER_OLLAMA }) });
    expect(await misfits(page, "dialog[open]"), "the failure").toEqual([]);
    // The address goes to the next line only at its marks: never inside its port or its host's name.
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      expect(await cutInsideWords(there), `the address to try, at ${width}px`).toEqual([]);
    }
    await there.click();
    await expect(row(page, "evermind-demo")).toBeVisible();
    expect(asked).toEqual([LOCAL_OLLAMA, DOCKER_OLLAMA]);
  });

  test("a server at home that does not say its size is told what Evermind counts", async ({ page }) => {
    const box = dialog(page);
    await openAdd(page);
    // Ollama's size is read from it when the model is added.
    // Each at an address of its own, as two servers at home are.
    await routeServiceTo(page, "http://localhost:11434/v1", `${MOCK_ROOT}/home-ollama/v1`);
    await chip(page, "Ollama");
    await expect(row(page, "evermind-demo").getByText(t("ai.list.sizeAtAdd"))).toBeVisible();
    await box.getByRole("button", { name: "Back", exact: true }).click();

    await page.unrouteAll();
    await routeServiceTo(page, "http://localhost:8080/v1", `${MOCK_ROOT}/home-llama/v1`);
    await chip(page, "llama.cpp");
    await expect(row(page, "evermind-demo").getByText(
      t("ai.list.sizeUntold", { size: "4,096" }),
    )).toBeVisible();
    // A server at home asks neither a size nor a price.
    await row(page, "evermind-demo").getByRole("checkbox").check();
    await expect(box.getByRole("radio")).toHaveCount(0);
    await expect(box.getByText(t("ai.list.priceTitle"))).toHaveCount(0);
  });

  test("a service with no ai can be removed, and a refusal is said on its row", async ({ page, request }) => {
    await forgetServices(request, "/plain/");
    await service(request, PLAIN, ["evermind-demo"]);
    const services = await (await request.get(`${API}/api/connections`)).json();
    const held = services.find((s: { base_url: string }) => s.base_url.includes("/plain/"));
    // The release before can leave a service with no AI, which nothing here can make: one is shown
    // to the page, and the one it shows as empty has had an AI added on it from elsewhere since.
    const empty = { ...held, id: "e2e-empty-service", name: "Empty one", base_url: `${MOCK_ROOT}/emptied/v1`, model_count: 0 };
    await page.route("**/api/connections", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const listed = await route.fetch();
      const shown = (await listed.json()).map((s: { id: string }) => (s.id === held.id ? { ...s, model_count: 0 } : s));
      await route.fulfill({ response: listed, json: [...shown, empty] });
    });
    await page.route(`**/api/connections/${empty.id}`, (route) => route.fulfill({ status: 204 }));
    const box = dialog(page);
    const entry = (fragment: string) => box.locator("li").filter({ hasText: fragment });

    await openAdd(page);
    await expect(entry("/emptied/").getByText(t("ai.add.savedNone"))).toBeVisible();
    await entry("/emptied/").getByRole("button", { name: "Remove" }).click();
    const sure = page.getByRole("alertdialog", { name: t("ai.add.removeConfirm", { service: "Empty one" }) });
    await sure.getByRole("button", { name: "Remove" }).press("Enter");
    await expect(entry("/emptied/")).toHaveCount(0);

    await entry("/plain/").getByRole("button", { name: "Remove" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).press("Enter");
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await expect(entry("/plain/").getByRole("alert")).toContainText(t("errors.serviceInUse"));
    expect(await aisOn(request, "/plain/")).toHaveLength(1);
  });

  test("leaving the flow half-way changes nothing", async ({ page, request }) => {
    await forgetServices(request, "/many/");
    const [first, second] = await relayed(request);
    const before = [
      await (await request.get(`${API}/api/models`)).json(),
      await (await request.get(`${API}/api/connections`)).json(),
    ];
    await routeServiceTo(page, OPENROUTER, MANY);

    await openAdd(page);
    await chip(page, "OpenRouter");
    const key = dialog(page).getByPlaceholder("Paste the key here");
    await expect(key).toHaveAttribute("type", "text");
    await withKey(page, "sk-e2e-half-way");
    await row(page, first.id).getByRole("checkbox").check();
    await row(page, second.id).getByRole("checkbox").check();
    await dialog(page).getByRole("button", { name: "Close" }).click();
    await expect(dialog(page)).toHaveCount(0);

    expect([
      await (await request.get(`${API}/api/models`)).json(),
      await (await request.get(`${API}/api/connections`)).json(),
    ]).toEqual(before);
    const kept = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
    expect(kept).not.toContain("sk-e2e-half-way");
  });

  test("leaving the flow half-way from a conversation changes nothing", async ({ page, request }) => {
    await forgetServices(request, "/many/");
    const [first, second] = await relayed(request);
    const convo = await makeConversation(request);
    const before = [
      await (await request.get(`${API}/api/models`)).json(),
      await (await request.get(`${API}/api/connections`)).json(),
      (await (await request.get(`${API}/api/conversations/${convo.id}`)).json()).model_id,
    ];
    await routeServiceTo(page, OPENROUTER, MANY);

    await page.goto(`/#/chat/${convo.id}`);
    const aiChip = page.locator("[data-status-row]").getByRole("button").first();
    await expect(aiChip).toHaveAccessibleName("AI: e2e. Change.");
    await aiChip.click();
    await page.getByRole("dialog", { name: "Which AI answers?" }).getByRole("button", { name: "Other model…" }).click();
    await chip(page, "OpenRouter");
    await withKey(page, "sk-e2e-half-way");
    await row(page, first.id).getByRole("checkbox").check();
    await row(page, second.id).getByRole("checkbox").check();
    await expect(dialog(page).getByRole("button", { name: /will answer here/ })).toBeVisible();
    await dialog(page).getByRole("button", { name: "Close" }).click();
    await expect(dialog(page)).toHaveCount(0);

    expect([
      await (await request.get(`${API}/api/models`)).json(),
      await (await request.get(`${API}/api/connections`)).json(),
      (await (await request.get(`${API}/api/conversations/${convo.id}`)).json()).model_id,
    ]).toEqual(before);
    await expect(aiChip).toHaveAccessibleName("AI: e2e. Change.");
    const kept = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
    expect(kept).not.toContain("sk-e2e-half-way");
  });

  /** Whether what is drawn at the middle of the element is the element itself, or something inside it:
   *  nothing lies over it. */
  const uncovered = (target: Locator) => target.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const there = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return there !== null && (there === el || el.contains(there));
  });

  // Text set to its largest on the smallest phone still sold: the root at 32px on 320x640.
  test.describe("at very large text on a small phone", () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript(rootAt, "32px");
      await page.setViewportSize({ width: 320, height: 640 });
    });

    test("a row of the list can be seen whole and ticked, and the confirm button reached and pressed", async ({ page, request }) => {
      await forgetServices(request, "/many/");
      await routeServiceTo(page, OPENROUTER, MANY);
      await openAdd(page);
      expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe("32px");
      const box = dialog(page);
      await chip(page, "OpenRouter");
      await withKey(page, "sk-e2e-any");
      const boxes = box.getByRole("checkbox");
      await expect(boxes).toHaveCount(30);
      const panel = box.locator(".panel");
      const block = box.getByRole("searchbox").locator("xpath=../..");
      const confirm = box.getByRole("button", { name: "Tick at least one model" });

      // As the list comes: the foot takes no more than a third of the box, and the search lies over
      // none of its buttons.
      await frames(page);
      const shownOf = async (target: Locator) => {
        const it = await edges(target);
        const room = await edges(panel);
        return Math.max(0, Math.min(it.bottom, room.bottom) - Math.max(it.top, room.top));
      };
      const boxHeight = (await panel.boundingBox())!.height;
      expect(await shownOf(confirm.locator("xpath=../..")), "the foot takes more than a third of the box")
        .toBeLessThanOrEqual(boxHeight / 3);
      for (const button of [confirm, box.getByRole("button", { name: "Back", exact: true })]) {
        if (await shownOf(button) > 0) expect(await uncovered(button), "something lies over a button of the foot").toBe(true);
      }

      // The foot no longer covers the list. A row there is taller than the box (750px of text on a
      // 589px box), so its top is what must come whole into sight, between the stuck search and the
      // box's bottom, or the foot's top where the foot stays: its box to tick.
      const first = box.locator("li").first();
      const top = boxes.first();
      // Its top to the box's top, then down by the search stuck there.
      await first.evaluate((li) => li.scrollIntoView({ block: "start" }));
      await frames(page);
      const stuckHeight = (await block.boundingBox())!.height;
      await panel.evaluate((scrolled, by) => scrolled.scrollBy(0, -by), stuckHeight + 8);
      await frames(page);
      const row = await edges(top);
      expect(row.top, "the row is under the search").toBeGreaterThanOrEqual((await edges(block)).bottom - 0.5);
      const foot = await edges(confirm.locator("xpath=../.."));
      const floor = foot.top > row.top ? Math.min((await edges(panel)).bottom, foot.top) : (await edges(panel)).bottom;
      expect(row.bottom, "the row's top is under the foot, or past the box").toBeLessThanOrEqual(floor + 0.5);
      expect(await uncovered(boxes.first()), "something lies over the row's box").toBe(true);
      await boxes.first().tap();
      await expect(boxes.first()).toBeChecked();

      // Narrowed to one, ticked, and added: its button reached by scrolling, and nothing over it.
      const search = box.getByRole("searchbox");
      await search.click();
      await search.fill("eclair");
      await search.press("Enter");
      await expect(boxes).toHaveCount(1);
      await boxes.first().check();
      const add = box.getByRole("button", { name: "Add 2 AIs" });
      await add.scrollIntoViewIfNeeded();
      await frames(page);
      expect(await uncovered(add), "something lies over the confirm button").toBe(true);
      await add.tap();
      await expect(box.getByText("2 AIs added")).toBeVisible();
    });
  });

  // Text set to its largest, in every language: each step of the dialog keeps its buttons, its
  // fields and its sort inside the box. The page's own paste is offered, as where the browser allows it.
  test.describe("at very large text each step fits", () => {
    for (const locale of ["en", "fr", "de", "es"]) {
      test(`in ${locale}`, async ({ page, request }) => {
        test.setTimeout(120_000);
        const words = JSON.parse(readFileSync(path.join(import.meta.dirname, "..", "src", "i18n", "locales", `${locale}.json`), "utf8"));
        await forgetServices(request, "/many/");
        // A service added by its address is named after it: one long word, on a row of its own.
        await addModel(request, { base_url: MOCK, model: "evermind-demo", name: "e2e" });
        // And one with no AI, which the release before can leave: its row also holds the button that removes it.
        await page.route("**/api/connections", async (route) => {
          if (route.request().method() !== "GET") return route.continue();
          const listed = await route.fetch();
          const services = await listed.json();
          const held = services.find((s: { base_url: string }) => s.base_url === MOCK);
          const empty = { ...held, id: "e2e-empty-service", base_url: `${MOCK_ROOT}/emptied/v1`, model_count: 0 };
          await route.fulfill({ response: listed, json: [...services, empty] });
        });
        await routeServiceTo(page, OPENROUTER, MANY);
        await inLocale(page, locale);
        await page.addInitScript(rootAt, "32px");
        await page.addInitScript(() => {
          Object.defineProperty(window, "isSecureContext", { value: true });
          Object.defineProperty(navigator, "clipboard", { value: { readText: () => Promise.resolve("") } });
        });
        const box = page.getByRole("dialog");
        for (const [width, height] of [[390, 844], [320, 640]]) {
          await page.setViewportSize({ width, height });
          await page.goto("/#/settings");
          await page.reload();
          await page.getByRole("button", { name: words.ai.add.open, exact: true }).click();
          await expect(box.getByRole("button", { name: "OpenRouter", exact: true })).toBeVisible();
          // A saved service's name and sentence break where their column ends, and do not run on
          // under the arrow beside them; the button that removes one stays inside its row.
          for (const address of [MOCK, "/emptied/"]) {
            const saved = box.locator("li").filter({ hasText: address }).first();
            await expect(saved).toBeVisible();
            expect(
              await saved.evaluate((row) => {
                const room = row.getBoundingClientRect();
                return [
                  ...[...row.querySelectorAll("span")]
                    .filter((part) => part.scrollWidth > part.clientWidth + 1)
                    .map((part) => `"${part.textContent}" ${part.scrollWidth} wide in ${part.clientWidth}`),
                  ...[...row.querySelectorAll("button")].map((button) => button.getBoundingClientRect())
                    .filter((button) => button.left < room.left - 0.5 || button.right > room.right + 0.5)
                    .map((button) => `a button at ${Math.round(button.left)}..${Math.round(button.right)} of ${Math.round(room.left)}..${Math.round(room.right)}`),
                ];
              }),
              `the row of ${address}, at ${width}px`,
            ).toEqual([]);
          }
          expect(await misfits(page, "dialog[open]"), `where, at ${width}px`).toEqual([]);
          await box.getByRole("button", { name: words.ai.add.other }).click();
          await expect(box.getByRole("button", { name: words.ai.add.paste })).toBeVisible();
          expect(await misfits(page, "dialog[open]"), `another address, at ${width}px`).toEqual([]);
          await box.getByRole("button", { name: words.ai.add.back, exact: true }).click();
          await box.getByRole("button", { name: "OpenRouter", exact: true }).click();
          const key = box.getByPlaceholder(words.ai.add.keyPlaceholder);
          await expect(key).toBeVisible();
          expect(await misfits(page, "dialog[open]"), `the key, at ${width}px`).toEqual([]);
          await key.fill("sk-e2e-any");
          await box.getByRole("button", { name: words.ai.add.seeModels }).click();
          await expect(box.getByRole("checkbox")).toHaveCount(30);
          // Measured with each row's estimate under it.
          const per100 = (words.money.estimate as string).split("{amount}")[1];
          await expect(box.getByText(per100).first()).toBeVisible();
          expect(await misfits(page, "dialog[open]"), `the list, at ${width}px`).toEqual([]);
        }
      });

      test(`what a step says of keys, prices and Docker, in ${locale}`, async ({ page, request }) => {
        test.setTimeout(120_000);
        const say = (key: string, vars?: Record<string, string | number>) => t(key, vars, locale);
        await routeServiceTo(page, "https://api.groq.com/openai/v1", PLAIN);
        await answerAsInDocker(page);
        await inLocale(page, locale);
        await page.addInitScript(rootAt, "32px");
        const box = page.getByRole("dialog");
        const demo = box.locator("li").filter({ has: page.getByText("evermind-demo", { exact: true }) });
        for (const [width, height] of [[390, 844], [320, 640]]) {
          await forgetServices(request, "/plain/");
          await page.setViewportSize({ width, height });
          await page.goto("/#/settings");
          await page.reload();
          await page.getByRole("button", { name: say("ai.add.open"), exact: true }).click();
          await box.getByRole("button", { name: "Groq", exact: true }).click();
          await expect(box.getByRole("link", { name: say("ai.add.noKeyYet", { service: "Groq" }) })).toBeVisible();
          await expect(box.getByText(say("ai.add.creditFree", { service: "Groq" }))).toBeVisible();
          expect(await misfits(page, "dialog[open]"), `the key, at ${width}px`).toEqual([]);
          await box.getByPlaceholder(say("ai.add.keyPlaceholder")).fill("sk-e2e-any");
          await box.getByRole("button", { name: say("ai.add.seeModels") }).click();
          await expect(box.getByText(say("ai.add.noPrices", { service: "Groq" }))).toBeVisible();
          expect(await misfits(page, "dialog[open]"), `the list, at ${width}px`).toEqual([]);
          await demo.getByRole("checkbox").check();
          await box.getByRole("button", { name: say("ai.add.addCount", { count: 1 }) }).click();
          await expect(box.getByRole("link", { name: say("ai.add.typePrice") })).toBeVisible();
          expect(await misfits(page, "dialog[open]"), `the end, at ${width}px`).toEqual([]);
          await box.getByRole("button", { name: say("ai.add.backToSettings") }).click();

          await page.getByRole("button", { name: say("ai.add.open"), exact: true }).click();
          await box.getByRole("button", { name: "Ollama", exact: true }).click();
          await expect(box.getByText(say("ai.add.inDocker"))).toBeVisible();
          const there = box.getByRole("button", { name: say("ai.add.tryAddress", { address: DOCKER_OLLAMA }) });
          await expect(there).toBeVisible();
          expect(await misfits(page, "dialog[open]"), `the failure in Docker, at ${width}px`).toEqual([]);
          expect(await cutInsideWords(there), `the address to try, at ${width}px`).toEqual([]);
        }
      });
    }
  });
});
