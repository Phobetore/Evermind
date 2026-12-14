import { expect, test, type APIRequestContext, type Page, type Route } from "@playwright/test";
import { API } from "../playwright.config";
import {
  answerLost, conversation, conversationWithReply, ERROR_LINE, errorLine, inLocale, makeCharacter, misfits,
  openPanel, settled, stopTurn, t,
} from "./fixtures";

/**
 * The persona a conversation is played as is the one ticked on the Personas page,
 * and the greeting of a new conversation names the player the way that page says.
 * With none yet, the start window asks for the name the story will use; in a
 * conversation, the panel changes the persona it is played as.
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

/** How many conversations a card has. */
const conversationsOf = async (request: APIRequestContext, id: string): Promise<number> =>
  (await (await request.get(`${API}/api/conversations?character_id=${id}`)).json()).length;

/** A card that names the player, and a conversation with it, played as the persona marked if one is. */
async function conversationNaming(request: APIRequestContext) {
  const character = await makeCharacter(request, {
    name: "Greeter", tagline: "{{user}} rencontre {{char}}.", scenario: "{{user}} arrive au port.",
  });
  return (await request.post(`${API}/api/conversations`, { data: { character_id: character.id } })).json();
}

/** The read of the personas the page sends next, answered. */
const personasRead = (page: Page) =>
  page.waitForResponse((r) => r.request().method() === "GET" && new URL(r.url()).pathname === "/api/personas");

/** The conversation's panel, once the conversation is on screen: opened before, its button may not be there yet. */
async function panelOn(page: Page, id: string, locale?: string) {
  await page.goto(`/#/chat/${id}`);
  await expect(page.locator("textarea").first()).toBeVisible();
  return openPanel(page, locale);
}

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
  const name = dialog.getByRole("textbox", { name: fr("cards.startChatModal.nameLabel") });
  // Heard with the box too, by who does not see what is under it.
  await expect(name).toHaveAccessibleDescription(
    `${fr("cards.startChatModal.nameHint", { name: "Greeter" })} ${fr("cards.startChatModal.nameKept")}`);
  await name.fill("Élise");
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
  expect(await conversationsOf(request, character.id)).toBe(0);
  expect(await personas(request)).toEqual([]);

  refused = false;
  await enter.click();
  await expect(opening(page)).toContainText("Bonsoir, Élise.");
  expect((await personas(request)).map((p) => p.name)).toEqual(["Élise"]);
  expect(await conversationsOf(request, character.id)).toBe(1);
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

for (const [what, unanswered] of [
  ["is refused", (route: Route) => route.abort()],
  ["starts but its answer is lost", answerLost],
] as const) {
  test(`a name typed whose conversation ${what} makes one persona and one conversation, entered again`, async ({
    page, request,
  }) => {
    const character = await makeCharacter(request, { name: "Greeter", greeting: "Bonsoir, {{user}}." });
    await phoneInFrench(page);
    let failed = false;
    await page.route("**/api/conversations", async (route) => {
      if (failed || route.request().method() !== "POST") return route.continue();
      failed = true;
      await unanswered(route);
    });

    const dialog = await startOn(page, character.id);
    await dialog.getByRole("textbox", { name: fr("cards.startChatModal.nameLabel") }).fill("Élise");
    const enter = dialog.getByRole("button", { name: fr("cards.startChatModal.enterButton") });
    await enter.click();
    await expect(errorLine(dialog)).toContainText(fr("errors.unreachable"));
    await enter.click();
    await expect(opening(page)).toContainText("Bonsoir, Élise.");
    expect((await personas(request)).map((p) => p.name)).toEqual(["Élise"]);
    expect(await conversationsOf(request, character.id)).toBe(1);
  });
}

test("a name typed once a start without one lost its answer starts a conversation that says it", async ({ page, request }) => {
  const character = await makeCharacter(request, { name: "Greeter", greeting: "Bonsoir, {{user}}." });
  await phoneInFrench(page);
  let lost = false;
  await page.route("**/api/conversations", async (route) => {
    if (lost || route.request().method() !== "POST") return route.continue();
    lost = true;
    await answerLost(route);
  });

  const dialog = await startOn(page, character.id);
  const enter = dialog.getByRole("button", { name: fr("cards.startChatModal.enterButton") });
  await enter.click();
  await expect(errorLine(dialog)).toContainText(fr("errors.unreachable"));
  await dialog.getByRole("textbox", { name: fr("cards.startChatModal.nameLabel") }).fill("Élise");
  await enter.click();
  // Not the one made without a name, which opens on "User".
  await expect(opening(page)).toContainText("Bonsoir, Élise.");
});

