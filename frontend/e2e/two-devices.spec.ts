import { expect, test, type Page } from "@playwright/test";
import { stopButton, writing } from "./connection";
import { conversationWithReply, stopTurn } from "./fixtures";

/**
 * A conversation open on two devices, as on a phone and a PC side by side: the one in sight that
 * nobody touches learns, within seconds, that a reply has begun on the other, and a hidden one asks
 * nothing. A window that is merely visible is never told it is come back to: no focus, no wake.
 */
test.setTimeout(90_000);

const box = (page: Page) => page.locator("textarea").first();

async function send(page: Page, text: string) {
  await box(page).fill(text);
  await page.locator('button[title="Send"]').click();
}

type Woken = Window & { __woken: string[]; __hidden: boolean };

/** Keeps every sign that would wake the page (focus, network back, sight), from the next page on. */
function countWakings() {
  const page = window as unknown as Woken;
  page.__woken = [];
  for (const type of ["focus", "online"]) window.addEventListener(type, () => page.__woken.push(type), true);
  document.addEventListener("visibilitychange", () => page.__woken.push("visibilitychange"), true);
}

/** A page the test can hide, as a phone hides the tab it put away: its own say, from the next page on. */
function canHide() {
  const page = window as unknown as Woken;
  page.__hidden = false;
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (page.__hidden ? "hidden" : "visible") });
  Object.defineProperty(document, "hidden", { configurable: true, get: () => page.__hidden });
}

/** How many times the page has asked the server how the conversation's turn stands. */
function countingStates(page: Page, id: string) {
  let count = 0;
  page.on("request", (sent) => {
    if (sent.method() === "GET" && new URL(sent.url()).pathname.endsWith(`/api/conversations/${id}/turn`)) count += 1;
  });
  return () => count;
}

test("a page in sight that nobody touches shows, within seconds, a reply asked for on another device", async ({ page, browser, request }) => {
  const convo = await conversationWithReply(request, { slowly: true });
  await page.addInitScript(countWakings);
  await page.goto(`/#/chat/${convo.id}`);
  await expect(box(page)).toBeVisible();

  const elsewhere = await browser.newContext();
  try {
    const other = await elsewhere.newPage();
    await other.goto(`/#/chat/${convo.id}`);
    await send(other, "Bonjour d'ailleurs");
    // From here the server writes the reply: the page in sight learns of it by itself.
    await expect(stopButton(other)).toBeVisible();
    await expect(stopButton(page), "the page in sight never learned the reply had begun").toBeVisible({ timeout: 6_000 });
    await expect(writing(page)).toBeVisible();
    await expect(page.getByText("Bonjour d'ailleurs")).toBeVisible();
    expect(await page.evaluate(() => document.visibilityState)).toBe("visible");
    expect(await page.evaluate(() => (window as unknown as Woken).__woken), "the page was woken").toEqual([]);
  } finally {
    await stopTurn(request, convo.id);
    await elsewhere.close();
  }
});

test("a hidden page asks the server nothing, and learns of the reply once in sight", async ({ page, browser, request }) => {
  const convo = await conversationWithReply(request, { slowly: true });
  await page.addInitScript(canHide);
  const asked = countingStates(page, convo.id);
  await page.goto(`/#/chat/${convo.id}`);
  await expect(box(page)).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as Woken).__hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const before = asked();

  const elsewhere = await browser.newContext();
  try {
    const other = await elsewhere.newPage();
    await other.goto(`/#/chat/${convo.id}`);
    await send(other, "Pendant que vous dormiez");
    await expect(stopButton(other)).toBeVisible();
    // More than a glance's time: hidden, the page asks nothing and shows nothing.
    await page.waitForTimeout(7_000);
    expect(asked() - before, "a hidden page asked how the turn stands").toBe(0);
    await expect(stopButton(page)).toHaveCount(0);

    await page.evaluate(() => {
      (window as unknown as Woken).__hidden = false;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect(stopButton(page)).toBeVisible();
  } finally {
    await stopTurn(request, convo.id);
    await elsewhere.close();
  }
});

test("a page following a reply does not glance at the turn as well", async ({ page, request }) => {
  const convo = await conversationWithReply(request, { slowly: true });
  const asked = countingStates(page, convo.id);
  let streams = 0;
  page.on("request", (sent) => {
    if (new URL(sent.url()).pathname.endsWith(`/api/conversations/${convo.id}/turn/stream`)) streams += 1;
  });
  await page.goto(`/#/chat/${convo.id}`);
  await expect(box(page)).toBeVisible();
  try {
    await send(page, "Raconte.");
    await expect(writing(page)).toBeVisible();
    const [states, read] = [asked(), streams];
    // More than a glance's time, the reply still being written at its end.
    await page.waitForTimeout(6_500);
    await expect(stopButton(page), "the reply ended within the wait: nothing was proved").toBeVisible();
    expect(asked() - states, "the page asked how the turn stands while following it").toBe(0);
    expect(streams - read, "the page broke off the reply it followed").toBe(0);
  } finally {
    await stopTurn(request, convo.id);
  }
});
