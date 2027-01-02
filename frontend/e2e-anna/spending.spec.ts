import { expect, test, type Locator, type Page } from "@playwright/test";
import { answer, makeConversation, open, openPanel, openTab, scriptModel, seed, send, spent, storedUnder } from "./fixtures";

/** What the calls of this edition cost, in Energy: said beside the conversation they were for, reply after
 *  reply, and kept once it is deleted, under no name when that is asked for. */

/** 0.303354 Energy, for these counts at the price the stand-in host lists. */
const counted = { pieces: ["Fresh ", "bread."], firstAfter: 300, usage: { prompt: 2_091, completion: 83 } };

/** The storage in this page: it answers nothing about Spending until it is `released`; or it `refuses`, as
 *  full, what would write it, or as unreachable what would list it; or it does as it should. */
async function storage(page: Page, does: "waits" | "isFull" | "isGone" | "answers"): Promise<void> {
  await page.evaluate((does) => {
    const { host } = window.evermindFake!;
    const held = window as unknown as { released?: () => void; asked: string[] };
    const wait = does === "waits" ? new Promise<void>((resolve) => (held.released = resolve)) : undefined;
    held.asked = [];
    host.beforeCall = (call, key) => {
      held.asked.push(`${call} ${key}`);
      if (!key.startsWith("spend/")) return;
      if (does === "isFull" && call === "set") host.failNext("set", "quota_exceeded");
      if (does === "isGone" && call === "list") host.failNext("list", "transport");
      return wait;
    };
  }, does);
}
const released = (page: Page) => page.evaluate(() => (window as unknown as { released: () => void }).released());
/** The storage takes `taken` keys of Spending away, then refuses: no more of them, and with `nothingMore` not
 *  even a listing. */
async function refusesAfter(page: Page, taken: number, nothingMore = false): Promise<void> {
  await page.evaluate(({ taken, nothingMore }) => {
    const { host } = window.evermindFake!;
    let gone = 0;
    host.beforeCall = (call, key) => {
      if (!key.startsWith("spend/")) return;
      if (call === "delete" && gone++ >= taken) host.failNext("delete", "quota_exceeded");
      if (call === "list" && nothingMore && gone > 0) host.failNext("list", "transport");
    };
  }, { taken, nothingMore });
}
/** What the page has asked of the storage since it was last told what to do. */
const asked = (page: Page) => page.evaluate(() => (window as unknown as { asked: string[] }).asked);
/** A press where the element is, whether or not it hears one. */
const press = (button: Locator) => button.click({ force: true });
/** Whether a window keeps the page behind it out of reach: a browser closes one by itself at a second Escape. */
const holds = (window: Locator) => expect.poll(() => window.evaluate((shown) => shown.matches(":modal"))).toBe(true);

async function conversationSpent(page: Page, days: number, costs: number[] = []) {
  const convo = await makeConversation(page);
  await spent(page, { id: convo.id, title: convo.title ?? "", character: { id: convo.character_id, name: "Vane" } }, days, costs);
  return convo;
}

test("a conversation says what it has cost, reply after reply, and deleted without its name it has cost the same", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const convo = await makeConversation(page);
  await scriptModel(page, "run", [counted, counted]);
  await open(page, `/chat/${convo.id}`);
  await openPanel(page);
  const said = page.locator("[data-spent-line]");
  await expect(said).toHaveCount(0);
  await send(page, "Is there bread?", 3);
  await openPanel(page);
  await expect(said).toContainText(/\b0\.30\sEnergy/);
  await send(page, "And cake?", 5);
  await openPanel(page);
  await expect(said).toContainText(/\b0\.61\sEnergy/);

  await open(page, "/chat");
  const row = page.locator(`main a[href$="/chat/${convo.id}"]`);
  await row.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("alertdialog").locator("label", { hasText: "Do not keep its name there" }).click();
  await answer(page, true);
  await expect(row).toHaveCount(0);
  await open(page, "/spending?cut=conversation");
  await expect(page.locator("[data-total]")).toContainText(/\b0\.61\sEnergy/);
  await expect(page.locator("[data-cut-list]")).toContainText("Deleted conversation");
  await expect(page.locator("[data-cut-list]")).not.toContainText("Is there bread?");
  expect(errors).toEqual([]);
});

