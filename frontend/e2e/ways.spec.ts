import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { addModel, answer, chat, conversation, conversationWithReply, inLocale, makeConversation, misfits, MOCK, rootAt, t, waysAsStarted, wordPieces } from "./fixtures";

/**
 * The ways to play in Settings, and the page of each. The ways are the server's, shared by every
 * test: each test leaves them as the server starts them, the four built in at their own figures,
 * none of a person's own, Balanced offered.
 */

interface Way {
  id: string;
  name: string | null;
  built_in: boolean;
  overridden: boolean;
  conversations: number;
  history_limit: number;
  reply_length: string;
  reply_room: number | null;
  facts_cap: number | null;
  max_facts: number | null;
  lore_cap: number | null;
  lore_share: number | null;
  passage_cap: number | null;
  passage_share: number | null;
}
interface Ways { default: string; passages_available: boolean; ways: Way[] }

const BUILT_IN = ["light", "balanced", "immersive", "maximum"];
const NAMES: Record<string, string> = { light: "Light", balanced: "Balanced", immersive: "Immersive", maximum: "Maximum" };

async function waysOf(request: APIRequestContext): Promise<Ways> {
  return (await request.get(`${API}/api/ways`)).json();
}

async function wayOf(request: APIRequestContext, id: string): Promise<Way | undefined> {
  return (await waysOf(request)).ways.find((way) => way.id === id);
}

test.beforeEach(async ({ request }) => waysAsStarted(request));
test.afterEach(async ({ request }) => waysAsStarted(request));

/** A choice of a way's page, by the name of its group and its own. */
const choice = (page: Page, group: string, name: string) =>
  page.getByRole("group", { name: group }).getByRole("button", { name, exact: true });

async function openWay(page: Page, id: string) {
  await page.goto(`/#/settings/way/${id}`);
  await expect(page.getByRole("group", { name: t("ways.history.label") })).toBeVisible();
}

test("settings lists the four ways with their sentence, the default and their conversations", async ({ page, request }) => {
  const ways = await waysOf(request);
  await page.goto("/#/settings");
  await expect(page.getByRole("heading", { name: "Ways to play" })).toBeVisible();
  const sentences: Record<string, string> = {
    light: t("ways.summary.light"),
    balanced: t("ways.summary.balanced"),
    immersive: t("ways.summary.immersive"),
    maximum: t("ways.summary.maximum"),
  };
  for (const id of BUILT_IN) {
    const line = page.locator(`main a[href="#/settings/way/${id}"]`);
    await expect(line).toContainText(NAMES[id]);
    await expect(line).toContainText(sentences[id]);
    const count = (ways.ways.find((way) => way.id === id) as Way).conversations;
    await expect(line).toContainText(count === 1 ? "1 conversation" : `${count} conversations`);
    if (id === "balanced") await expect(line.getByText("Default", { exact: true })).toBeVisible();
    else await expect(line.getByText("Default", { exact: true })).toHaveCount(0);
  }
  // Between My AIs and the display.
  const order = await page.locator("main h2").allTextContents();
  expect(order.indexOf("Ways to play")).toBe(order.indexOf("My AIs") + 1);
});

test("a built-in changed is marked and says its own values, and a copy says its own, unmarked", async ({ page, request }) => {
  await request.put(`${API}/api/ways/balanced`, { data: { history_limit: 16 } });
  await request.post(`${API}/api/ways`, { data: { from: "immersive", name: "Night shift" } });
  await page.goto("/#/settings");
  const balanced = page.locator("main a[href='#/settings/way/balanced']");
  await expect(balanced.getByText("Modified", { exact: true })).toBeVisible();
  await expect(balanced).toContainText("Medium replies, rereads the last 16 messages, normal reminders.");
  await expect(balanced).not.toContainText(t("ways.summary.balanced"));
  const light = page.locator("main a[href='#/settings/way/light']");
  await expect(light).toContainText(t("ways.summary.light"));
  await expect(light.getByText("Modified", { exact: true })).toHaveCount(0);
  const copy = page.locator("main li a", { hasText: "Night shift" });
  await expect(copy).toContainText("Long replies, rereads the last 60 messages, rich reminders.");
  await expect(copy.getByText("Modified", { exact: true })).toHaveCount(0);

  // Its original values back, it says its own sentence again.
  await request.post(`${API}/api/ways/balanced/reset`);
  await page.reload();
  await expect(balanced).toContainText(t("ways.summary.balanced"));
  await expect(balanced.getByText("Modified", { exact: true })).toHaveCount(0);
});

