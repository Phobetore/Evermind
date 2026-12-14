import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { GATE_PASSWORD, GATED } from "../playwright.config";
import { goWithinThePage } from "./connection";
import { answer, errorLine, inLocale, misfits, rootAt, settled, t } from "./fixtures";

/**
 * Everything here runs against the second server, the one started with an
 * access password. The other tests never meet the password: they use the
 * server that has none.
 */
test.use({ baseURL: GATED });

async function enter(page: Page, password: string) {
  await page.getByLabel(/password/i).fill(password);
  await page.getByRole("button", { name: /enter/i }).click();
}

/** The login's sentence for a device whose session ended elsewhere, as it is heard. */
const endedLine = (page: Page, locale = "en") => page.getByRole("alert").filter({ hasText: t("login.ended", undefined, locale) });

/** Every session ends, as "Sign out every device" does on another device: this browser keeps its
 *  cookie, which no longer opens anything. */
async function endedElsewhere(page: Page, request: APIRequestContext) {
  const cookie = (await page.context().cookies()).find((c) => c.name === "evermind_session");
  expect(cookie, "no session cookie was set").toBeDefined();
  const elsewhere = { cookie: `evermind_session=${cookie!.value}` };
  expect((await request.delete(`${GATED}/api/gate/sessions`, { headers: elsewhere })).status()).toBe(204);
}

/** The server's answer to a sign-in sent in chunks, with no length, as a streaming proxy sends it. */
function signInInChunks(password: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request(`${GATED}/api/gate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
    }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (part) => (body += part));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
    });
    request.on("error", reject);
    // Written before the end: Node then sends it chunked.
    request.write(JSON.stringify({ password }));
    request.end();
  });
}

test("a locked page asks for the password, then opens where it was going", async ({ page }) => {
  await page.goto("/#/settings");
  await expect(page).toHaveURL(/#\/login\?from=%2Fsettings$/);
  // A first visit: no session here has ended, and none is said to have.
  await expect(page.getByLabel(/password/i)).toBeVisible();
  await expect(endedLine(page)).toHaveCount(0);

  await enter(page, GATE_PASSWORD);
  await expect(page).toHaveURL(/#\/settings$/);

  // The session is a cookie, not something the page holds, so a reload
  // neither asks again nor loses the page.
  await page.reload();
  await expect(page).toHaveURL(/#\/settings$/);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
});

test("a first visit that could not ask whether it is signed in says nothing of a session ended", async ({ page }) => {
  // The question asked as the page opens gets no answer: the pages open, and their first call is refused.
  await page.route("**/api/gate", (route) => (route.request().method() === "GET" ? route.abort() : route.continue()), { times: 1 });
  await page.goto("/#/settings");
  await expect(page).toHaveURL(/#\/login\?from=%2Fsettings$/);
  await expect(page.getByLabel(/password/i)).toBeVisible();
  await expect(endedLine(page)).toHaveCount(0);
});

test("an address written without its first slash is remembered as the router reads it", async ({ page }) => {
  // "#settings" opens the settings page: the login returns there, not to the home page.
  await page.goto("/#settings");
  await expect(page).toHaveURL(/#\/login\?from=%2Fsettings$/);
  await enter(page, GATE_PASSWORD);
  await expect(page).toHaveURL(/#\/settings$/);
  await page.request.delete(`${GATED}/api/gate`);

  // "#login" is the login itself, not a page to come back to.
  await page.goto("about:blank");
  await page.goto("/#login");
  await expect(page.getByLabel(/password/i)).toBeVisible();
  expect(page.url()).not.toContain("from=");
  await enter(page, GATE_PASSWORD);
  await expect(page).toHaveURL(`${GATED}/#/`);
});

