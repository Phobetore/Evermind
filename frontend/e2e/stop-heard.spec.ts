import { expect, test, type Page, type Route } from "@playwright/test";
import { API } from "../playwright.config";
import { conversationWithReply, inLocale, misfits, rootAt, stopControl, stopTurn, t, turnRunning } from "./fixtures";

/**
 * A stop the server is slow to hear, as from a phone whose computer has its database busy: from the
 * tap until the reply has ended, the button says that the stop is asked, to the eye and to a screen
 * reader; a second tap asks nothing more, and nothing is sent meanwhile.
 */

test.use({ viewport: { width: 390, height: 844 } });

const stopOf = (page: Page, locale = "en") =>
  page.getByRole("button", { name: t("chat.input.stopTitle", undefined, locale), exact: true });
const stoppingOf = (page: Page, locale = "en") =>
  page.getByRole("button", { name: t("chat.input.stoppingTitle", undefined, locale), exact: true });
const sendOf = (page: Page, locale = "en") =>
  page.getByRole("button", { name: t("chat.input.sendTitle", undefined, locale), exact: true });

/** Holds each stop the page asks for until `hear`, which answers them as the server does once a stop
 *  is said, without the server hearing them: the reply goes on, as one whose saves wait does. */
async function slowStops(page: Page, id: string) {
  const held: Route[] = [];
  let asked = 0;
  await page.route(`**/api/conversations/${id}/turn`, (route) => {
    if (route.request().method() !== "DELETE") return route.fallback();
    asked += 1;
    held.push(route);
  });
  return {
    asked: () => asked,
    hear: async () => {
      for (const route of held.splice(0)) await route.fulfill({ status: 204 });
    },
  };
}

/** A reply still being written, on a page in `locale`. */
async function writing(
  page: Page, request: Parameters<typeof conversationWithReply>[0], locale = "en",
  beforeSend: (id: string) => Promise<void> = async () => {},
) {
  const convo = await conversationWithReply(request, { slowly: true });
  await inLocale(page, locale);
  await page.goto(`/#/chat/${convo.id}`);
  // Drawn first: what is held back from here on is not what the page opens with, on a slow computer either.
  await expect(page.locator("textarea").first()).toBeVisible();
  await beforeSend(convo.id);
  await page.locator("textarea").first().fill("Slowly now.");
  await sendOf(page, locale).click();
  await expect(stopOf(page, locale)).toBeVisible();
  return convo.id as string;
}

test("a stop the server is slow to hear is said on the button until the reply has ended", async ({ page, request }) => {
  const id = await writing(page, request);
  const stops = await slowStops(page, id);

  await stopOf(page).click();
  await expect(stoppingOf(page), "the tap looks ignored").toBeVisible();
  await expect(stoppingOf(page)).toHaveAttribute("aria-disabled", "true");
  // Said to a screen reader too, which is not told a button's new name.
  const heard = page.locator("p[role=status].sr-only");
  await expect(heard, "the stop is not said to a screen reader").toContainText(t("chat.input.stoppingTitle"));

  // Heard, but the reply is still being written, as one whose last save waits for the database.
  const followed = page.waitForResponse(async (r) => r.request().method() === "GET"
    && new URL(r.url()).pathname.endsWith(`/api/conversations/${id}/turn`)
    && (await r.json().catch(() => ({}))).running === true);
  await stops.hear();
  await followed;
  await expect(stoppingOf(page), "said until the stop was answered only").toBeVisible();

  await stopTurn(request, id);
  await expect(sendOf(page)).toBeVisible();
  await expect(stoppingOf(page)).toHaveCount(0);
  await expect(stopControl(page)).toHaveCount(0);
  await expect(heard).not.toContainText(t("chat.input.stoppingTitle"));
});

test("a second tap on a stop not yet heard asks nothing more, and nothing is sent", { tag: "@desktop" }, async ({ page, request }) => {
  const id = await writing(page, request);
  const stops = await slowStops(page, id);
  const sent: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname.endsWith("/api/chat")) sent.push(r.url());
  });

  // The same button, whatever it is named by then: a finger taps where it is.
  const button = await stopOf(page).elementHandle();
  await button!.click();
  await expect.poll(stops.asked).toBe(1);
  await button!.click({ force: true });
  const box = page.locator("textarea").first();
  await box.fill("And now?");
  await box.press("Enter");

  await stops.hear();
  await stopTurn(request, id);
  await expect(stopControl(page)).toHaveCount(0);
  await expect(stoppingOf(page)).toHaveCount(0);
  expect(stops.asked(), "the second tap asked for the stop again").toBe(1);
  expect(sent, "a message was sent while the stop was asked").toEqual([]);
  await expect(box).toHaveValue(/And now\?/);
});