// A built-in changed and a copy, in every language, on two phones at the largest text: the mark
// and the sentence of values wrap rather than slide the page sideways.
test.describe("a way changed and a copy fit settings at 390, 320 and a 32 px root", () => {
  for (const locale of ["en", "fr", "de", "es"]) {
    test(`in ${locale}`, async ({ page, request }) => {
      await request.put(`${API}/api/ways/balanced`, { data: { history_limit: 1 } });
      await request.post(`${API}/api/ways`, { data: { from: "maximum", name: "Copy" } });
      await inLocale(page, locale);
      await page.addInitScript(rootAt, "32px");
      for (const size of [{ width: 390, height: 844 }, { width: 320, height: 640 }]) {
        await page.setViewportSize(size);
        await page.goto("about:blank");
        await page.goto("/#/settings");
        const balanced = page.locator("main a[href='#/settings/way/balanced']");
        await expect(balanced).toContainText(t("ways.modified", {}, locale));
        await expect(balanced).toContainText(t("ways.made.reading_one", {}, locale));
        await expect(page.locator("main li a", { hasText: "Copy" })).toContainText(t("ways.made.readingAll", {}, locale));
        await page.waitForLoadState("networkidle");
        expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe("32px");
        expect(await misfits(page), `at ${size.width}px`).toEqual([]);
      }
    });
  }
});

test("a choice saves at a touch and the next turn plays it", async ({ page, request }) => {
  const convo = await conversationWithReply(request, { says: "rain" });
  for (let turn = 0; turn < 9; turn++) {
    await chat(request, { conversation_id: convo.id, mode: "send", content: `Turn ${turn}.` });
  }
  await openWay(page, "balanced");
  const reread = page.getByRole("group", { name: t("ways.history.label") });
  await expect(reread.getByRole("button", { name: "24", exact: true })).toHaveAttribute("aria-pressed", "true");
  await reread.getByRole("button", { name: "16", exact: true }).click();
  await expect(reread.getByText("Saved.")).toBeVisible();
  await expect(reread.getByRole("button", { name: "16", exact: true })).toHaveAttribute("aria-pressed", "true");
  expect((await wayOf(request, "balanced"))?.history_limit).toBe(16);

  await chat(request, { conversation_id: convo.id, mode: "send", content: "And now?" });
  const after = await conversation(request, convo.id);
  expect(after.messages.length).toBeGreaterThan(16);
  expect(after.messages.at(-1).meta.context.messages_included).toBe(16);
});

test("original values bring a built-in back", async ({ page, request }) => {
  await openWay(page, "balanced");
  await choice(page, t("ways.history.label"), "60").click();
  await expect.poll(async () => (await wayOf(request, "balanced"))?.overridden).toBe(true);
  await page.getByRole("button", { name: "Original values" }).click();
  await expect(choice(page, t("ways.history.label"), "24")).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => (await wayOf(request, "balanced"))?.overridden).toBe(false);
  await expect(page.getByRole("button", { name: "Original values" })).toHaveCount(0);
});

