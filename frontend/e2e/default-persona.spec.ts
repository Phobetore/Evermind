import { expect, test, type APIRequestContext, type Page, type Route } from "@playwright/test";
import { API } from "../playwright.config";
import { answerLost, ERROR_LINE, inLocale, makeCharacter, misfits, t } from "./fixtures";

/**
 * The persona a conversation is played as is the one ticked on the Personas page,
 * and the greeting of a new conversation names the player the way that page says.
 * With none yet, the start window asks for the name the story will use.
 */

type Persona = { id: string; name: string; description: string; is_default: boolean };

async function makePersona(request: APIRequestContext, name: string): Promise<Persona> {
  return (await request.post(`${API}/api/personas`, { data: { name, description: "" } })).json();
}

async function personas(request: APIRequestContext): Promise<Persona[]> {
  return (await request.get(`${API}/api/personas`)).json();
}

/** The names of the personas that are marked, which is at most one. */
async function marked(request: APIRequestContext): Promise<string[]> {
  return (await personas(request)).filter((p) => p.is_default).map((p) => p.name);
}

// The servers are shared by the whole suite and the first persona made is marked,
// so each test starts with none and leaves none.
async function noPersonas(request: APIRequestContext) {
  for (const p of await personas(request)) await request.delete(`${API}/api/personas/${p.id}`);
}

test.beforeEach(async ({ request }) => noPersonas(request));
test.afterEach(async ({ request }) => noPersonas(request));

/** The card of a persona on the Personas page. */
const card = (page: Page, name: string) =>
  page.locator("main button", { has: page.getByRole("heading", { name }) });

test("a new conversation greets the persona ticked as the default, or User when none is", async ({
  page, request,
}) => {
  await makePersona(request, "Mara");
  const owen = await makePersona(request, "Owen");
  const character = await makeCharacter(request, { name: "Greeter", greeting: "Welcome, {{user}}." });

  async function tick(name: string, checked: boolean) {
    await page.goto("/#/personas");
    await card(page, name).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel(t("personas.useAsDefaultLabel")).setChecked(checked);
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toHaveCount(0);
  }

  /** The window that starts a conversation, with the persona it offers. */
  async function startWindow() {
    await page.goto(`/#/characters/${character.id}`);
    await page.getByRole("button", { name: "Start a conversation" }).click();
    return page.getByLabel("You are playing as");
  }
  const opening = page.locator("[data-message-id]").first();

  await tick("Owen", true);
  await expect.poll(() => marked(request)).toEqual(["Owen"]);
  await expect(card(page, "Owen")).toContainText("Default");
  await expect(card(page, "Mara")).not.toContainText("Default");

  // Offered before anyone touches it, and named in the greeting. With a persona
  // marked, "No persona" is not offered: it would get that persona all the same.
  const withOwen = await startWindow();
  await expect(withOwen.locator("option")).toHaveText(["Owen", "Mara"]);
  await expect(withOwen).toHaveValue(owen.id);
  await page.getByRole("button", { name: "Enter the story" }).click();
  await expect(opening).toContainText("Welcome, Owen.");

  await tick("Owen", false);
  await expect.poll(() => marked(request)).toEqual([]);

  const withNone = await startWindow();
  await expect(withNone.locator("option")).toHaveText([t("cards.startChatModal.noPersonaOption"), "Mara", "Owen"]);
  await expect(withNone).toHaveValue("");
  await page.getByRole("button", { name: "Enter the story" }).click();
  await expect(opening).toContainText("Welcome, User.");
});

test("the start window says nothing of a missing connection before it has read them", async ({
  page, request,
}) => {
  await makePersona(request, "Mara");
  const character = await makeCharacter(request, { name: "Greeter" });
  // A phone on a slow connection: the personas are the last to arrive.
  await page.route("**/api/personas", async (route) => {
    await new Promise((done) => setTimeout(done, 1500));
    await route.continue();
  });

  await page.goto(`/#/characters/${character.id}`);
  await page.getByRole("button", { name: "Start a conversation" }).click();
  const model = page.getByRole("dialog").getByRole("combobox", { name: "AI", exact: true });
  await expect(model.locator("option:checked")).toHaveText("Loading…");
  expect(await page.getByText("Add an AI first in Settings, My AIs").count()).toBe(0);

  await expect(model.locator("option:checked")).toContainText("e2e");
  await expect(page.getByText("Add an AI first in Settings, My AIs")).toHaveCount(0);
});

test("when the personas cannot be had, the start window says so and cannot start until it can", async ({
  page, request,
}) => {
  const mara = await makePersona(request, "Mara");
  const character = await makeCharacter(request, { name: "Greeter" });
  let reachable = false;
  await page.route("**/api/personas", (route) => (reachable ? route.continue() : route.abort()));

  await page.goto(`/#/characters/${character.id}`);
  await page.getByRole("button", { name: "Start a conversation" }).click();

  // Not an empty list: a conversation started now would be played as Mara all the same.
  await expect(page.getByRole("alert")).toContainText(t("errors.unreachable"));
  await expect(page.getByRole("button", { name: "Enter the story" })).toBeDisabled();
  await expect(page.getByLabel("You are playing as")).toHaveCount(0);

  reachable = true;
  await page.getByRole("button", { name: "Reload" }).click();
  await expect(page.getByLabel("You are playing as")).toHaveValue(mara.id);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Enter the story" })).toBeEnabled();
});

/** The first message of the conversation on screen, which is its opening. */
const opening = (page: Page) => page.locator("[data-message-id]").first();