test("a reply whose line the storage would not take as it ended is counted once the storage answers, with no other call made", async ({ page }) => {
  const convo = await makeConversation(page);
  const slow = { ...counted, pieces: Array.from({ length: 10 }, (_, n) => `Word ${n + 1}. `), every: 300 };
  await scriptModel(page, "run", [counted, slow]);
  await page.clock.install();
  await open(page, `/chat/${convo.id}`);
  await send(page, "Is there bread?", 3);
  await page.locator("textarea").first().fill("And cake?");
  await page.getByTitle("Send", { exact: true }).click();
  await expect(page.locator(".msg-body").last()).toContainText("Word 8.");
  // The storage answers nothing for a quarter of a minute as the reply ends: long enough for its line to be given up.
  const cut = (on: boolean) => page.evaluate((on) => {
    const { host } = window.evermindFake!;
    host.beforeCall = on ? (call) => host.failNext(call, "transport") : null;
  }, on);
  await cut(true);
  await page.clock.runFor(15_000);
  await cut(false);
  await expect(page.locator("[data-message-id]")).toHaveCount(5);
  await expect(page.locator("[data-message-id]").last()).toContainText("Word 10.");

  await open(page, "/spending?cut=use");
  await expect(page.locator("[data-total]")).toHaveText("0.61 Energy");
  await expect(page.locator("[data-cut-list]")).toContainText("2 calls");
  await open(page, `/chat/${convo.id}`);
  await openPanel(page);
  await expect(page.locator("[data-spent-line]")).toHaveText("This conversation: 0.61 Energy since the start");
});

test("a panel left open follows a reply reloaded then stopped, and what another window adds", async ({ page }, info) => {
  test.skip(info.project.name === "phone", "The panel stands over the box there, and is closed to write.");
  const convo = await makeConversation(page);
  const long = { pieces: Array.from({ length: 60 }, (_, n) => `Word ${n + 1}. `), firstAfter: 200, every: 150, usage: counted.usage };
  await scriptModel(page, "run", [counted, long, counted, counted, counted]);
  await open(page, `/chat/${convo.id}`);
  await openPanel(page);
  const said = page.locator("[data-spent-line]");
  const amountIn = async (words: Locator) => Number((await words.innerText()).match(/([\d.]+)\sEnergy/)?.[1] ?? 0);
  /** Waits for the panel to say more than `before`: what a window just opened on Spending says. */
  const moved = async (before: number) => {
    await expect.poll(() => amountIn(said), { timeout: 20_000 }).toBeGreaterThan(before);
    const other = await openTab(page);
    await open(other, "/spending?per=all");
    await expect(other.locator("[data-total]")).toBeVisible();
    const amount = await amountIn(said);
    expect(await amountIn(other.locator("[data-total]"))).toBe(amount);
    await other.close();
    return amount;
  };
  await send(page, "One.", 3);
  const one = await moved(0);

  await page.locator("textarea").first().fill("Two.");
  await page.getByTitle("Send", { exact: true }).click();
  await expect(page.locator(".msg-body").last()).toContainText("Word 2.");
  await page.reload();
  await openPanel(page);
  await expect.poll(() => amountIn(said)).toBe(one);
  await page.getByTitle("Stop generation").click();
  await expect(page.getByTitle("Stop generation")).toHaveCount(0);
  // Nothing more is done here: that end could not say what it cost, and the line is read again.
  const stopped = await moved(one);
  await send(page, "Three.", 7);
  const three = await moved(stopped);
  expect(three - stopped).toBeCloseTo(one, 1);

  const tab = await openTab(page);
  await expect(tab.locator("[data-message-id]")).toHaveCount(7);
  await send(tab, "From another window.", 9);
  await tab.close();
  await page.bringToFront();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.locator("[data-message-id]")).toHaveCount(9);
  await send(page, "Five.", 11);
  expect(await moved(three + one + 0.1) - three).toBeCloseTo(2 * one, 1);
});

test("a conversation deleted without its name shows that it goes for as long as it takes, hears nothing meanwhile, and is gone when its window is", async ({ page }) => {
  const convo = await conversationSpent(page, 20);
  await open(page, "/chat");
  const row = page.locator(`main a[href$="/chat/${convo.id}"]`);
  const box = page.getByRole("alertdialog");
  const tick = box.getByRole("checkbox");
  const yes = box.getByRole("button").last();
  await row.getByRole("button", { name: "Delete", exact: true }).click();
  await box.locator("label").click();
  await expect(tick).toBeChecked();
  await storage(page, "waits");
  await page.waitForTimeout(600);
  await yes.click();
  await expect(yes).toHaveAttribute("aria-busy", "true");
  await expect(yes.locator("svg")).toBeVisible();
  await expect(yes).toBeFocused();
  await expect(box.getByRole("button", { name: "Close" })).toHaveAttribute("aria-disabled", "true");
  await expect.poll(() => asked(page)).toContain("list spend/");
  const once = await asked(page);
  // Neither the yes again, the no, the tick, the cross, Escape nor a press beside it.
  await press(yes);
  await press(box.getByRole("button", { name: "Cancel" }));
  await press(box.locator("label"));
  await press(box.getByRole("button", { name: "Close" }));
  for (let n = 0; n < 3; n++) await page.keyboard.press("Escape");
  await holds(box);
  await expect(yes).toBeFocused();
  await page.mouse.click(4, 4);
  await expect(box).toBeVisible();
  await expect(tick).toBeChecked();
  await expect(row).toBeAttached();
  expect(await asked(page)).toEqual(once);
  await released(page);
  await expect(box).toHaveCount(0);
  await expect(row).toHaveCount(0);
  await storage(page, "answers");
  await open(page, "/spending?cut=conversation");
  await expect(page.locator("[data-cut-list]")).toContainText("Deleted conversation");
});