test("a copy opens, is renamed, offered to new conversations, then deleted, its conversations moving to balanced", async ({ page, request }) => {
  await openWay(page, "balanced");
  await page.getByRole("button", { name: "Make a copy" }).click();
  await expect(page).not.toHaveURL(/#\/settings\/way\/balanced$/);
  const name = page.getByRole("textbox", { name: "Name" });
  await expect(name).toHaveValue("Balanced (copy)");
  const id = decodeURIComponent(page.url().split("/settings/way/")[1]);
  expect(BUILT_IN).not.toContain(id);

  await name.fill("Night shift");
  await name.press("Enter");
  await expect(page.locator("header").getByText("Saved.")).toBeVisible();
  await expect.poll(async () => (await wayOf(request, id))?.name).toBe("Night shift");

  await page.getByRole("button", { name: t("ways.makeDefault", { name: "Night shift" }) }).click();
  await expect(page.getByText(t("ways.isDefault"))).toBeVisible();
  expect((await waysOf(request)).default).toBe(id);

  const convo = await makeConversation(request);
  expect(convo.play_style).toBe(id);

  await page.getByRole("button", { name: "Delete this way to play" }).click();
  await expect(page.getByRole("alertdialog")).toContainText(t("ways.removeConfirm_one", { name: "Balanced" }));
  await answer(page, true);
  await expect(page).toHaveURL(/#\/settings$/);
  const left = await waysOf(request);
  expect(left.ways.map((way) => way.id)).not.toContain(id);
  expect(left.default).toBe("balanced");
  expect((await conversation(request, convo.id)).play_style).toBe("balanced");
});

test("a length keeps the room it needs, and reminders bring their whole level, each saved under its own choice", async ({ page, request }) => {
  await openWay(page, "balanced");
  const reread = page.getByRole("group", { name: t("ways.history.label") });
  const length = page.getByRole("group", { name: "Reply length to aim for" });
  const reminders = page.getByRole("group", { name: t("ways.reminders.label") });

  await length.getByRole("button", { name: "Long", exact: true }).click();
  await expect(length.getByText("Saved.")).toBeVisible();
  await expect(reread.getByText("Saved.")).toHaveCount(0);
  await expect(reminders.getByText("Saved.")).toHaveCount(0);
  await expect.poll(async () => {
    const way = await wayOf(request, "balanced");
    return [way?.reply_length, way?.reply_room];
  }).toEqual(["long", 2048]);

  await reminders.getByRole("button", { name: "Rich", exact: true }).click();
  await expect(reminders.getByText("Saved.")).toBeVisible();
  await expect(reminders.getByRole("button", { name: "Rich", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => {
    const way = await wayOf(request, "balanced");
    return [way?.facts_cap, way?.max_facts, way?.lore_cap, way?.lore_share, way?.passage_cap, way?.passage_share];
  }).toEqual([4000, 120, 1600, 0.06, 3000, 0.1]);
});

test("reminders of no level show custom, pressed and not to be chosen", async ({ page, request }) => {
  await request.put(`${API}/api/ways/balanced`, { data: { max_facts: 7 } });
  await openWay(page, "balanced");
  const custom = choice(page, t("ways.reminders.label"), "Custom");
  await expect(custom).toHaveAttribute("aria-pressed", "true");
  await expect(custom).toBeDisabled();
  for (const level of ["Essentials", "Normal", "Rich", "No cap"]) {
    await expect(choice(page, t("ways.reminders.label"), level)).toHaveAttribute("aria-pressed", "false");
  }
});

test("a figure the server refuses is said under its field, which shows what is kept", async ({ page }) => {
  await openWay(page, "balanced");
  await page.getByText(t("ways.advanced")).click();
  const most = page.getByRole("textbox", { name: t("ways.exact.maxFacts") });
  await expect(most).toHaveValue("60");
  await most.fill("0");
  await most.press("Tab");
  await expect(most.locator("..").getByRole("alert")).toBeVisible();
  await expect(most).toHaveValue("60");
});

test("the history field emptied saves nothing and shows the figure kept", async ({ page, request }) => {
  await openWay(page, "balanced");
  await page.getByText(t("ways.advanced")).click();
  const saved: string[] = [];
  page.on("request", (sent) => {
    if (sent.method() === "PUT" && new URL(sent.url()).pathname.startsWith("/api/ways/")) saved.push(sent.url());
  });
  const history = page.getByRole("textbox", { name: "Messages reread (0: all)" });
  await expect(history).toHaveValue("24");
  await history.fill("");
  await history.press("Tab");
  await expect(history).toHaveValue("24");
  // Past the pause that saves what is typed: nothing went.
  await page.waitForTimeout(1000);
  expect(saved).toEqual([]);
  expect((await wayOf(request, "balanced"))?.history_limit).toBe(24);
});

test("a share is shown in whole per cent", async ({ page, request }) => {
  const copy = await (await request.post(`${API}/api/ways`, { data: { from: "balanced", name: "Seven" } })).json() as Way;
  await request.put(`${API}/api/ways/${copy.id}`, { data: { lore_share: 0.07 } });
  await openWay(page, copy.id);
  await page.getByText(t("ways.advanced")).click();
  const lore = page.getByRole("group", { name: t("ways.exact.loreCap") });
  await expect(lore.getByRole("textbox", { name: t("ways.exact.share") })).toHaveValue("7");
});

test("with a priced default ai, each way says what 100 messages cost, and the card names that ai first", async ({ page, request }) => {
  const stamp = Date.now();
  const priced = await addModel(request, {
    base_url: MOCK, model: `priced-${stamp}`, name: `Priced ${stamp}`,
    changes: { context_own: 32768, price_own_in: 0.2, price_own_out: 0.6, is_default: true },
  });
  try {
    await page.goto("/#/settings");
    for (const id of BUILT_IN) {
      await expect(page.locator(`main a[href="#/settings/way/${id}"]`)).toContainText("per 100 messages");
    }
    await openWay(page, "balanced");
    await expect(page.getByLabel("With", { exact: true }).locator("option").first()).toHaveText(priced.name);
    await expect(page.getByLabel("With", { exact: true })).toHaveValue(priced.id);
  } finally {
    await request.delete(`${API}/api/models/${priced.id}`);
    const e2e = ((await (await request.get(`${API}/api/models`)).json()) as { id: string; name: string }[])
      .find((ai) => ai.name === "e2e");
    if (e2e) await request.put(`${API}/api/models/${e2e.id}`, { data: { is_default: true } });
  }
});

test("the reading card says when the capacity is full and what light would do", async ({ page, request }) => {
  const small = await addModel(request, {
    base_url: MOCK, model: `small-${Date.now()}`, name: `Small ${Date.now()}`, changes: { context_own: 8192 },
  });
  try {
    await openWay(page, "immersive");
    await page.getByLabel("With", { exact: true }).selectOption({ label: small.name });
    await expect(page.getByText(/^Its reading capacity is full: it rereads \d+ of the 60 messages asked\./)).toBeVisible();
    await expect(page.getByText(/^In Light, it would reread \d+\.$/)).toBeVisible();
  } finally {
    await request.delete(`${API}/api/models/${small.id}`);
  }
});

test("the reading card weighs light as it is now, and says nothing of it on its own page", async ({ page, request }) => {
  const small = await addModel(request, {
    base_url: MOCK, model: `small-${Date.now()}`, name: `Small ${Date.now()}`, changes: { context_own: 8192 },
  });
  try {
    // Light made to reread fewer than Immersive fits: as shipped, it would reread more.
    await request.put(`${API}/api/ways/light`, { data: { history_limit: 4 } });
    await openWay(page, "immersive");
    await page.getByLabel("With", { exact: true }).selectOption({ label: small.name });
    await expect(page.getByText(/^Its reading capacity is full: it rereads \d+ of the 60 messages asked\./)).toBeVisible();
    await expect(page.getByText(/^In Light, it would reread/)).toHaveCount(0);

    // Light made to ask more than fits and to keep long replies: full, it rereads fewer than as
    // shipped, which its own page does not compare it with.
    await request.put(`${API}/api/ways/light`, { data: { history_limit: 60, reply_length: "long" } });
    await openWay(page, "light");
    await page.getByLabel("With", { exact: true }).selectOption({ label: small.name });
    await expect(page.getByText(/^Its reading capacity is full: it rereads \d+ of the 60 messages asked\./)).toBeVisible();
    await expect(page.getByText(/^In Light, it would reread/)).toHaveCount(0);
  } finally {
    await request.delete(`${API}/api/models/${small.id}`);
  }
});

test("old passages say when they cannot work", async ({ page }) => {
  await page.route("**/api/ways", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const served = await route.fetch();
    await route.fulfill({ response: served, json: { ...(await served.json()), passages_available: false } });
  });
  await openWay(page, "balanced");
  await page.getByText(t("ways.advanced")).click();
  await expect(page.getByText(t("ways.unavailable"))).toBeVisible();
  await expect(page.getByRole("textbox", { name: t("ways.exact.passages") })).toHaveCount(0);
  // The other figures are still there.
  await expect(page.getByRole("textbox", { name: t("ways.exact.loreCap") })).toBeVisible();
});

test("an ai sent no ceiling, with immersive offered, is told on its page and lets evermind keep the room", async ({ page, request }) => {
  const open = await addModel(request, {
    base_url: MOCK, model: `open-${Date.now()}`, name: "Open Harbour", changes: { reply_cap: { mode: "unsent" } },
  });
  try {
    await request.put(`${API}/api/ways/default`, { data: { id: "immersive" } });
    await page.goto(`/#/settings/ai/${open.id}`);
    const main = page.locator("main");
    const sentence = main.getByText(
      t("ways.longRoom.text", { name: "Open Harbour", tokens: "1,024" }),
    );
    await expect(sentence).toBeVisible();
    await main.getByRole("button", { name: t("ways.longRoom.button") }).click();
    await expect(main.getByText(t("ai.notice.capLifted", { name: "Open Harbour" }))).toBeVisible();
    await expect(sentence).toHaveCount(0);
    const ais = await (await request.get(`${API}/api/models`)).json();
    const saved = ais.find((ai: { id: string }) => ai.id === open.id);
    expect(saved.reply_cap.mode).toBe("auto");
    expect(saved.notices).toEqual([]);
  } finally {
    await request.delete(`${API}/api/models/${open.id}`);
  }
});

test("a number typed sets the cap and clears the share", async ({ page, request }) => {
  const copy = await (await request.post(`${API}/api/ways`, { data: { from: "immersive", name: "Wide" } })).json() as Way;
  // Immersive keeps both a cap and a share of the lorebook.
  expect(copy.lore_cap).not.toBeNull();
  expect(copy.lore_share).not.toBeNull();
  await openWay(page, copy.id);
  await page.getByText(t("ways.advanced")).click();
  const lore = page.getByRole("group", { name: t("ways.exact.loreCap") });
  const cap = lore.getByRole("textbox", { name: t("ways.exact.loreCap") });
  const share = lore.getByRole("textbox", { name: t("ways.exact.share") });
  await expect(share).toHaveValue("6");

  await cap.fill("1200");
  await expect.poll(async () => {
    const way = await wayOf(request, copy.id);
    return [way?.lore_cap, way?.lore_share];
  }).toEqual([1200, null]);
  await expect(share).toHaveValue("");

  await share.fill("5");
  await expect.poll(async () => {
    const way = await wayOf(request, copy.id);
    return [way?.lore_cap, way?.lore_share];
  }).toEqual([null, 0.05]);
  await expect(cap).toHaveValue("");
});

// Text at its own size and at its largest, on two phones: the choices keep whole, side by side or
// each taken to the next line, and nothing slides the page sideways.
test.describe("nothing scrolls sideways at 390, 320 and a 32 px root, the four choices in sight", () => {
  for (const locale of ["en", "fr"]) {
    test(`in ${locale}`, async ({ page }) => {
      await inLocale(page, locale);
      for (const root of ["16px", "32px"]) {
        if (root === "32px") await page.addInitScript(rootAt, root);
        for (const size of [{ width: 390, height: 844 }, { width: 320, height: 640 }]) {
          const at = `at ${size.width}px, a root of ${root}`;
          await page.setViewportSize(size);
          await page.goto("about:blank");
          await page.goto("/#/settings");
          await expect(page.locator("main a[href='#/settings/way/maximum']")).toBeVisible();
          await page.waitForLoadState("networkidle");
          expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe(root);
          expect(await misfits(page), `settings ${at}`).toEqual([]);

          await page.goto("about:blank");
          await page.goto("/#/settings/way/balanced");
          const groups = page.locator("main [role=group]:has(button[aria-pressed])");
          await expect(groups).toHaveCount(3);
          await page.waitForLoadState("networkidle");
          expect(await misfits(page), `a way's page ${at}`).toEqual([]);
          // Every choice whole on the screen: none narrower than a finger, none past an edge.
          const off = await groups.locator("button").evaluateAll((all) => all
            .map((el) => el.getBoundingClientRect())
            .filter((box) => box.left < 0 || box.right > document.documentElement.clientWidth || box.height < 44)
            .map((box) => `${Math.round(box.left)}..${Math.round(box.right)} × ${Math.round(box.height)}`));
          expect(off, `a choice cut ${at}`).toEqual([]);
          await page.locator("main details summary").click();
          await expect(page.locator("main details[open]")).toHaveCount(1);
          expect(await misfits(page), `a way's page, its exact values open, ${at}`).toEqual([]);
        }
      }
    });
  }
});

// The page of a way that no longer exists: its link back wraps at the largest text, as the other
// buttons of a way's page do.
test.describe("a way gone keeps its link back on the screen at 390, 320 and a 32 px root", () => {
  for (const locale of ["fr", "de"]) {
    test(`in ${locale}`, async ({ page }) => {
      await inLocale(page, locale);
      await page.addInitScript(rootAt, "32px");
      for (const size of [{ width: 390, height: 844 }, { width: 320, height: 640 }]) {
        await page.setViewportSize(size);
        await page.goto("about:blank");
        await page.goto("/#/settings/way/gone-way");
        await expect(page.locator("main a.btn[href='#/settings']")).toBeVisible();
        expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe("32px");
        expect(await misfits(page), `at ${size.width}px`).toEqual([]);
      }
    });
  }
});

/** Where a German word may be cut at the end of a line: between its syllables. */
const SYLLABLES: Record<string, number[]> = { Ausgewogen: [3, 5, 7] };
const cuts = (pieces: string[]) => pieces.slice(0, -1).map((_, i) => pieces.slice(0, i + 1).join("").length);

test("the box confirming a removal cuts a long german word between its syllables at 320 and a 32 px root", async ({ page, request }) => {
  const copy = await (await request.post(`${API}/api/ways`, { data: { from: "balanced", name: "Kopie" } })).json();
  const convo = await makeConversation(request);
  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { play_style: copy.id } });
  await inLocale(page, "de");
  await page.addInitScript(rootAt, "32px");
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(`/#/settings/way/${encodeURIComponent(copy.id)}`);
  // Hyphenation reads the page's language.
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  await page.getByRole("button", { name: "Diese Spielweise löschen" }).click();
  const box = page.getByRole("alertdialog");
  await expect(box).toContainText(t("ways.removeConfirm_one", { name: "Ausgewogen" }, "de"));
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe("32px");
  const pieces = await wordPieces(page, "[role=alertdialog] h2", "Ausgewogen");
  for (const at of cuts(pieces)) expect(SYLLABLES.Ausgewogen, `"Ausgewogen" drawn as ${pieces.join(" / ")}`).toContain(at);
  await box.getByRole("button", { name: "Abbrechen" }).click();
  await expect(box).toHaveCount(0);
});

/** The side gutters of the fold of exact values, its title's and its body's, in pixels: layout,
 *  not text, so they do not grow with the text and leave its words one to a line. */
const foldGutters = (page: Page) => page.locator("main details > summary, main details > div").evaluateAll((all) => all
  .flatMap((el) => [getComputedStyle(el).paddingLeft, getComputedStyle(el).paddingRight])
  .map((width) => parseFloat(width)));

/** How many pixels the card's select lacks to show the name chosen in it whole, where its row has
 *  that room to give: a select never wraps, so a name squeezed beside its label is cut. */
const selectShortBy = (page: Page, label: string) => page.getByLabel(label, { exact: true }).evaluate((select: HTMLSelectElement) => {
  const alone = select.cloneNode(false) as HTMLSelectElement;
  alone.append(select.selectedOptions[0].cloneNode(true));
  for (const [property, value] of [["width", "max-content"], ["min-width", "0"], ["max-width", "none"], ["position", "absolute"], ["visibility", "hidden"]]) {
    alone.style.setProperty(property, value, "important");
  }
  select.parentElement!.append(alone);
  const needs = alone.getBoundingClientRect().width;
  alone.remove();
  const row = select.parentElement!;
  const style = getComputedStyle(row);
  const room = row.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  return Math.max(0, Math.round(Math.min(needs, room) - select.getBoundingClientRect().width));
});

// The fold's gutters and the AI named on the card, at the largest text on the narrowest phone: a
// gutter in rem would leave the fold's words one to a line, a select beside its label would cut the name.
test.describe("the exact values keep their gutters and the card's ai its name at 390, 320 and a 32 px root", () => {
  for (const locale of ["en", "fr"]) {
    test(`in ${locale}`, async ({ page, request }) => {
      const stamp = Date.now();
      const ais = [
        await addModel(request, { base_url: MOCK, model: `big-${stamp}`, name: "Big priced" }),
        await addModel(request, { base_url: MOCK, model: `long-${stamp}`, name: "Small one with a rather long name for its line" }),
      ];
      await inLocale(page, locale);
      try {
        for (const root of ["16px", "32px"]) {
          if (root === "32px") await page.addInitScript(rootAt, root);
          for (const size of [{ width: 390, height: 844 }, { width: 320, height: 640 }]) {
            const at = `at ${size.width}px, a root of ${root}`;
            await page.setViewportSize(size);
            await page.goto("about:blank");
            await page.goto("/#/settings/way/balanced");
            await expect(page.locator("main [role=group]:has(button[aria-pressed])")).toHaveCount(3);
            expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe(root);
            for (const ai of ais) {
              await page.getByLabel(locale === "fr" ? "Avec" : "With", { exact: true }).selectOption({ label: ai.name });
              expect(await selectShortBy(page, locale === "fr" ? "Avec" : "With"), `${ai.name} on the card ${at}`).toBe(0);
            }
            await page.locator("main details summary").click();
            await expect(page.locator("main details[open]")).toHaveCount(1);
            expect(Math.max(...await foldGutters(page)), `the exact values' gutters ${at}`).toBeLessThanOrEqual(16);
          }
        }
      } finally {
        for (const ai of ais) await request.delete(`${API}/api/models/${ai.id}`);
      }
    });
  }
});