test("a wrong password is refused and stays on the login", async ({ page }) => {
  await page.goto("/#/login");
  await enter(page, "not-the-password");

  await expect(page.getByText(/access denied/i)).toBeVisible();
  await expect(page).toHaveURL(/#\/login/);
  // The field is emptied so the next attempt starts clean, and the way in
  // stays shut: nothing behind the login has been loaded.
  await expect(page.getByLabel(/password/i)).toHaveValue("");
  expect((await page.request.get(`${GATED}/api/characters`)).status()).toBe(401);
});

test("a sign-in that a proxy passes on without its length points at the proxy", { tag: "@desktop" }, async ({ page }) => {
  // The right password, refused for want of a length: "too long" alone would leave nothing to fix.
  const refused = await signInInChunks(GATE_PASSWORD);
  expect(refused.status).toBe(413);
  await page.route("**/api/gate", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: refused.status, contentType: "application/json", body: refused.body })
      : route.continue(),
  );

  await page.goto("/#/login");
  await enter(page, GATE_PASSWORD);

  await expect(page.getByText(/proxy/i)).toBeVisible();
  await expect(page).toHaveURL(/#\/login/);
});

test("a browser that keeps no cookie is told so, not sent back to an empty login", async ({ page, context }) => {
  // Phones with strict cookie settings accept the password and drop the
  // session cookie. The server says yes, the next call arrives without a
  // session, and the way in shuts again: without a word, that looks like a
  // login that does nothing.
  await page.route("**/api/gate", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const response = await route.fetch();
    const headers = { ...response.headers() };
    delete headers["set-cookie"];
    await route.fulfill({ response, headers });
    // fetch() goes through the context's own cookie jar, which would keep the
    // cookie it was just given: clear it, so the page ends up without one.
    await context.clearCookies();
  });

  await page.goto("/#/login");
  await enter(page, GATE_PASSWORD);

  await expect(page.getByText(/did not keep the sign-in/i)).toBeVisible();
  await expect(page).toHaveURL(/#\/login/);
  expect((await context.cookies()).find((c) => c.name === "evermind_session")).toBeUndefined();
  // The spinner is gone and the form is still there to try again with.
  await expect(page.getByRole("button", { name: /enter/i })).toBeEnabled();

  // Once the browser keeps the cookie, the same form lets the device in.
  await page.unroute("**/api/gate");
  await enter(page, GATE_PASSWORD);
  await expect(page).toHaveURL(`${GATED}/#/`);
});

test("the login never sends anyone off-site", async ({ page }) => {
  // A link anyone can write: "//evil.example" starts with a slash and still
  // leads to another site when it is followed as an address.
  await page.goto("/#/login?from=%2F%2Fevil.example");
  await enter(page, GATE_PASSWORD);

  await expect(page).toHaveURL(`${GATED}/#/`);
  expect(new URL(page.url()).origin).toBe(GATED);
});

test("the session cookie does not need https, and each opening renews it", async ({ page, context }) => {
  // A phone reaches Evermind over http, by the address of the computer on the
  // network. A cookie marked Secure would be dropped there, and one without an
  // expiry would be gone each time the browser is closed.
  await page.goto("/#/login");
  await enter(page, GATE_PASSWORD);
  await expect(page).toHaveURL(`${GATED}/#/`);

  const cookie = (await context.cookies()).find((c) => c.name === "evermind_session");
  expect(cookie, "no session cookie was set").toBeDefined();
  expect(cookie!.secure).toBe(false);
  expect(cookie!.httpOnly).toBe(true);
  const inAYear = Date.now() / 1000 + 365 * 86400;
  expect(cookie!.expires).toBeGreaterThan(inAYear);

  // A phone used every week is never asked again: a cookie near its end, as one
  // last renewed long ago would be, comes back whole from opening Evermind.
  await context.addCookies([{ ...cookie!, expires: Math.round(Date.now() / 1000) + 3600 }]);
  const asked = page.waitForResponse((r) => r.url().endsWith("/api/gate") && r.request().method() === "GET");
  await page.reload();
  await asked;
  const renewed = (await context.cookies()).find((c) => c.name === "evermind_session");
  expect(renewed?.value).toBe(cookie!.value);
  expect(renewed!.expires).toBeGreaterThan(inAYear);
});