for (const what of ["conversation", "card"] as const) {
  test(`a ${what} whose name cannot be taken away says so in its window, is not deleted, and can be asked again`, async ({ page }) => {
    const convo = await conversationSpent(page, 3);
    const row = page.locator(`main a[href$="/chat/${convo.id}"]`);
    const remove = row.getByRole("button", { name: "Delete", exact: true });
    const deletes = what === "conversation" ? remove : page.getByRole("button", { name: "Delete", exact: true });
    await open(page, what === "conversation" ? "/chat" : `/characters/${convo.character_id}/edit`);
    const box = page.getByRole("alertdialog");
    await deletes.click();
    await box.locator("label").click();
    await storage(page, "isFull");
    await page.waitForTimeout(600);
    const yes = box.getByRole("button").last();
    // Changed elsewhere meanwhile: what it says by then is read again with the refusal.
    const tab = await page.context().newPage();
    await seed(tab, ({ data }, id) => data.conversations.update(id, { title: "Renamed elsewhere" }), convo.id);
    await tab.close();
    await yes.click();
    await expect(box.getByRole("alert")).toContainText("Your storage is full.");
    await expect(yes).not.toHaveAttribute("aria-busy", "true");
    await expect(yes).toBeFocused();
    expect(await storedUnder(page, `c/${convo.id}`)).not.toEqual([]);
    await answer(page, false);
    if (what === "conversation") {
      await expect(row).toContainText("Renamed elsewhere");
      // Its window said it: its row does not.
      await expect(row.getByRole("alert")).toHaveCount(0);
    }
    else await expect(page).toHaveURL(/\/edit$/);
    await open(page, `/chat/${convo.id}`);
    await expect(page.locator("[data-message-id]")).toHaveCount(1);

    // Asked again with room made, the window of the failure still open.
    await open(page, what === "conversation" ? "/chat" : `/characters/${convo.character_id}/edit`);
    // What was typed of a card goes with her, and holds nobody back on her page.
    if (what === "card") await page.locator("main input.field").first().fill("Vane, unsaved");
    await deletes.click();
    await box.locator("label").click();
    await storage(page, "isFull");
    await page.waitForTimeout(600);
    await yes.click();
    await expect(box.getByRole("alert")).toBeVisible();
    // What refused it is said no more while it is asked again.
    await storage(page, "waits");
    await yes.click();
    await expect(yes).toHaveAttribute("aria-busy", "true");
    await expect(box.getByRole("alert")).toHaveCount(0);
    await released(page);
    await expect(box).toHaveCount(0);
    await expect.poll(() => storedUnder(page, `c/${convo.id}`)).toEqual([]);
    if (what === "card") await expect(page).not.toHaveURL(/\/edit$/);
  });
}

test("the file shows that it is being made, says what refuses it until it is asked again, and comes", async ({ page }) => {
  await conversationSpent(page, 3);
  await open(page, "/spending");
  await expect(page.locator("[data-total]")).toContainText("Energy");
  const file = page.getByRole("button", { name: "Export (CSV)" });
  /** How wide the two buttons are, and how far apart, wherever the page has scrolled to. */
  const places = async () => {
    const [a, b] = await Promise.all([file, page.getByRole("button", { name: "Clear the history…" })].map((button) => button.boundingBox()));
    return [a!.width, b!.width, b!.x - a!.x, b!.y - a!.y];
  };
  const before = await places();
  await storage(page, "waits");
  await file.click();
  await expect(file).toHaveAttribute("aria-busy", "true");
  await expect(file.locator("svg")).toBeVisible();
  // Its spinner moves nothing, and the focus stays.
  expect(await places()).toEqual(before);
  await expect(file).toBeFocused();
  // Asked once, however often it is pressed.
  const files: string[] = [];
  page.on("download", (download) => files.push(download.suggestedFilename()));
  await press(file);
  const came = page.waitForEvent("download");
  await released(page);
  expect((await came).suggestedFilename()).toMatch(/^evermind-spending-.*\.csv$/);
  await expect(page.locator("main").getByRole("status")).toContainText("File saved:");
  await expect(file).not.toHaveAttribute("aria-busy", "true");
  expect(files).toHaveLength(1);

  await storage(page, "isGone");
  await file.click();
  const refused = page.getByRole("alert").filter({ hasText: "Anna's storage is not answering." });
  await expect(refused).toBeVisible();
  // Longer than a word in passing stays.
  await page.waitForTimeout(4_500);
  await expect(refused).toBeVisible();
  await storage(page, "answers");
  const again = page.waitForEvent("download");
  await file.click();
  await again;
  await expect(refused).toHaveCount(0);
});