test("a stop is not held against a reply begun elsewhere before the page looked again", async ({ page, request }) => {
  const id = await writing(page, request);
  const stops = await slowStops(page, id);
  // What the page asks of how the reply stands waits, while another device ends this reply and
  // asks for the next: the page next reads a reply running, another one.
  let holding = false;
  const reads: Route[] = [];
  await page.route(`**/api/conversations/${id}/turn`, (route) => {
    if (holding && route.request().method() === "GET") reads.push(route);
    else return route.fallback();
  });
  holding = true;
  await stopOf(page).click();
  await expect(stoppingOf(page)).toBeVisible();

  await stopTurn(request, id);
  void request.post(`${API}/api/chat`, {
    data: { conversation_id: id, mode: "send", content: "From the other device.", message_mode: "say" },
  });
  await expect.poll(() => turnRunning(request, id)).toBe(true);
  holding = false;
  for (const route of reads.splice(0)) await route.fallback();
  await stops.hear();

  await expect(stopOf(page), "the stop asked of the reply before is held against this one").toBeVisible();
  await expect(stoppingOf(page)).toHaveCount(0);
  await stopOf(page).click();
  await expect.poll(stops.asked, { message: "a tap on Stop was ignored" }).toBe(2);
  await stops.hear();
  await stopTurn(request, id);
});

/** The page's reads of how its reply stands, each answered by the test once `holding`, and its
 *  stream of words always cut: the page asks how the reply stands again, a second later. */
async function heldReads(page: Page, id: string) {
  let holding = false;
  const queue: Route[] = [];
  const waiters: ((route: Route) => void)[] = [];
  await page.route(`**/api/conversations/${id}/turn/stream`, (route) => route.abort("connectionreset"));
  await page.route(`**/api/conversations/${id}/turn`, (route) => {
    if (!holding || route.request().method() !== "GET") return route.fallback();
    const waiter = waiters.shift();
    if (waiter) waiter(route);
    else queue.push(route);
  });
  return {
    hold: () => {
      holding = true;
    },
    /** The next read the page sends, once it does. */
    next: () => new Promise<Route>((resolve) => {
      const waiting = queue.shift();
      if (waiting) resolve(waiting);
      else waiters.push(resolve);
    }),
    /** The rest go through. */
    release: async () => {
      holding = false;
      for (const route of queue.splice(0)) await route.fallback();
    },
  };
}

/** How a reply stands, as the server says it while one is written: `message_id` null in the moment
 *  between a turn beginning and its message being named. */
const running = (messageId: string | null) => ({
  running: true, message_id: messageId, text: "", revision: null, thinking: false, seconds: 1,
});

test("a stop asked of the page's own reply holds while the server has not named its message yet", async ({ page, request }) => {
  let reads!: Awaited<ReturnType<typeof heldReads>>;
  const id = await writing(page, request, "en", async (convo) => {
    reads = await heldReads(page, convo);
    reads.hold();
  });
  const stops = await slowStops(page, id);
  // Asked while the page knows its reply only as the one it began.
  await stopOf(page).click();
  await (await reads.next()).fulfill({ json: running(null) });
  const named = page.waitForResponse(async (r) => r.request().method() === "GET"
    && new URL(r.url()).pathname.endsWith(`/api/conversations/${id}/turn`)
    && !!(await r.json().catch(() => ({}))).message_id);
  await reads.release();
  await named;

  await expect(stoppingOf(page), "the stop was forgotten on the reply it was asked of").toBeVisible();
  await stops.hear();
  await stopTurn(request, id);
  await expect(stopControl(page)).toHaveCount(0);
});

test("a stop is forgotten when the next reply is read before the server has named its message", async ({ page, request }) => {
  let reads!: Awaited<ReturnType<typeof heldReads>>;
  const shown = page.waitForResponse(async (r) => r.request().method() === "GET"
    && new URL(r.url()).pathname.includes("/turn")
    && !!(await r.json().catch(() => ({}))).message_id);
  const id = await writing(page, request, "en", async (convo) => {
    reads = await heldReads(page, convo);
  });
  await shown;
  const stops = await slowStops(page, id);
  reads.hold();
  await stopOf(page).click();
  await expect(stoppingOf(page)).toBeVisible();

  // The reply shown ended elsewhere, and the next one is read in its first moment, then named.
  await (await reads.next()).fulfill({ json: running(null) });
  await (await reads.next()).fulfill({ json: running("b".repeat(32)) });

  await expect(stopOf(page), "the stop asked of the reply before is held against the next one").toBeVisible();
  await expect(stoppingOf(page)).toHaveCount(0);
  await reads.release();
  await stops.hear();
  await stopTurn(request, id);
});

for (const locale of ["en", "fr", "de", "es"]) {
  test(`a stop being asked fits a phone, in ${locale}`, async ({ page, request }) => {
    const id = await writing(page, request, locale);
    const stops = await slowStops(page, id);
    await stopOf(page, locale).click();
    await expect(stoppingOf(page, locale)).toBeVisible();
    for (const root of ["16px", "32px"]) {
      await page.evaluate(rootAt, root);
      for (const size of [{ width: 390, height: 844 }, { width: 320, height: 640 }]) {
        await page.setViewportSize(size);
        await expect(stoppingOf(page, locale)).toBeInViewport();
        const where = `${locale} at ${size.width}, root ${root}`;
        expect(await misfits(page, "[data-chat-input]", { words: true, syllables: true }), where).toEqual([]);
      }
    }
    await stops.hear();
    await stopTurn(request, id);
    await expect(sendOf(page, locale)).toBeVisible();
  });
}
