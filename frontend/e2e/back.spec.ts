import { expect, test, type Page } from "@playwright/test";
import { API, GATE_PASSWORD, GATED } from "../playwright.config";
import { boxHears, cardEnds, inLocale, makeCharacter, makeConversation, misfits, panelCloser, panelOpener, PNG, stamp, t } from "./fixtures";

/**
 * Back, a link or closing the tab never throws away a card's form that was changed without asking
 * first; and on a phone, where the conversation's panel covers the story, Back closes the panel.
 */

const LOCALES = ["en", "fr", "de", "es"] as const;
/** The home page, with its "#/" or without. */
const HOME = /:\d+\/(#\/)?$/;
const LIST = /#\/chat$/;

const made: string[] = [];
test.afterEach(async ({ page, request }) => {
  // A job left running would go on writing into the tests that come next.
  const kept = await page.evaluate(() => localStorage.getItem("evermind:assist:new")).catch(() => null);
  if (kept) await request.delete(`${API}/api/characters/assist/${JSON.parse(kept).id}`);
  for (const id of made.splice(0)) await request.delete(`${API}/api/characters/${id}`);
});

/** The phone's back gesture and the browser's button both come to this. */
const back = (page: Page) => page.evaluate(() => history.back());

/** `to` reached by a link of `from`, as a person gets there: an address typed in makes an entry
 *  of the history the page did not make, and does not hold a move back to it. */
async function reach(page: Page, from: string, to: string) {
  await page.goto(`/#${from}`);
  await page.locator(`a[href="#${to}"]`).filter({ visible: true }).first().click();
  await expect(page).toHaveURL(new RegExp(`#${to}$`));
}

const leaveBox = (page: Page, locale = "en") =>
  page.getByRole("alertdialog", { name: t("characters.form.leaveQuestion", undefined, locale) });
const stay = (page: Page, locale = "en") =>
  leaveBox(page, locale).getByRole("button", { name: t("characters.form.stay", undefined, locale), exact: true });
const leave = (page: Page, locale = "en") =>
  leaveBox(page, locale).getByRole("button", { name: t("characters.form.leave", undefined, locale), exact: true });
const nameField = (page: Page, locale = "en") => page.getByRole("textbox", { name: t("personas.nameLabel", undefined, locale), exact: true });
const tagline = (page: Page) => page.getByRole("textbox", { name: t("characters.form.taglineLabel") });

async function card(request: Parameters<typeof makeCharacter>[0]) {
  const fresh = await makeCharacter(request, { name: `Orme ${stamp()}` });
  made.push(fresh.id);
  return fresh as { id: string };
}

test("a changed card's form asks before Back leaves it, and Stay is the answer at hand @desktop", async ({ page, request }) => {
  const { id } = await card(request);
  await reach(page, `/characters/${id}`, `/characters/${id}/edit`);
  await tagline(page).fill("Mine");

  await back(page);
  await expect(leaveBox(page)).toBeVisible();
  await expect(stay(page)).toBeFocused();
  await stay(page).click();
  await expect(leaveBox(page)).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`#/characters/${id}/edit$`));
  await expect(tagline(page)).toHaveValue("Mine");
  // Given back where it was taken from.
  await expect(tagline(page)).toBeFocused();

  await back(page);
  await boxHears(page);
  await leave(page).click();
  await expect(page).toHaveURL(new RegExp(`#/characters/${id}$`));
  const kept = await (await request.get(`${API}/api/characters/${id}`)).json();
  expect(kept.tagline).toBe("Made for a test");
});