test("Spending since the start shows that it is read, and says what refuses it with a way to read it again", async ({ page }) => {
  await conversationSpent(page, 3);
  await open(page, "/spending?per=30");
  const total = page.locator("[data-total]");
  await expect(total).toContainText("Energy");
  await storage(page, "waits");
  await page.getByRole("button", { name: "Since the start" }).click();
  await expect(page.locator("main [aria-busy=true]")).toContainText("Loading…");
  await expect(total).toHaveCount(0);
  await released(page);
  await expect(total).toBeVisible();

  await storage(page, "isGone");
  await page.getByRole("button", { name: "7 days" }).click();
  const refused = page.getByRole("alert").filter({ hasText: "Anna's storage is not answering." });
  await expect(refused).toBeVisible();
  await expect(total).toHaveCount(0);
  await storage(page, "answers");
  await refused.getByRole("button", { name: "Reload" }).click();
  await expect(total).toBeVisible();
  await expect(refused).toHaveCount(0);
});

test("a clear shows that it counts, and says what refuses the count with a way to ask for it again", async ({ page }) => {
  await conversationSpent(page, 3);
  await open(page, "/spending");
  await expect(page.locator("[data-total]")).toContainText("Energy");
  const sheet = page.getByRole("dialog");
  const clear = sheet.getByRole("button", { name: "Clear", exact: true });
  await page.getByRole("button", { name: "Clear the history…" }).click();
  await storage(page, "waits");
  await sheet.getByRole("radio", { name: "Everything" }).click();
  await expect(sheet.locator("[aria-busy=true]")).toContainText("Loading…");
  await expect(clear).toBeDisabled();
  await released(page);
  await expect(sheet).toContainText("12 calls, from");
  await expect(sheet).toContainText("Your conversations and your characters stay as they are.");
  await expect(sheet.locator("[aria-busy=true]")).toHaveCount(0);
  await expect(clear).toBeEnabled();

  await sheet.getByRole("button", { name: "Cancel" }).click();
  await storage(page, "isGone");
  await page.getByRole("button", { name: "Clear the history…" }).click();
  await sheet.getByRole("radio", { name: "Everything" }).click();
  await expect(sheet.getByRole("alert")).toContainText("Anna's storage is not answering.");
  await expect(clear).toBeDisabled();
  await storage(page, "answers");
  await sheet.getByRole("alert").getByRole("button", { name: "Reload" }).click();
  await expect(sheet).toContainText("12 calls, from");
  await expect(sheet.getByRole("alert")).toHaveCount(0);
});

test("the name a deleted conversation left shows that it goes, and says what keeps it", async ({ page }) => {
  await conversationSpent(page, 3);
  await open(page, "/spending?cut=conversation");
  await page.locator("[data-cut-list]").getByRole("button", { name: /Long gone/ }).click();
  const forget = page.getByRole("button", { name: "Forget this name" });
  await expect(forget).toBeVisible();
  await storage(page, "isFull");
  await forget.click();
  await expect(page.locator("[data-line-detail]").getByRole("alert")).toContainText("Your storage is full.");
  const wide = (await forget.boundingBox())!.width;
  await storage(page, "waits");
  await forget.click();
  await expect(forget).toHaveAttribute("aria-busy", "true");
  await expect(forget.locator("svg")).toBeVisible();
  expect((await forget.boundingBox())!.width).toBe(wide);
  await expect(forget).toBeFocused();
  await released(page);
  await expect(forget).toHaveCount(0);
  await expect(page.locator("[data-cut-list]")).not.toContainText("Long gone");
});

