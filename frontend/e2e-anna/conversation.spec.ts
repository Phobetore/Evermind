import { expect, test, type Page } from "@playwright/test";
import { STORE } from "./keys";
import { answer, changeStore, conversationWith, makeCard, makeConversation, open, scriptModel, seed, storedUnder } from "./fixtures";

/** A conversation kept by the edition: what is done to it is there after a reload. */

const message = (page: Page, id: string) => page.locator(`[data-message-id="${id}"]`);

test("a conversation opens on the greeting, with the persona's name in it", async ({ page }) => {
  await seed(page, ({ data }) => data.personas.create({ name: "Owen", description: "", is_default: true }));
  const card = await makeCard(page, { name: "Greeter", greeting: "Welcome, {{user}}." });
  await open(page, `/characters/${card.id}`);
  await page.getByRole("button", { name: "Start a conversation" }).click();
  await page.getByRole("button", { name: "Enter the story" }).click();

  await expect(page).toHaveURL(/#\/chat\/[^/]+$/);
  await expect(page.locator("[data-message-id]").first()).toContainText("Welcome, Owen.");
  await page.reload();
  await expect(page.locator("[data-message-id]").first()).toContainText("Welcome, Owen.");
});

test("a conversation started on the second of three openings starts on it, the others beside it, and shows it after a reload", async ({ page }) => {
  // A blank one between: the ranks are the card's, not those of the openings shown.
  const card = await makeCard(page, { alternate_greetings: ["  ", "The lamp was still warm.", "Rain ran down the glass."] });
  await open(page, `/characters/${card.id}`);
  await page.getByRole("button", { name: "Next opening" }).click();
  await expect(page.getByText("The lamp was still warm.")).toBeVisible();
  await page.getByRole("button", { name: "Start a conversation" }).click();
  const starting = page.getByRole("dialog");
  await expect(starting).toContainText("Starts with opening 2 of 3");
  await starting.getByRole("button", { name: "Enter the story" }).click();

  await expect(page).toHaveURL(/#\/chat\/[^/]+$/);
  const opening = page.locator("[data-message-id]").first();
  await expect(opening).toContainText("The lamp was still warm.");
  await expect(opening).toContainText("2/3");
  await page.reload();
  await expect(opening).toContainText("The lamp was still warm.");
  await opening.getByRole("button", { name: "Previous variant" }).click();
  await expect(opening).toContainText("The door was already open.");
  await expect(opening).toContainText("1/3");
});

test("the persona a conversation is played as is changed in the panel, and is the one still there after a reload", async ({ page }) => {
  const mara = await seed(page, async ({ data }) => {
    await data.personas.create({ name: "Owen", description: "", is_default: true });
    return data.personas.create({ name: "Mara", description: "", is_default: false });
  });
  const convo = await makeConversation(page, { scenario: "{{user}} waits for the ferry." });
  await open(page, `/chat/${convo.id}`);
  const panel = page.locator("aside:has(textarea)");
  const openPanel = async () => {
    const opener = page.getByRole("button", { name: "Conversation memory and settings" });
    const close = page.getByRole("button", { name: "Close panel" });
    await expect(opener.or(close).first()).toBeVisible();
    if (await opener.isVisible()) await opener.click();
  };
  await openPanel();

  const playing = panel.getByRole("combobox", { name: "You are playing as" });
  await expect(playing.locator("option:checked")).toHaveText("Owen");
  await expect(panel.getByText("Owen waits for the ferry.", { exact: true })).toBeVisible();
  // With a persona marked, none would be played as that one all the same: it is not offered.
  await expect(playing.locator("option")).toHaveText(["Owen", "Mara"]);
  await playing.selectOption({ label: "Mara" });
  await expect(panel.getByRole("status").filter({ hasText: "From the next reply on, the AI calls you" })).toContainText("Mara");
  await expect(panel.getByText("Mara waits for the ferry.", { exact: true })).toBeVisible();

  await page.reload();
  await openPanel();
  await expect(playing).toHaveValue(mara.id);
  await expect(panel.getByText("Mara waits for the ferry.", { exact: true })).toBeVisible();
});

test("a message edited, a branch taken, a message deleted with what follows: each is there after a reload", async ({ page }) => {
  const convo = await conversationWith(page, ["Tell me.", "Nothing to tell.", "Then leave.", "As you wish."]);
  const [, question, reply, last, end] = convo.messages;
  await open(page, `/chat/${convo.id}`);

  await message(page, reply.id).getByTitle("Edit").click();
  await message(page, reply.id).locator("textarea").fill("Everything, in time.");
  await message(page, reply.id).getByRole("button", { name: "Save" }).click();
  await expect(message(page, reply.id).locator("textarea")).toHaveCount(0);
  await page.reload();
  await expect(message(page, reply.id)).toContainText("Everything, in time.");

  await message(page, last.id).getByTitle("Delete from here").click();
  await answer(page, true);
  await expect(message(page, last.id)).toHaveCount(0);
  await expect(message(page, end.id)).toHaveCount(0);
  await page.reload();
  await expect(message(page, reply.id)).toContainText("Everything, in time.");
  await expect(page.locator("[data-message-id]")).toHaveCount(3);

  await message(page, question.id).getByTitle("Branch the story from here").click();
  await answer(page, true);
  await expect(page).not.toHaveURL(new RegExp(convo.id));
  const branch = page.url().slice(page.url().lastIndexOf("/") + 1);
  await expect(page.locator("[data-message-id]")).toHaveCount(2);
  await page.reload();
  await expect(page.locator("[data-message-id]").last()).toContainText("Tell me.");
  await expect(page.locator("[data-message-id]")).toHaveCount(2);

  await open(page, "/chat");
  await expect(page.locator(`main a[href$="/chat/${branch}"]`)).toBeVisible();
  await expect(page.locator(`main a[href$="/chat/${convo.id}"]`)).toBeVisible();
});

test("two tabs that branch a story at the same instant give each branch a number of its own", async ({ page, context }) => {
  const convo = await conversationWith(page, ["Is anyone there?"]);
  await seed(page, ({ data }, id) => data.conversations.update(id, { title: "Harbour" }), convo.id);
  const other = await context.newPage();
  await other.goto("/seed.html");
  await other.waitForFunction(() => !!window.evermindSeed && !!window.evermindFake);
  for (const tab of [page, other]) await tab.evaluate((id) => window.evermindSeed!.data.conversations.get(id), convo.id);
  const titles: string[] = [];
  for (let round = 0; round < 4; round++) {
    titles.push(...await Promise.all([page, other].map((tab) =>
      tab.evaluate(async (id) => (await window.evermindSeed!.data.messages.branch(id)).title, convo.messages[0].id))));
  }
  expect(titles.sort()).toEqual([2, 3, 4, 5, 6, 7, 8, 9].map((n) => `Harbour (${n})`));
});

test("a branch is told apart from its story by its number, and one that stops at the person's message says so and asks for the reply when they do", async ({ page }) => {
  const convo = await conversationWith(page, ["Tell me.", "Nothing to tell."]);
  await seed(page, ({ data }, id) => data.conversations.update(id, { title: "Harbour night" }), convo.id);
  await scriptModel(page, "run", [{ pieces: ["Then listen."] }]);
  await open(page, `/chat/${convo.id}`);
  await message(page, convo.messages[1].id).getByTitle("Branch the story from here").click();
  await answer(page, true);
  await expect(page).not.toHaveURL(new RegExp(convo.id));
  const branch = page.url().slice(page.url().lastIndexOf("/") + 1);

  // Where Retry would be after a failure, and no failure is told.
  const stops = page.locator("[data-branch-end]");
  await expect(stops).toContainText("This branch stops at your message.");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await stops.getByRole("button", { name: "Ask for the reply" }).click();
  await expect(page.locator("[data-message-id]").last()).toContainText("Then listen.");
  await expect(stops).toHaveCount(0);
  await page.reload();
  await expect(page.locator("[data-message-id]")).toHaveCount(3);
  await expect(stops).toHaveCount(0);

  await open(page, "/chat");
  const row = (id: string) => page.locator(`main a[href$="/chat/${id}"]`);
  await expect(row(branch)).toContainText("Harbour night (2)");
  await expect(row(convo.id)).toContainText("Harbour night");
  await expect(row(convo.id)).not.toContainText("(2)");
});

test("deleting a conversation says what goes with it, its messages and the facts of its memory, and that what it cost stays", async ({ page }) => {
  const convo = await conversationWith(page, ["Tell me.", "Nothing to tell."]);
  await seed(page, async ({ data }, id) => {
    for (const content of ["She keeps the key.", "The ferry runs on Tuesdays."]) await data.memories.create(id, { content });
  }, convo.id);
  await open(page, "/chat");
  const row = page.locator(`main a[href$="/chat/${convo.id}"]`);
  const remove = () => row.getByRole("button", { name: "Delete", exact: true }).click();
  await remove();

  const box = page.getByRole("alertdialog");
  await expect(box).toHaveAccessibleName(/^Delete the conversation /);
  await expect(box).toHaveAccessibleDescription("Its 3 messages and its memory (2 facts, its summary) will be erased for good. Its spending stays in Spending, under its name.");
  await answer(page, false);
  await expect(row).toBeVisible();

  // A memory kept as it was before it said how many: the window does not count what goes.
  await changeStore(page, (entries) => {
    entries.get(`f/${convo.id}`)!.metadata = {};
  });
  await page.reload();
  await remove();
  await expect(box).toHaveAccessibleName(/^Delete the conversation /);
  await expect(box).toHaveAccessibleDescription("Its spending stays in Spending, under its name.");
  await answer(page, true);
  await expect(row).toHaveCount(0);
  await expect.poll(() => storedUnder(page, `c/${convo.id}`)).toEqual([]);
});

test("a message sent is not in its box again after a reload, however soon", async ({ page }) => {
  test.setTimeout(120_000);
  const box = page.locator("textarea").first();
  for (const wait of [100, 300, 500, 700, 900]) {
    const convo = await makeConversation(page);
    await scriptModel(page, "run", [{ pieces: Array.from({ length: 20 }, (_, n) => `word${n} `), every: 50 }]);
    await open(page, `/chat/${convo.id}`);
    await box.fill("Is there bread?");
    // Long enough for what is typed to be kept: what is lost otherwise is the draft, not the sending.
    await page.waitForTimeout(1_000);
    await page.getByTitle("Send", { exact: true }).click();
    await page.waitForTimeout(wait);
    await page.reload();
    await expect(page.locator("[data-message-id]")).toHaveCount(3, { timeout: 15_000 });
    await expect(page.locator("[data-message-id]").last()).toContainText("word19");
    await expect(box, `reloaded ${wait} ms after Send`).toHaveValue("");
    await page.reload();
    await expect(page.locator("[data-message-id]")).toHaveCount(3);
    await expect(box, `reloaded ${wait} ms after Send, then again`).toHaveValue("");
  }
});

test("a draft typed is back after a reload", async ({ page }) => {
  const convo = await makeConversation(page);
  await open(page, `/chat/${convo.id}`);
  await page.locator("textarea").first().fill("I was about to say");
  // Kept with the device's other values once the typing pauses: what Anna keeps, not the page.
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key) ?? "", STORE)).toContain("I was about to say");

  await page.reload();
  await expect(page.locator("textarea").first()).toHaveValue("I was about to say");
});