test("a new card's form, changed, asks before a link of the page leaves it; left as it opened, it goes at once @desktop", async ({ page }) => {
  await reach(page, "/", "/characters/new");
  await back(page);
  await expect(page).toHaveURL(HOME);
  await expect(leaveBox(page)).toHaveCount(0);

  await page.goto("/#/characters/new");
  await nameField(page).fill("Nobody yet");
  await page.getByRole("link", { name: t("nav.conversations"), exact: true }).filter({ visible: true }).click();
  await expect(leaveBox(page)).toBeVisible();
  await expect(page).toHaveURL(/#\/characters\/new$/);
  await boxHears(page);
  await leave(page).click();
  await expect(page).toHaveURL(/#\/chat$/);
});

test("a second Back while the question is open keeps the one question, and Leave still leaves", async ({ page, request }) => {
  const thrown: string[] = [];
  page.on("pageerror", (error) => thrown.push(error.message));
  const { id } = await card(request);
  await reach(page, `/characters/${id}`, `/characters/${id}/edit`);
  await tagline(page).fill("Mine");

  await back(page);
  await expect(leaveBox(page)).toBeVisible();
  // The phone's way to put a box away, made again while the box is there.
  await back(page);
  await expect(leaveBox(page)).toBeVisible();
  await boxHears(page);
  await leave(page).click();
  await expect(page).toHaveURL(new RegExp(`#/characters/${id}$`));
  expect(thrown).toEqual([]);
});

test("a portrait chosen on a form left as it opened is a change, and Back asks", async ({ page, request }) => {
  const { id } = await card(request);
  await reach(page, `/characters/${id}`, `/characters/${id}/edit`);
  await page.locator('input[type="file"]').setInputFiles({ name: "face.png", mimeType: "image/png", buffer: PNG });

  await back(page);
  await expect(leaveBox(page)).toBeVisible();
  await stay(page).click();
  await expect(page).toHaveURL(new RegExp(`#/characters/${id}/edit$`));
});

test("a changed form whose card is deleted goes home without asking about the card that is gone @desktop", async ({ page, request }) => {
  const { id } = await card(request);
  await page.goto(`/#/characters/${id}/edit`);
  await tagline(page).fill("Mine");
  await page.getByRole("button", { name: t("common.delete"), exact: true }).click();
  await boxHears(page);
  await page.getByRole("alertdialog").getByRole("button", { name: t("common.delete"), exact: true }).click();
  await expect(page).toHaveURL(HOME);
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
});

test.describe("behind a password", () => {
  test.use({ baseURL: GATED });

  test("the session ending over a changed form goes to the login without a question @desktop", async ({ page, context }) => {
    const signIn = () => page.request.post(`${GATED}/api/gate`, { data: { password: GATE_PASSWORD } });
    await signIn();
    const fresh = await (await page.request.post(`${GATED}/api/characters`, {
      data: { name: `Orme ${stamp()}`, kind: "character", greeting: "Hello." },
    })).json();
    await page.goto(`/#/characters/${fresh.id}/edit`);
    await tagline(page).fill("Mine");

    // The session ended meanwhile: the save is refused, and the lock moves to the login.
    await context.clearCookies();
    await page.getByRole("button", { name: t("common.save"), exact: true }).click();
    await expect(page).toHaveURL(/#\/login\?from=/);
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await expect(page.getByLabel(/password/i)).toBeEditable();

    await signIn();
    await page.request.delete(`${GATED}/api/characters/${fresh.id}`);
  });
});

test("a form that was saved leaves without a question @desktop", async ({ page, request }) => {
  const { id } = await card(request);
  await page.goto(`/#/characters/${id}/edit`);
  await tagline(page).fill("Saved");
  await page.getByRole("button", { name: t("common.save"), exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#/characters/${id}$`));
  await expect(leaveBox(page)).toHaveCount(0);
});

test("closing the tab over a changed form is asked by the browser, and over an unchanged one is not @desktop", async ({ page, context }) => {
  await page.goto("/#/characters/new");
  const quiet = await context.newPage();
  await quiet.goto("/#/characters/new");
  await nameField(quiet).click();
  let quietAsked = false;
  quiet.on("dialog", (dialog) => {
    quietAsked = true;
    void dialog.accept();
  });
  await quiet.close({ runBeforeUnload: true });
  await expect.poll(() => quiet.isClosed()).toBe(true);
  expect(quietAsked, "an unchanged form asked before the tab closed").toBe(false);

  await nameField(page).fill("Nobody yet");
  const asked = new Promise<string>((resolve) => page.once("dialog", (dialog) => {
    resolve(dialog.type());
    void dialog.dismiss();
  }));
  const closed = page.waitForEvent("close").then(() => "closed without a question");
  await page.close({ runBeforeUnload: true });
  expect(await Promise.race([asked, closed])).toBe("beforeunload");
  await expect(nameField(page)).toHaveValue("Nobody yet");
});

test("a card the assistant is writing goes on being written while the question is asked", async ({ page, request }) => {
  await makeCharacter(request).then((c) => made.push(c.id));
  await reach(page, "/", "/characters/new");
  await page.getByPlaceholder(/^Describe the character you want/).fill("A seller of maps SLOWLY");
  await page.getByRole("button", { name: "Generate the card" }).click();
  const stop = page.getByRole("button", { name: "Stop", exact: true });
  await expect(stop).toBeVisible();
  await tagline(page).fill("Mine");

  await back(page);
  await expect(leaveBox(page)).toBeVisible();
  await stay(page).click();
  await expect(stop, "the question stopped the card being written").toBeVisible();
  await expect(page.getByRole("list", { name: "Fields written" }).getByRole("listitem").filter({ hasText: /done$/ }).first()).toBeVisible();
  const ended = cardEnds(page);
  await stop.click();
  await ended;
  await expect(nameField(page)).toHaveValue("Nyra the Cartographer");
  await expect(tagline(page)).toHaveValue("Mine");
});

for (const locale of LOCALES) {
  test(`the question fits a phone, in ${locale}`, async ({ page }) => {
    await inLocale(page, locale);
    await page.setViewportSize({ width: 390, height: 844 });
    await reach(page, "/", "/characters/new");
    await nameField(page, locale).fill("Nobody yet");
    await back(page);
    await expect(leaveBox(page, locale)).toBeVisible();
    expect(await misfits(page, "dialog")).toEqual([]);
    await page.setViewportSize({ width: 320, height: 640 });
    await page.evaluate(() => document.documentElement.style.setProperty("font-size", "32px"));
    expect(await misfits(page, "dialog")).toEqual([]);
  });
}

test("on a phone, Back closes the panel over the story, and a second Back leaves the conversation", async ({ page, request }) => {
  const convo = await makeConversation(request);
  made.push(convo.character_id);
  await reach(page, "/chat", `/chat/${convo.id}`);
  const panel = page.locator("aside:visible:has(textarea)");
  await panelOpener(page).click();
  await expect(panel).toBeVisible();

  await back(page);
  await expect(panel).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`#/chat/${convo.id}$`));
  await expect(panelOpener(page)).toBeFocused();

  await back(page);
  await expect(page).toHaveURL(LIST);
});

test("opening and closing the panel many times leaves one Back to leave the conversation", async ({ page, request }) => {
  const convo = await makeConversation(request);
  made.push(convo.character_id);
  await reach(page, "/chat", `/chat/${convo.id}`);
  for (let i = 0; i < 3; i++) {
    await panelOpener(page).click();
    await panelCloser(page).click();
  }
  await back(page);
  await expect(page).toHaveURL(LIST);
});

test("beside the story, Back leaves the conversation with its panel open @desktop", async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const convo = await makeConversation(request);
  made.push(convo.character_id);
  await reach(page, "/chat", `/chat/${convo.id}`);
  await expect(page.locator("aside:visible:has(textarea)")).toBeVisible();
  await back(page);
  await expect(page).toHaveURL(LIST);
});