test("settings lead to Spending from the first, its amount in the place kept for it", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await conversationSpent(page, 2);
  await open(page, "/chat");
  const line = page.locator("[data-spent-line]");
  const heading = page.getByRole("heading", { name: "Spending", exact: true });
  const settings = page.locator("nav a[href$='/settings']:visible").first();
  /** Where the line is, how high, and where what comes after it begins. */
  const places = async () => {
    const [box, next] = await Promise.all([line.boundingBox(), page.getByRole("heading", { name: "Ways to play" }).boundingBox()]);
    return [box!.y, box!.height, next!.y];
  };
  await storage(page, "waits");
  await settings.click();
  await expect(heading).toBeVisible();
  await expect(line).toHaveText("Loading…");
  await expect(line).toHaveAttribute("href", /#\/spending\?per=30$/);
  await expect(page.getByRole("heading", { name: "Ways to play" })).toBeVisible();
  // Their entrance over.
  await page.waitForTimeout(700);
  const waiting = await places();
  await released(page);
  // Two replies and two drafts, 83.35 Energy; and two calls at a price nobody knows.
  await expect(line).toHaveText(/^83\.35\sEnergy \+ 2 calls at an unknown price in the last 30 days$/);
  expect(await places()).toEqual(waiting);
  await line.click();
  await expect(page).toHaveURL(/#\/spending\?per=30$/);
  await expect(page.locator("[data-total]")).toContainText(/83\.35\sEnergy/);

  // Refused, it still leads there, and says that its amount could not be read.
  await storage(page, "isGone");
  await settings.click();
  await expect(line).toHaveText("The amount could not be read.");
  await expect(heading).toBeVisible();
  expect(await places()).toEqual(waiting);
  await storage(page, "answers");
  await line.click();
  await expect(page.locator("[data-total]")).toContainText(/83\.35\sEnergy/);
});

test("what could not be read in settings is asked again with the rest of them", async ({ page }) => {
  await conversationSpent(page, 2);
  await open(page, "/chat");
  await page.evaluate(() => {
    const { host } = window.evermindFake!;
    host.beforeCall = (call) => {
      if (call === "list" || call === "get") host.failNext(call, "transport");
    };
  });
  await page.locator("nav a[href$='/settings']:visible").first().click();
  const line = page.locator("[data-spent-line]");
  const refused = page.getByRole("alert").filter({ hasText: "Anna's storage is not answering." });
  await expect(refused).toBeVisible();
  await expect(line).toHaveText("The amount could not be read.");
  await storage(page, "answers");
  await refused.getByRole("button", { name: "Reload" }).click();
  await expect(line).toContainText("Energy");
});

test("a conversation whose messages take less than they did says so, and gives no reason for them to take more", async ({ page }) => {
  const convo = await conversationSpent(page, 20, [0.64, 0.64]);
  const detail = page.locator("[data-line-detail]");
  await open(page, `/spending?cut=conversation&key=${convo.id}`);
  await expect(detail).toContainText(/A message took 41\.\d\d\sEnergy at the start; it takes 0\.64\sEnergy now\./);
  await expect(detail).not.toContainText("the longer it grows");
  const other = await conversationSpent(page, 20);
  await open(page, `/spending?cut=conversation&key=${other.id}`);
  await page.reload();
  await expect(detail).toContainText("Each message sends the reread story again: the longer it grows, the more Energy a message takes.");
});

test("once a clear is over, the period shows that it is read again, and none of what was cleared", async ({ page }) => {
  await conversationSpent(page, 3);
  await open(page, "/spending?per=30");
  const total = page.locator("[data-total]");
  await expect(total).toContainText("Energy");
  const sheet = page.getByRole("dialog");
  await page.getByRole("button", { name: "Clear the history…" }).click();
  await sheet.getByRole("radio", { name: "Everything" }).click();
  await expect(sheet).toContainText("12 calls, from");
  // What the period lists, a month at a time, is not answered until released: the clear itself goes on.
  await page.evaluate(() => {
    const held = window as unknown as { released?: () => void };
    const wait = new Promise<void>((resolve) => (held.released = resolve));
    window.evermindFake!.host.beforeCall = (call, key) => (call === "list" && /^spend\/\d{4}-\d\d-$/.test(key) ? wait : undefined);
  });
  await sheet.getByRole("button", { name: "Clear", exact: true }).click();
  await expect(page.locator("main").getByRole("status")).toContainText("History cleared: 12 calls.");
  await expect(page.locator("main [aria-busy=true]")).toContainText("Loading…");
  await expect(total).toHaveCount(0);
  await expect(page.locator("[data-cut-list]")).toHaveCount(0);
  await released(page);
  await expect(total).toHaveText("0 Energy");
});

test("a clear is held until it is over, then says what went", async ({ page }) => {
  await conversationSpent(page, 3);
  await open(page, "/spending");
  await expect(page.locator("[data-total]")).toContainText("Energy");
  const sheet = page.getByRole("dialog");
  const [clear, cancel, cross] = [sheet.getByRole("button", { name: "Clear", exact: true }), sheet.getByRole("button", { name: "Cancel" }), sheet.getByRole("button", { name: "Close" })];
  await page.getByRole("button", { name: "Clear the history…" }).click();
  await sheet.getByRole("radio", { name: "Everything" }).click();
  await expect(sheet).toContainText("12 calls, from");
  const wide = (await clear.boundingBox())!.width;
  await storage(page, "waits");
  await clear.click();
  await expect(clear).toHaveAttribute("aria-busy", "true");
  await expect(clear.locator("svg")).toBeVisible();
  await expect(clear).toBeFocused();
  expect((await clear.boundingBox())!.width).toBe(wide);
  for (const button of [cancel, cross]) {
    await expect(button).toHaveAttribute("aria-disabled", "true");
    await press(button);
  }
  await press(clear);
  await press(sheet.getByRole("radio", { name: "Before" }));
  for (let n = 0; n < 3; n++) await page.keyboard.press("Escape");
  await holds(sheet);
  await expect(clear).toBeFocused();
  await page.mouse.click(4, 4);
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole("radio", { name: "Everything" })).toBeChecked();
  await released(page);
  await expect(sheet).toHaveCount(0);
  await expect(page.locator("main").getByRole("status")).toContainText("History cleared: 12 calls.");
  await expect(page.locator("[data-total]")).toContainText(/^0\sEnergy$/);
});