test("a message sent gets its reply, written in the story and there after a reload", async ({ page }) => {
  const convo = await makeConversation(page);
  await open(page, `/chat/${convo.id}`);
  await page.locator("textarea").first().fill("Are you there?");
  await page.getByRole("button", { name: "Send", exact: true }).click();

  // The stand-in of the host's models answers "Hello." to anything.
  await expect(page.locator("[data-message-id]").last()).toContainText("Hello.");
  await expect(page.locator("textarea").first()).toHaveValue("");
  await page.reload();
  await expect(page.locator("[data-message-id]")).toHaveCount(3);
  await expect(page.locator("[data-message-id]").nth(1)).toContainText("Are you there?");
  await expect(page.locator("[data-message-id]").last()).toContainText("Hello.");
});

test("a reply that only thought says to try again, nothing of another AI to take, and the next has room to think", async ({ page }) => {
  const convo = await makeConversation(page);
  // Its thinking fills the room a reply is sent: the next is sent what thinking takes too.
  await scriptModel(page, "run", [{ pieces: [], stop: "maxTokens", reasons: true }, { pieces: ["Now we wait."], reasons: true }]);
  await open(page, `/chat/${convo.id}`);
  await page.locator("textarea").first().fill("What now?");
  await page.getByTitle("Send", { exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText("The model spent its whole answer thinking and wrote nothing. Try again.");
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.locator(".msg-body").last()).toContainText("Now we wait.");
  await expect(page.getByRole("alert")).toHaveCount(0);
  const ceilings = await page.evaluate(() => window.evermindFake!.store.model.runs.map((run) => run.maxTokens));
  expect(ceilings).toEqual([1024, 1024 + 3072]);
});

test("a story with a page that cannot be read still opens, and says so", async ({ page }) => {
  // Long enough to fill pages: a story spills its oldest messages out of its root past 150 KB.
  const long = (n: number) => `${n} `.padEnd(40_000, "x");
  const convo = await conversationWith(page, [long(1), long(2), long(3), long(4), long(5), "The last word."]);
  await changeStore(page, (entries) => {
    const pages = [...entries.keys()].filter((key) => key.startsWith(`m/${convo.id}/`));
    expect(pages.length, "the story has pages").toBeGreaterThan(0);
    entries.delete(pages[0]);
  });

  await open(page, `/chat/${convo.id}`);
  await expect(page.getByText("Part of this could not be read. The rest is intact.")).toBeVisible();
  await expect(page.getByText("The last word.")).toBeVisible();
});