test("Enter in the name's box goes to the button that starts the story, in view on a small phone, and starts nothing by itself", async ({
  page, request,
}) => {
  const character = await makeCharacter(request, { name: "Greeter", greeting: "Bonsoir, {{user}}." });
  await inLocale(page, "fr");
  await page.setViewportSize({ width: 320, height: 640 });
  const dialog = await startOn(page, character.id);
  const name = dialog.getByRole("textbox", { name: fr("cards.startChatModal.nameLabel") });
  await page.evaluate(() => document.documentElement.style.setProperty("font-size", "32px"));
  await settled(page);
  await name.fill("Élise");
  await name.press("Enter");

  // Out of the box, the phone's keyboard closes; the choices under the box were not skipped unseen.
  const enter = dialog.getByRole("button", { name: fr("cards.startChatModal.enterButton") });
  await expect(enter).toBeFocused();
  await expect(enter).toBeInViewport({ ratio: 1 });
  await expect(enter).toBeEnabled();
  expect(await personas(request)).toEqual([]);
  expect(await conversationsOf(request, character.id)).toBe(0);

  await page.keyboard.press("Enter");
  await expect(opening(page)).toContainText("Bonsoir, Élise.");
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

test("in a conversation, the panel changes the persona it is played as, says once what that changes, and the card's scenario follows", async ({
  page, request,
}) => {
  const elise = await makePersona(request, "Élise");
  const corvin = await makePersona(request, "Corvin");
  const character = await makeCharacter(request, { name: "Greeter", scenario: "{{user}} arrive au port." });
  const convo = await (await request.post(`${API}/api/conversations`, { data: { character_id: character.id } })).json();
  await phoneInFrench(page);

  const panel = await panelOn(page, convo.id, "fr");
  const playing = panel.getByLabel(fr("chat.panel.youArePlaying"));
  await expect(playing).toHaveValue(elise.id);
  // One is marked: no persona would be played as her all the same, and is not offered.
  await expect(playing.locator("option")).toHaveText(["Élise", "Corvin"]);
  await expect(panel.getByText(fr("chat.panel.sceneAnchor.title"), { exact: true })).toBeVisible();
  await expect(panel.getByText("Élise arrive au port.", { exact: true })).toBeVisible();

  // What the AI will read is read again: a persona's description counts in it.
  const reread = page.waitForRequest((r) => r.url().includes(`/api/conversations/${convo.id}/outlook`));
  await playing.selectOption(corvin.id);
  const changed = panel.getByText(fr("chat.panel.persona.changed"));
  await expect(changed).toBeVisible();
  await expect(changed).toHaveAttribute("role", "status");
  await reread;
  await expect(panel.getByText("Corvin arrive au port.", { exact: true })).toBeVisible();
  await expect(playing).toHaveValue(corvin.id);
  expect((await conversation(request, convo.id)).persona_id).toBe(corvin.id);
});

test("until the personas come, a conversation names the player by the interface's word, never User", async ({ page, request }) => {
  await makePersona(request, "Élise");
  const convo = await conversationNaming(request);
  await phoneInFrench(page);
  let letGo = () => {};
  const waiting = new Promise<void>((resolve) => (letGo = resolve));
  let reads = 0;
  await page.route("**/api/personas", async (route) => {
    // The page's own read is late; the one the panel sends as it opens never answers.
    if (++reads > 1) return;
    await waiting;
    await route.continue();
  });

  const panel = await panelOn(page, convo.id, "fr");
  const playing = panel.getByLabel(fr("chat.panel.youArePlaying"));
  const you = fr("chat.panel.sceneAnchor.youFallback");
  await expect(panel.getByText(`${you} arrive au port.`, { exact: true })).toBeVisible();
  // Its place is held meanwhile: nothing under it moves as the personas come.
  await expect(playing).toBeDisabled();
  await expect(playing.locator("option")).toHaveText([fr("common.loading")]);
  letGo();
  await expect(panel.getByText("Élise arrive au port.", { exact: true })).toBeVisible();
  await expect(playing.locator("option")).toHaveText(["Élise"]);
  await expect(playing).toBeEnabled();
});

test("a read of the personas that answers after a later one does not take back what that one brought", async ({ page, request }) => {
  await makePersona(request, "Élise");
  const convo = await conversationNaming(request);
  await phoneInFrench(page);
  let letGo = () => {};
  const waiting = new Promise<void>((resolve) => (letGo = resolve));
  let first = true;
  await page.route("**/api/personas", async (route) => {
    if (!first) return route.continue();
    first = false;
    // Read before Corvin is made, and late to arrive.
    const response = await route.fetch();
    await waiting;
    await route.fulfill({ response });
  });

  await page.goto(`/#/chat/${convo.id}`);
  await expect(page.locator("textarea").first()).toBeVisible();
  await expect.poll(() => first).toBe(false);
  await makePersona(request, "Corvin");
  const panel = await openPanel(page, "fr");
  const offered = panel.getByLabel(fr("chat.panel.youArePlaying")).locator("option");
  await expect(offered).toHaveText(["Élise", "Corvin"]);
  const late = personasRead(page);
  letGo();
  await late;
  await page.evaluate(() => new Promise((drawn) => requestAnimationFrame(() => requestAnimationFrame(drawn))));
  await expect(offered).toHaveText(["Élise", "Corvin"]);
});

test("when the personas cannot be had, a conversation's panel says so with a way to read them again, and no screen names the player User", async ({
  page, request,
}) => {
  await makePersona(request, "Élise");
  const convo = await conversationNaming(request);
  await phoneInFrench(page);
  let reachable = false;
  await page.route("**/api/personas", (route) => (reachable ? route.continue() : route.abort()));
  const you = fr("chat.panel.sceneAnchor.youFallback");
  const summary = page.getByRole("dialog", { name: "Greeter" });
  const about = { name: fr("chat.cardSummary.aboutAriaLabel", { name: "Greeter" }) };

  await page.goto("/#/chat");
  await page.locator(`a[href="#/chat/${convo.id}"]`).getByRole("button", about).click();
  await expect(summary.getByText(`${you} rencontre Greeter.`, { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");

  await page.goto(`/#/chat/${convo.id}`);
  await page.locator("header").getByRole("button", about).click();
  await expect(summary.getByText(`${you} rencontre Greeter.`, { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");

  const panel = await openPanel(page, "fr");
  await expect(panel.getByText(`${you} arrive au port.`, { exact: true })).toBeVisible();
  await expect(panel.getByRole("alert")).toContainText(fr("errors.unreachable"));
  reachable = true;
  await panel.getByRole("alert").getByRole("button", { name: fr("common.reload") }).click();
  await expect(panel.getByText("Élise arrive au port.", { exact: true })).toBeVisible();
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await expect(panel.getByLabel(fr("chat.panel.youArePlaying")).locator("option")).toHaveText(["Élise"]);
});

test("with no persona, the panel offers none and its scenario names the player User, as the model reads it", async ({
  page, request,
}) => {
  const convo = await conversationNaming(request);
  await phoneInFrench(page);

  const panel = await panelOn(page, convo.id, "fr");
  const playing = panel.getByLabel(fr("chat.panel.youArePlaying"));
  await expect(playing.locator("option")).toHaveText([fr("cards.startChatModal.noPersonaOption")]);
  await expect(playing).toHaveValue("");
  await expect(panel.getByText("User arrive au port.", { exact: true })).toBeVisible();
});

test("the persona cannot be changed while a reply is being written", async ({ page, request }) => {
  await makePersona(request, "Élise");
  await makePersona(request, "Corvin");
  const slow = await conversationWithReply(request, { slowly: true });
  await phoneInFrench(page);

  await page.goto(`/#/chat/${slow.id}`);
  await page.locator("textarea").first().fill("Encore.");
  await page.locator(`button[title="${fr("chat.input.sendTitle")}"]`).click();
  try {
    const panel = await openPanel(page, "fr");
    await expect(panel.getByLabel(fr("chat.panel.youArePlaying"))).toBeDisabled();
  } finally {
    await stopTurn(request, slow.id);
  }
  await expect(page.getByLabel(fr("chat.panel.youArePlaying"))).toBeEnabled();
});

test("on a card's page, the author's words name the player by the persona marked, else the interface's word", async ({
  page, request,
}) => {
  const character = await makeCharacter(request, {
    name: "Greeter", tagline: "{{user}} rencontre {{char}}.", creator_notes: "Écrit pour {{user}}.",
  });
  await phoneInFrench(page);

  const you = fr("chat.panel.sceneAnchor.youFallback");
  await page.goto(`/#/characters/${character.id}`);
  await expect(page.getByText(`${you} rencontre Greeter.`, { exact: true })).toBeVisible();
  await expect(page.getByText(`Écrit pour ${you}.`, { exact: true })).toBeVisible();

  await makePersona(request, "Corvin");
  await page.reload();
  await expect(page.getByText("Corvin rencontre Greeter.", { exact: true })).toBeVisible();
  await expect(page.getByText("Écrit pour Corvin.", { exact: true })).toBeVisible();
});

test("a conversation started before any persona is played as the one marked since, and its card says that name, in it and in the list", async ({
  page, request,
}) => {
  const character = await makeCharacter(request, {
    name: "Greeter", description: "{{user}} arrive au port.", scenario: "{{user}} attend le bac.",
  });
  const convo = await (await request.post(`${API}/api/conversations`, { data: { character_id: character.id } })).json();
  expect(convo.persona_id).toBeNull();
  const corvin = await makePersona(request, "Corvin");
  expect(corvin.is_default).toBe(true);

  const panel = await panelOn(page, convo.id);
  await expect(panel.getByLabel(t("chat.panel.youArePlaying"))).toHaveValue(corvin.id);
  await expect(panel.getByText("Corvin attend le bac.", { exact: true })).toBeVisible();

  await page.goto("/#/chat");
  await page.locator(`a[href="#/chat/${convo.id}"]`).getByRole("button", { name: "About Greeter" }).click();
  await expect(page.getByRole("dialog", { name: "Greeter" }).getByText("Corvin arrive au port.")).toBeVisible();
});