test("a clear refused part-way says so, counts what is left, and has the page read it again", async ({ page }) => {
  await conversationSpent(page, 5);
  await open(page, "/spending");
  const total = page.locator("[data-total]");
  const sheet = page.getByRole("dialog");
  const clear = sheet.getByRole("button", { name: "Clear", exact: true });
  await expect(total).toContainText("Energy");
  const before = await total.innerText();
  await page.getByRole("button", { name: "Clear the history…" }).click();
  await sheet.getByRole("radio", { name: "Everything" }).click();
  await expect(sheet).toContainText("20 calls, from");

  // Refused before anything went: the storage's own sentence, alone.
  await refusesAfter(page, 0);
  await clear.click();
  await expect(sheet.getByRole("alert")).toHaveText(/^Your storage is full\./);
  await expect(clear).toBeFocused();
  await expect(sheet).toContainText("20 calls, from");

  await refusesAfter(page, 2);
  await clear.click();
  await expect(sheet.getByRole("alert")).toHaveText(/^The history was not cleared entirely\. Your storage is full\./);
  await expect(sheet).toContainText("12 calls, from");
  await expect(clear).toBeEnabled();
  // All it says leaves its buttons within reach, under the largest text on a small phone too.
  const size = page.viewportSize()!;
  const root = (font: string) => page.evaluate((font) => (document.documentElement.style.fontSize = font), font);
  await page.setViewportSize({ width: 320, height: 640 });
  await root("32px");
  await clear.scrollIntoViewIfNeeded();
  await expect(clear).toBeInViewport({ ratio: 1 });
  await root("");
  await page.setViewportSize(size);
  // Another choice starts anew.
  await sheet.getByRole("radio", { name: "Before" }).click();
  await expect(sheet.getByRole("alert")).toHaveCount(0);
  await sheet.getByRole("button", { name: "Cancel" }).click();
  await expect(total).toContainText("Energy");
  expect(await total.innerText()).not.toBe(before);
  const left = await total.innerText();
  await page.reload();
  await expect(total).toHaveText(left);

  // What is left could not be counted: its count can be asked for again.
  await page.getByRole("button", { name: "Clear the history…" }).click();
  await sheet.getByRole("radio", { name: "Everything" }).click();
  await expect(sheet).toContainText("12 calls, from");
  await refusesAfter(page, 1, true);
  await clear.click();
  const reload = sheet.getByRole("alert").getByRole("button", { name: "Reload" });
  await expect(reload).toBeVisible();
  await storage(page, "answers");
  await reload.click();
  await expect(sheet).toContainText("8 calls, from");
  await expect(sheet.getByRole("alert")).toHaveText("The history was not cleared entirely.");
  // Refused, it left nothing all the same: it is done.
  await page.evaluate(() => {
    const { host } = window.evermindFake!;
    host.beforeCall = (call, key) => {
      if (call === "delete" && key.startsWith("spend/")) host.failNext("delete", "quota_exceeded", { applied: true });
    };
  });
  await clear.click();
  await expect(sheet).toHaveCount(0);
  await expect(page.locator("main").getByRole("status")).toContainText("History cleared: 8 calls.");
  await expect(total).toContainText(/^0\sEnergy$/);
});