/** A phone in French, as the person who asked for the name plays. */
async function phoneInFrench(page: Page) {
  await inLocale(page, "fr");
  await page.setViewportSize({ width: 390, height: 844 });
}

const fr = (key: string, vars?: Record<string, string | number>) => t(key, vars, "fr");

/** The start window over the card's page, as the home page opens it. */
async function startOn(page: Page, id: string) {
  await page.goto(`/#/characters/${id}?start=1`);
  return page.getByRole("dialog");
}

test("with no persona yet, the start window asks for the name the story says, and keeps it as the default persona", async ({
  page, request,
}) => {
  const character = await makeCharacter(request, { name: "Greeter", greeting: "Bonsoir, {{user}}." });
  await phoneInFrench(page);

  const dialog = await startOn(page, character.id);
  // What happens without a name is said before anyone enters.
  await expect(dialog).toContainText(fr("cards.startChatModal.nameHint", { name: "Greeter" }));
  await expect(dialog).toContainText(fr("cards.startChatModal.nameKept"));
  await dialog.getByRole("textbox", { name: fr("cards.startChatModal.nameLabel") }).fill("Élise");
  await dialog.getByRole("button", { name: fr("cards.startChatModal.enterButton") }).click();
  await expect(opening(page)).toContainText("Bonsoir, Élise.");

  const made = await personas(request);
  expect(made.map((p) => [p.name, p.description, p.is_default])).toEqual([["Élise", "", true]]);
  await page.goto("/#/personas");
  await expect(card(page, "Élise")).toContainText(fr("personas.defaultTag"));

  // The next start offers her, already chosen.
  const again = await startOn(page, character.id);
  await expect(again.getByLabel(fr("chat.panel.youArePlaying"))).toHaveValue(made[0].id);
});

test("with no persona and no name typed, the story says User, as the start window said, and no persona is made", async ({
  page, request,
}) => {
  const character = await makeCharacter(request, { name: "Greeter", greeting: "Bonsoir, {{user}}." });
  await phoneInFrench(page);

  const dialog = await startOn(page, character.id);
  await expect(dialog).toContainText(fr("cards.startChatModal.nameHint", { name: "Greeter" }));
  await dialog.getByRole("button", { name: fr("cards.startChatModal.enterButton") }).click();
  await expect(opening(page)).toContainText("Bonsoir, User.");
  expect(await personas(request)).toEqual([]);
});

test("a name whose persona cannot be made starts nothing and says why; asked again, one persona is made", async ({
  page, request,
}) => {
  const character = await makeCharacter(request, { name: "Greeter", greeting: "Bonsoir, {{user}}." });
  await phoneInFrench(page);
  let refused = true;
  await page.route("**/api/personas", (route) =>
    refused && route.request().method() === "POST" ? route.abort() : route.continue());

  const dialog = await startOn(page, character.id);
  await dialog.getByRole("textbox", { name: fr("cards.startChatModal.nameLabel") }).fill("Élise");
  const enter = dialog.getByRole("button", { name: fr("cards.startChatModal.enterButton") });
  await enter.click();
  await expect(dialog.locator(ERROR_LINE)).toContainText(fr("errors.unreachable"));
  const started = async () =>
    (await (await request.get(`${API}/api/conversations?character_id=${character.id}`)).json()).length;
  expect(await started()).toBe(0);
  expect(await personas(request)).toEqual([]);

  refused = false;
  await enter.click();
  await expect(opening(page)).toContainText("Bonsoir, Élise.");
  expect((await personas(request)).map((p) => p.name)).toEqual(["Élise"]);
  expect(await started()).toBe(1);
});

test("a persona made whose answer was lost is the one the story starts with, not a second of the same name", async ({
  page, request,
}) => {
  const character = await makeCharacter(request, { name: "Greeter", greeting: "Bonsoir, {{user}}." });
  await phoneInFrench(page);
  let lost = false;
  await page.route("**/api/personas", async (route: Route) => {
    if (lost || route.request().method() !== "POST") return route.continue();
    lost = true;
    await answerLost(route);
  });

  const dialog = await startOn(page, character.id);
  await dialog.getByRole("textbox", { name: fr("cards.startChatModal.nameLabel") }).fill("Élise");
  const enter = dialog.getByRole("button", { name: fr("cards.startChatModal.enterButton") });
  await enter.click();
  await expect(dialog.locator(ERROR_LINE)).toBeVisible();
  await enter.click();
  await expect(opening(page)).toContainText("Bonsoir, Élise.");
  expect((await personas(request)).map((p) => p.name)).toEqual(["Élise"]);
});

test("the start window's name, what it says under it and its button hold on a small phone with large text, in every language", async ({
  page, request,
}) => {
  const character = await makeCharacter(request, { name: "Greeter" });
  for (const locale of ["en", "fr", "de", "es"]) {
    await inLocale(page, locale);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/#/characters/${character.id}?start=1`);
    // A hash alone loads no page: loaded again, in the language just chosen, at its own root.
    await page.reload();
    const dialog = page.getByRole("dialog");
    const kept = dialog.getByText(t("cards.startChatModal.nameKept", undefined, locale));
    await expect(kept, locale).toBeVisible();
    expect(await misfits(page, "dialog"), locale).toEqual([]);
    await page.setViewportSize({ width: 320, height: 640 });
    await page.evaluate(() => document.documentElement.style.setProperty("font-size", "32px"));
    await kept.scrollIntoViewIfNeeded();
    await expect(kept, locale).toBeInViewport();
    expect(await misfits(page, "dialog"), locale).toEqual([]);
    await page.evaluate(() => document.documentElement.style.removeProperty("font-size"));
  }
});