test("signing out really ends the session, and signing back in returns to the page", async ({ page, context, request }) => {
  await page.goto("/#/settings");
  await enter(page, GATE_PASSWORD);
  await expect(page).toHaveURL(/#\/settings$/);

  // Kept to be replayed afterwards: what matters is that the server stopped
  // honouring it, not that the page forgot it.
  const cookie = (await context.cookies()).find((c) => c.name === "evermind_session");
  expect(cookie, "no session cookie was set").toBeDefined();
  const replayed = { cookie: `evermind_session=${cookie!.value}` };
  expect((await request.get(`${GATED}/api/characters`, { headers: replayed })).status(),
    "the cookie did not work before signing out, so replaying it proves nothing").toBe(200);

  const entries = await page.evaluate(() => history.length);
  await page.getByRole("button", { name: /sign out of this device/i }).click();
  // The login takes the place of the closed page in the history: Back does not lead into it.
  await expect(page).toHaveURL(/#\/login\?from=%2Fsettings$/);
  expect(await page.evaluate(() => history.length)).toBe(entries);
  // Asked for here: the login does not say it happened elsewhere.
  await expect(page.getByLabel(/password/i)).toBeVisible();
  await expect(endedLine(page)).toHaveCount(0);
  expect((await context.cookies()).find((c) => c.name === "evermind_session")).toBeUndefined();
  expect((await request.get(`${GATED}/api/characters`, { headers: replayed })).status()).toBe(401);

  await page.reload();
  await enter(page, GATE_PASSWORD);
  await expect(page).toHaveURL(/#\/settings$/);
});

test("signing out every device signs this one out too", async ({ page, context }) => {
  await page.goto("/#/settings");
  await enter(page, GATE_PASSWORD);
  await expect(page).toHaveURL(/#\/settings$/);

  await page.getByRole("button", { name: /sign out every device/i }).click();
  await answer(page, true);
  await expect(page).toHaveURL(/#\/login\?from=%2Fsettings$/);
  expect((await context.cookies()).find((c) => c.name === "evermind_session")).toBeUndefined();
  // Asked for on this device, if for all of them: nothing is said of another.
  await expect(page.getByLabel(/password/i)).toBeVisible();
  await expect(endedLine(page)).toHaveCount(0);

  // Nor once the tab is loaded again, as a phone does on its return, and another page asked for.
  await page.reload();
  await expect(page.getByLabel(/password/i)).toBeVisible();
  await goWithinThePage(page, "/personas");
  await expect(page).toHaveURL(/#\/login\?from=%2Fpersonas$/);
  await expect(page.getByLabel(/password/i)).toBeVisible();
  await expect(endedLine(page)).toHaveCount(0);
});

test("a call refused while this device signs out is not taken for another device's doing", async ({ page }) => {
  await page.goto("/#/settings");
  await enter(page, GATE_PASSWORD);
  await expect(page).toHaveURL(/#\/settings$/);

  // The server has ended the session, and its answer is still on its way back.
  let release!: () => void;
  const ended = new Promise<void>((heard) => {
    void page.route("**/api/gate", async (route) => {
      if (route.request().method() !== "DELETE") return route.continue();
      const response = await route.fetch();
      heard();
      await new Promise<void>((go) => (release = go));
      await route.fulfill({ response });
    });
  });
  await page.getByRole("button", { name: /sign out of this device/i }).click();
  await ended;
  // Meanwhile the person asks for another page, whose call is refused.
  const refused = page.waitForResponse((r) => r.url().endsWith("/api/personas") && r.status() === 401);
  await goWithinThePage(page, "/personas");
  await refused;
  release();

  await expect(page).toHaveURL(/#\/login/);
  await expect(page.getByLabel(/password/i)).toBeVisible();
  await expect(endedLine(page)).toHaveCount(0);
});

// The longest words any box has on its button that confirms: in Spanish, wider than a phone.
test("the box that asks before every device is signed out fits a phone, in each language", async ({ page }) => {
  await page.goto("/#/settings");
  await enter(page, GATE_PASSWORD);
  await expect(page).toHaveURL(/#\/settings$/);

  // This phone, a small one, and the narrowest still in use.
  for (const screen of [page.viewportSize()!, { width: 360, height: 740 }, { width: 320, height: 568 }]) {
    await page.setViewportSize(screen);
    for (const locale of ["en", "fr", "de", "es"]) {
      const words = JSON.parse(
        readFileSync(path.join(import.meta.dirname, "..", "src", "i18n", "locales", `${locale}.json`), "utf8"),
      );
      await page.evaluate((chosen) => localStorage.setItem("evermind:locale", chosen), locale);
      await page.reload();
      await page.getByRole("button", { name: words.settings.access.logoutEverywhere }).click();
      const box = page.getByRole("alertdialog");
      await expect(box).toBeVisible();

      // The dialog covers the screen; the box drawn is the panel in it, and the buttons' row its width.
      const panel = (await box.locator("> div").boundingBox())!;
      const where = `at ${screen.width}px in ${locale}`;
      expect(panel.x, `the box leaves the screen ${where}`).toBeGreaterThanOrEqual(0);
      expect(panel.x + panel.width, `the box leaves the screen ${where}`).toBeLessThanOrEqual(screen.width);
      for (const name of [words.common.cancel, words.settings.access.logoutEverywhere]) {
        const button = box.getByRole("button", { name, exact: true });
        const at = (await button.boundingBox())!;
        const row = (await button.locator("xpath=..").boundingBox())!;
        expect(at.x, `"${name}" leaves the box on the left ${where}`).toBeGreaterThanOrEqual(row.x - 0.5);
        expect(at.x + at.width, `"${name}" leaves the box on the right ${where}`)
          .toBeLessThanOrEqual(row.x + row.width + 0.5);
        expect(row.x, `the buttons leave the box ${where}`).toBeGreaterThanOrEqual(panel.x);
        expect(row.x + row.width, `the buttons leave the box ${where}`).toBeLessThanOrEqual(panel.x + panel.width);
        expect(at.y, `"${name}" leaves the box at the top ${where}`).toBeGreaterThanOrEqual(panel.y);
        expect(at.y + at.height, `"${name}" leaves the box at the bottom ${where}`)
          .toBeLessThanOrEqual(Math.min(panel.y + panel.height, screen.height));
        expect(at.height, `"${name}" is too small to hit ${where}`).toBeGreaterThanOrEqual(43.5);
      }
      await box.getByRole("button", { name: words.common.cancel, exact: true }).click();
      await expect(box).toHaveCount(0);
    }
  }
});

test("a session ended from another device leads to the login, and back", async ({ page, context, request }) => {
  await page.goto("/#/settings");
  await enter(page, GATE_PASSWORD);
  await expect(page).toHaveURL(/#\/settings$/);

  // This browser keeps its cookie, which no longer opens anything.
  const cookie = (await context.cookies()).find((c) => c.name === "evermind_session");
  const elsewhere = { cookie: `evermind_session=${cookie!.value}` };
  expect((await request.delete(`${GATED}/api/gate/sessions`, { headers: elsewhere })).status()).toBe(204);
  await page.goto("/#/personas");
  await expect(page).toHaveURL(/#\/login\?from=%2Fpersonas$/);
  await enter(page, GATE_PASSWORD);
  await expect(page).toHaveURL(/#\/personas$/);
});

test("a device signed out from another one is told why on the login, above the field", async ({ page, browser }) => {
  await page.goto("/#/settings");
  await enter(page, GATE_PASSWORD);
  await expect(page).toHaveURL(/#\/settings$/);

  // The other device signs in and signs every device out, as a person does there.
  const other = await browser.newContext({ baseURL: GATED });
  try {
    const there = await other.newPage();
    await there.goto("/#/settings");
    await enter(there, GATE_PASSWORD);
    await expect(there).toHaveURL(/#\/settings$/);
    await there.getByRole("button", { name: /sign out every device/i }).click();
    await answer(there, true);
    await expect(there).toHaveURL(/#\/login\?from=%2Fsettings$/);
  } finally {
    await other.close();
  }

  // This one hears of it at its next call, and says why.
  await goWithinThePage(page, "/personas");
  await expect(page).toHaveURL(/#\/login\?from=%2Fpersonas$/);
  await expect(endedLine(page)).toBeVisible();
  expect(page.url(), "the reason went into the address").not.toMatch(/ended/i);
  const said = (await endedLine(page).boundingBox())!;
  const field = (await page.getByLabel(/password/i).boundingBox())!;
  expect(said.y + said.height, "the sentence is not above the field").toBeLessThanOrEqual(field.y);

  await enter(page, GATE_PASSWORD);
  await expect(page).toHaveURL(/#\/personas$/);

  // Signed in again, then out from this device's own Settings: told once, it is not told again.
  await goWithinThePage(page, "/settings");
  await page.getByRole("button", { name: /sign out of this device/i }).click();
  await expect(page).toHaveURL(/#\/login\?from=%2Fsettings$/);
  await expect(page.getByLabel(/password/i)).toBeVisible();
  await expect(endedLine(page)).toHaveCount(0);
});

test("a tab loaded again after its session ended elsewhere is told why, and a new tab is not", async ({ page, request }) => {
  await page.goto("/#/personas");
  await enter(page, GATE_PASSWORD);
  await expect(page).toHaveURL(/#\/personas$/);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

  await endedElsewhere(page, request);
  // As a phone brings back a tab it had put away: the page is loaded again, and learns it from the start.
  await page.reload();
  await expect(page).toHaveURL(/#\/login\?from=%2Fpersonas$/);
  await expect(endedLine(page)).toBeVisible();

  // A tab opened since never knew that session open: a first visit, which says nothing.
  const another = await page.context().newPage();
  await another.goto("/#/personas");
  await expect(another).toHaveURL(/#\/login\?from=%2Fpersonas$/);
  await expect(another.getByLabel(/password/i)).toBeVisible();
  await expect(endedLine(another)).toHaveCount(0);
});

test("a conversation left in sight goes by itself to the login that says why", async ({ page, request }) => {
  await page.goto("/#/login");
  await enter(page, GATE_PASSWORD);
  await expect(page).toHaveURL(`${GATED}/#/`);
  // Seeded through the page's own cookie: this server has a password, and data of its own.
  const api = page.request;
  const character = await (await api.post(`${GATED}/api/characters`, {
    data: { name: "Vane", kind: "character", greeting: "The door was already open." },
  })).json();
  const convo = await (await api.post(`${GATED}/api/conversations`, { data: { character_id: character.id } })).json();
  await goWithinThePage(page, `/chat/${convo.id}`);
  await expect(page.locator("[data-message-id]").first()).toBeVisible();

  // Nobody touches it: a glance at the turn meets the end of the session.
  await endedElsewhere(page, request);
  await expect(page).toHaveURL(/#\/login\?from=%2Fchat%2F/, { timeout: 6_000 });
  await expect(endedLine(page)).toBeVisible();
});

for (const [which, button] of [["this device", /sign out of this device/i], ["every device", /sign out every device/i]] as const) {
  test(`a sign-out of ${which} asked for in one tab of this browser is not said, in the others, to be another device's`, async ({ page, request }) => {
    await page.goto("/#/login");
    await enter(page, GATE_PASSWORD);
    await expect(page).toHaveURL(`${GATED}/#/`);
    const api = page.request;
    const character = await (await api.post(`${GATED}/api/characters`, {
      data: { name: "Vane", kind: "character", greeting: "The door was already open." },
    })).json();
    const convo = await (await api.post(`${GATED}/api/conversations`, { data: { character_id: character.id } })).json();
    await goWithinThePage(page, `/chat/${convo.id}`);
    await expect(page.locator("[data-message-id]").first()).toBeVisible();
    // A tab put away on a page that asks nothing by itself: it hears of the end once loaded again.
    const away = await page.context().newPage();
    await away.goto("/#/personas");
    await expect(away.getByRole("heading", { level: 1 })).toBeVisible();

    // Another tab of the same browser, which shares its session, signs it out from Settings.
    const tab = await page.context().newPage();
    await tab.goto("/#/settings");
    await expect(tab.getByRole("heading", { level: 1 })).toBeVisible();
    await tab.getByRole("button", { name: button }).click();
    if (which === "every device") await answer(tab, true);
    await expect(tab).toHaveURL(/#\/login\?from=%2Fsettings$/);

    // The conversation left in sight hears of it at a glance: asked for here, it is not told otherwise.
    await expect(page).toHaveURL(/#\/login\?from=%2Fchat%2F/, { timeout: 8_000 });
    await expect(page.getByLabel(/password/i)).toBeVisible();
    await expect(endedLine(page)).toHaveCount(0);
    await page.reload();
    await expect(page.getByLabel(/password/i)).toBeVisible();
    await expect(endedLine(page)).toHaveCount(0);

    // Nor the tab put away, which hears of the end only when loaded again, as a phone does with it.
    await expect(away, "the tab put away heard of the end before it was loaded again").toHaveURL(/#\/personas$/);
    await away.reload();
    await expect(away).toHaveURL(/#\/login\?from=%2Fpersonas$/);
    await expect(away.getByLabel(/password/i)).toBeVisible();
    await expect(endedLine(away)).toHaveCount(0);

    // Signed in again, this browser no longer stands signed out by itself: an end from elsewhere is said.
    await enter(away, GATE_PASSWORD);
    await expect(away).toHaveURL(/#\/personas$/);
    await endedElsewhere(away, request);
    await goWithinThePage(away, "/settings");
    await expect(away).toHaveURL(/#\/login\?from=%2Fsettings$/);
    await expect(endedLine(away)).toBeVisible();
  });
}

test("a sign-out that does not reach the server leaves an end from elsewhere still said", async ({ page, request }) => {
  await page.goto("/#/settings");
  await enter(page, GATE_PASSWORD);
  await expect(page).toHaveURL(/#\/settings$/);

  // Asked for as the network goes: this device is still signed in, and Settings says the sign-out failed.
  await page.route("**/api/gate", (route) => (route.request().method() === "DELETE" ? route.abort() : route.continue()));
  await page.getByRole("button", { name: /sign out of this device/i }).click();
  await expect(errorLine(page)).toBeVisible();
  await expect(page).toHaveURL(/#\/settings$/);

  await endedElsewhere(page, request);
  await goWithinThePage(page, "/personas");
  await expect(page).toHaveURL(/#\/login\?from=%2Fpersonas$/);
  await expect(endedLine(page)).toBeVisible();
});

test.describe("the login that says why fits a phone", () => {
  /** Whether the part can be brought into sight, its top and then its end: nothing is cut off. */
  async function reachable(page: Page, part: Locator): Promise<string[]> {
    const { width, height } = page.viewportSize()!;
    const found: string[] = [];
    const name = ((await part.textContent()) || (await part.getAttribute("id")) || "a part").slice(0, 30);
    for (const block of ["start", "end"] as const) {
      await part.evaluate((el, at) => el.scrollIntoView({ block: at }), block);
      // Within a pixel: a scroll stops on the phone's own pixels, and a box can start between two.
      const box = (await part.boundingBox())!;
      if (block === "start" && box.y < -1) found.push(`"${name}" is cut off at the top`);
      if (block === "end" && box.y + box.height > height + 1) found.push(`"${name}" is cut off at the bottom`);
      if (box.x < -1 || box.x + box.width > width + 1) found.push(`"${name}" leaves the screen`);
    }
    // No word of its own wider than its box.
    if (await part.evaluate((el) => el.scrollWidth > el.clientWidth + 1)) found.push(`"${name}" spills sideways`);
    return found;
  }

  for (const locale of ["en", "fr", "de", "es"]) {
    test(`in ${locale}`, async ({ page, request }) => {
      await inLocale(page, locale);
      for (const [width, height, root] of [[390, 844, ""], [320, 640, "32px"]] as const) {
        await page.setViewportSize({ width, height });
        if (root) await page.addInitScript(rootAt, root);
        await page.goto("about:blank");
        expect((await page.request.post(`${GATED}/api/gate`, { data: { password: GATE_PASSWORD } })).status()).toBe(204);
        await page.goto("/#/settings");
        await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
        if (root) expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe(root);

        await endedElsewhere(page, request);
        await goWithinThePage(page, "/personas");
        await expect(endedLine(page, locale)).toBeVisible();
        await settled(page);
        const where = `at ${width}px in ${locale}`;
        // As it arrives, before anyone scrolls: the sentence is read from its start, and the field
        // has the focus all the same.
        const arrived = (await endedLine(page, locale).boundingBox())!;
        expect(arrived.y, `the sentence starts above the screen ${where}`).toBeGreaterThanOrEqual(0);
        expect(arrived.y, `the sentence starts below the screen ${where}`).toBeLessThan(height);
        expect(await page.evaluate(() => document.activeElement?.id), `the field does not have the focus ${where}`)
          .toBe("gate-password");
        expect(await misfits(page), where).toEqual([]);
        for (const part of [
          page.getByRole("heading", { name: "Evermind" }),
          endedLine(page, locale),
          page.locator("#gate-password"),
          page.getByRole("button", { name: t("login.enterButton", undefined, locale) }),
          page.getByText(t("login.localAccessNote", undefined, locale)),
        ]) {
          expect(await reachable(page, part), where).toEqual([]);
        }
      }
    });
  }
});

test("a page asked for as the session ends elsewhere is the one the login returns to", async ({ page, context, request }) => {
  // The order the race above can take, forced: the settings page's own call is held until every
  // session has ended, and the person asks for another page as its refusal comes back.
  await page.addInitScript(() => {
    const original = window.fetch;
    window.fetch = async (...args) => {
      const response = await original(...args);
      if (/(^|\/)api\/settings$/.test(String(args[0])) && response.status === 401) {
        const read = response.json.bind(response);
        response.json = () => {
          const body = read();
          // Before the page hears of the refusal, the address is already elsewhere.
          void body.then(() => (location.hash = "#/personas"));
          return body;
        };
      }
      return response;
    };
  });
  let release!: () => void;
  const held = new Promise<void>((heard) => {
    let first = true;
    void page.route("**/api/settings", async (route) => {
      if (!first || route.request().method() !== "GET") return route.continue();
      first = false;
      heard();
      await new Promise<void>((go) => (release = go));
      await route.continue();
    });
  });

  await page.goto("/#/settings");
  await enter(page, GATE_PASSWORD);
  await expect(page).toHaveURL(/#\/settings$/);
  await held;
  const cookie = (await context.cookies()).find((c) => c.name === "evermind_session");
  const elsewhere = { cookie: `evermind_session=${cookie!.value}` };
  expect((await request.delete(`${GATED}/api/gate/sessions`, { headers: elsewhere })).status()).toBe(204);
  release();

  await expect(page).toHaveURL(/#\/login\?from=%2Fpersonas$/);
  await enter(page, GATE_PASSWORD);
  await expect(page).toHaveURL(/#\/personas$/);
});

test("the login sends nobody to another site", async ({ page }) => {
  // Each a path to a browser that reads it as an address of its own: a tab in it is dropped.
  for (const from of ["//evil.example", "https://evil.example", "/\\evil.example", "/%09/evil.example"]) {
    // Opened afresh each time: within the page, a hash alone changes nothing the page has heard.
    await page.goto("about:blank");
    await page.goto(`/#/login?from=${from}`);
    await enter(page, GATE_PASSWORD);
    await expect(page).toHaveURL(`${GATED}/#/`);
    // Signed in already, the login moves on at once: to the same place.
    await page.goto("about:blank");
    await page.goto(`/#/login?from=${from}`);
    await expect(page).toHaveURL(`${GATED}/#/`);
    await page.request.delete(`${GATED}/api/gate`);
  }
});

test("a question open when the session ends goes with the page", async ({ page, context }) => {
  await page.goto("/#/login");
  await enter(page, GATE_PASSWORD);
  await expect(page).toHaveURL(`${GATED}/#/`);

  // Seeded through the page's own cookie: this server has a password, and data of its own.
  const api = page.request;
  const character = await (await api.post(`${GATED}/api/characters`, {
    data: { name: "Vane", kind: "character", greeting: "The door was already open." },
  })).json();
  const convo = await (await api.post(`${GATED}/api/conversations`, { data: { character_id: character.id } })).json();

  await page.goto(`/#/chat/${convo.id}`);
  const greeting = page.locator("[data-message-id]").first();
  await expect(greeting).toBeVisible();
  await greeting.getByTitle("Delete from here").click();
  await expect(page.getByRole("alertdialog")).toBeVisible();

  // The phone put away while asked, and the session ended meanwhile: on coming back the page asks
  // the server, is refused, and the router moves to the login without the browser saying so.
  await context.clearCookies();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page).toHaveURL(/#\/login\?from=/);
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(page.getByLabel(/password/i)).toBeEditable();
});

test("the API is locked without a session", async ({ request }) => {
  const r = await request.get(`${GATED}/api/characters`);
  expect(r.status()).toBe(401);
  expect(await r.json()).toEqual({ error: "Locked.", kind: "locked" });
});