test("a clear whose window was left goes on: what refuses it is said where the page begins, until it is asked again", async ({ page }) => {
  await conversationSpent(page, 5);
  await page.clock.install();
  await open(page, "/settings");
  await page.locator("[data-spent-line]").click();
  const total = page.locator("[data-total]");
  const sheet = page.getByRole("dialog");
  const clear = sheet.getByRole("button", { name: "Clear", exact: true });
  const begin = async () => {
    await expect(total).toContainText("Energy");
    await page.getByRole("button", { name: "Clear the history…" }).click();
    await sheet.getByRole("radio", { name: "Everything" }).click();
    await expect(sheet).toContainText("calls, from");
    await storage(page, "waits");
    await clear.click();
    await expect(clear).toHaveAttribute("aria-busy", "true");
  };
  const go = () => page.evaluateHandle(() => (window as unknown as { released: () => void }).released);
  const partly = page.getByRole("alert").filter({ hasText: /^The history was not cleared entirely\. Your storage is full\./ });

  // The page left, its refusal waits for it to be back.
  await begin();
  await page.goBack();
  await expect(page).toHaveURL(/\/settings$/);
  let release = await go();
  await refusesAfter(page, 2);
  await release.evaluate((released) => released());
  await page.clock.runFor(2_000);
  await page.locator("[data-spent-line]").click();
  await expect(partly).toBeInViewport({ ratio: 1 });

  // A storage that answers nothing holds the window for half a minute, then it can be left.
  await begin();
  await expect(partly).toHaveCount(0);
  await page.clock.runFor(29_000);
  await expect(sheet.getByRole("button", { name: "Cancel" })).toHaveAttribute("aria-disabled", "true");
  await page.clock.runFor(2_000);
  await expect(sheet.getByRole("button", { name: "Cancel" })).toHaveCount(0);
  const [cross, leave] = [sheet.getByRole("button", { name: "Close" }).first(), sheet.getByRole("button", { name: "Close" }).last()];
  for (const button of [cross, leave]) await expect(button).not.toHaveAttribute("aria-disabled", "true");
  await expect(clear).toHaveAttribute("aria-busy", "true");
  await leave.click();
  await expect(sheet).toHaveCount(0);
  await expect(partly).toHaveCount(0);
  release = await go();
  await refusesAfter(page, 1);
  await release.evaluate((released) => released());
  await page.clock.runFor(2_000);
  await expect(partly).toBeInViewport({ ratio: 1 });

  // One that ends while the person is elsewhere moves nothing there.
  await begin();
  await page.goBack();
  const scrolled = () => page.evaluate(() => document.querySelector("main")!.scrollTop + window.scrollY);
  await page.evaluate(() => {
    document.querySelector("main")!.scrollTo(0, 400);
    window.scrollTo(0, 400);
  });
  const down = await scrolled();
  expect(down).toBeGreaterThan(0);
  release = await go();
  await storage(page, "answers");
  await release.evaluate((released) => released());
  await expect.poll(() => page.evaluate(() => window.evermindFake!.store.dump().includes('"spend/2'))).toBe(false);
  await page.clock.runFor(2_000);
  expect(await scrolled()).toBe(down);
});

test("a deletion that nobody answers holds its window for half a minute, then can be left", async ({ page }) => {
  const convo = await conversationSpent(page, 3);
  await page.clock.install();
  await open(page, "/chat");
  const row = page.locator(`main a[href$="/chat/${convo.id}"]`);
  const box = page.getByRole("alertdialog");
  await row.getByRole("button", { name: "Delete", exact: true }).click();
  await box.locator("label").click();
  await storage(page, "waits");
  await page.clock.runFor(600);
  await box.getByRole("button", { name: "Delete" }).click();
  await page.clock.runFor(29_000);
  await expect(box.getByRole("button", { name: "Cancel" })).toHaveAttribute("aria-disabled", "true");
  await page.clock.runFor(2_000);
  await expect(box.getByRole("button", { name: "Cancel" })).toHaveCount(0);
  await box.getByRole("button", { name: "Close" }).last().click();
  await expect(box).toHaveCount(0);
  await expect(row).toBeVisible();
  await released(page);
  await expect(row).toHaveCount(0);
});

test("a deletion goes on when its window is left: the list on screen hears of its end, and its draft goes too", async ({ page }) => {
  const convo = await conversationSpent(page, 3);
  await open(page, `/chat/${convo.id}`);
  await page.locator("textarea").first().fill("I was about to say");
  const drafted = () => page.evaluate(() => window.evermindFake!.store.dump().includes("I was about to say"));
  await expect.poll(drafted).toBe(true);
  const at = (name: string) => page.locator(`nav a[href$='${name}']:visible`).first();
  const row = page.locator(`main a[href$="/chat/${convo.id}"]`);
  const box = page.getByRole("alertdialog");
  await open(page, "/settings");
  await at("/chat").click();
  await row.getByRole("button", { name: "Delete", exact: true }).click();
  await box.locator("label").click();
  await storage(page, "waits");
  await page.waitForTimeout(600);
  await box.getByRole("button").last().click();
  await page.goBack();
  await expect(box).toHaveCount(0);
  await expect(page).toHaveURL(/\/settings$/);
  await at("/chat").click();
  await expect(row).toBeVisible();
  // It leaves the list at once, however long the list takes to be read again.
  const go = await page.evaluateHandle(() => (window as unknown as { released: () => void }).released);
  await page.evaluate(() => {
    window.evermindFake!.host.beforeCall = (call, key) => (call === "list" && key === "c/" ? new Promise(() => {}) : undefined);
  });
  await go.evaluate((released) => released());
  await expect(row).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await storage(page, "answers");

  // Left for good, its draft goes all the same: no list is read again here.
  const other = await conversationSpent(page, 3);
  await open(page, `/chat/${other.id}`);
  await page.locator("textarea").first().fill("I was about to say");
  await expect.poll(drafted).toBe(true);
  await open(page, "/settings");
  await at("/chat").click();
  await page.locator(`main a[href$="/chat/${other.id}"]`).getByRole("button", { name: "Delete", exact: true }).click();
  await box.locator("label").click();
  await storage(page, "waits");
  await page.waitForTimeout(600);
  await box.getByRole("button").last().click();
  await page.goBack();
  await expect(page).toHaveURL(/\/settings$/);
  await released(page);
  await expect.poll(drafted).toBe(false);
});

for (const back of ["before", "after"] as const) {
  test(`a deletion refused ${back} the list is back says so on its row, its window gone`, async ({ page }) => {
    const convo = await conversationSpent(page, 3);
    const at = (name: string) => page.locator(`nav a[href$='${name}']:visible`).first();
    const row = page.locator(`main a[href$="/chat/${convo.id}"]`);
    const box = page.getByRole("alertdialog");
    await open(page, "/settings");
    await at("/chat").click();
    await row.getByRole("button", { name: "Delete", exact: true }).click();
    await box.locator("label").click();
    await storage(page, "waits");
    await page.waitForTimeout(600);
    await box.getByRole("button").last().click();
    await page.goBack();
    await expect(box).toHaveCount(0);
    const refuse = async () => {
      const go = await page.evaluateHandle(() => (window as unknown as { released: () => void }).released);
      await storage(page, "isFull");
      await go.evaluate((released) => released());
    };
    if (back === "after") {
      await refuse();
      await page.waitForTimeout(800);
    }
    await at("/chat").click();
    await expect(row).toBeVisible();
    if (back === "before") {
      await expect(row.getByRole("alert")).toHaveCount(0);
      await refuse();
    }
    await expect(row.getByRole("alert")).toContainText("Your storage is full.");
    await storage(page, "answers");
    await row.click();
    await expect(page.locator("[data-message-id]")).toHaveCount(1);
  });
}

test("a card's deletion that ends once its window was left takes her from the gallery and from her page, and its refusal is said there", async ({ page }) => {
  const convo = await conversationSpent(page, 3);
  const box = page.getByRole("alertdialog");
  const tile = page.getByRole("heading", { name: "Vane" });
  const refused = page.getByRole("alert").filter({ hasText: "Your storage is full." });
  const begin = async () => {
    await open(page, "/");
    await open(page, `/characters/${convo.character_id}`);
    await page.getByRole("link", { name: "Edit" }).click();
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await box.locator("label").click();
    await storage(page, "waits");
    await page.waitForTimeout(600);
    await box.getByRole("button").last().click();
    await page.goBack();
    await expect(box).toHaveCount(0);
    await expect(tile).toBeVisible();
  };
  const release = async (does: "isFull" | "answers") => {
    const go = await page.evaluateHandle(() => (window as unknown as { released: () => void }).released);
    await storage(page, does);
    await go.evaluate((released) => released());
  };
  // On her page.
  await begin();
  await release("isFull");
  await expect(refused).toBeVisible();
  await begin();
  await page.goBack();
  await expect(page).toHaveURL(/#\/$/);
  await release("isFull");
  await expect(refused).toBeVisible();
  // She leaves it at once, however long it takes to be read again.
  await begin();
  await page.goBack();
  await expect(tile).toBeVisible();
  const go = await page.evaluateHandle(() => (window as unknown as { released: () => void }).released);
  await page.evaluate(() => {
    const { host } = window.evermindFake!;
    let gone = false;
    host.beforeCall = (call, key) => {
      if (call === "set" && key.startsWith("char/")) gone = true;
      else if (gone && call === "list" && key === "char/") return new Promise(() => {});
    };
  });
  await go.evaluate((released) => released());
  await expect(tile).toHaveCount(0);
  const other = await conversationSpent(page, 3);
  convo.character_id = other.character_id;
  await begin();
  await release("answers");
  await expect(tile).toHaveCount(0);
});
