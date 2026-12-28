import { expect, test, type Page } from "@playwright/test";
import {
  answer, changeStore, closeWindow, conversationWith, entry, hostRuns, keep, makeConversation, open, openTab, scriptModel, speaks, stored, turnRoot,
} from "./fixtures";
import { stopControl } from "../e2e/fixtures";

/** A reply written by the stand-in of the host's models, as a person sees it: word after word, on
 *  a page that is reloaded, closed, opened twice, and on a narrow phone. The model is asked once
 *  for each reply, whatever the windows do. */

const messages = (page: Page) => page.locator("[data-message-id]");
/** The newest words on screen: the reply being written has no message yet, only its bubble. */
const newest = (page: Page) => page.locator(".msg-body").last();
const box = (page: Page) => page.locator("textarea").first();
const stopButton = (page: Page) => page.getByTitle("Stop generation");

async function send(page: Page, text: string, title = "Send") {
  await box(page).fill(text);
  await page.getByTitle(title, { exact: true }).click();
}

/** A reply that comes in `n` pieces, `every` ms apart: "Word 1. Word 2. …". */
const slowly = (n: number, every: number) => ({
  pieces: Array.from({ length: n }, (_, i) => `Word ${i + 1}. `), every, firstAfter: 100,
});

test("a message gets its reply, written as it comes", async ({ page }) => {
  const convo = await makeConversation(page);
  await scriptModel(page, "run", [slowly(8, 600)]);
  await open(page, `/chat/${convo.id}`);
  await send(page, "Are you there?");

  await expect(newest(page)).toContainText("Word 2.");
  await expect(newest(page)).not.toContainText("Word 8.");
  await expect(stopButton(page)).toBeVisible();
  await expect(newest(page)).toContainText("Word 8.");
  await expect(stopControl(page)).toHaveCount(0);
  await expect(messages(page)).toHaveCount(3);

  await page.reload();
  await expect(messages(page)).toHaveCount(3);
  await expect(messages(page).nth(1)).toContainText("Are you there?");
  await expect(messages(page).nth(2)).toContainText("Word 1. Word 2. Word 3. Word 4. Word 5. Word 6. Word 7. Word 8.");
  expect(await hostRuns(page)).toBe(1);
});

test("stop keeps the words that arrived", async ({ page }) => {
  const convo = await makeConversation(page);
  await scriptModel(page, "run", [{ ...slowly(40, 400), afterCancel: 0 }]);
  await open(page, `/chat/${convo.id}`);
  await send(page, "Tell me everything.");

  await expect(newest(page)).toContainText("Word 3.");
  await stopButton(page).click();
  await expect(stopControl(page)).toHaveCount(0);
  await expect(messages(page)).toHaveCount(3);
  const reply = messages(page).nth(2);
  await expect(reply).toContainText("Word 1. Word 2. Word 3.");
  await expect(reply).not.toContainText("Word 40.");

  await page.reload();
  await expect(messages(page).nth(2)).toContainText("Word 3.");
  await expect(messages(page).nth(2)).not.toContainText("Word 40.");
  expect(await hostRuns(page)).toBe(1);
});

test("a stop heard at once never shows it is being asked", async ({ page }) => {
  const convo = await makeConversation(page);
  await scriptModel(page, "run", [{ ...slowly(40, 400), afterCancel: 0 }]);
  await open(page, `/chat/${convo.id}`);
  await send(page, "Tell me everything.");
  await expect(newest(page)).toContainText("Word 3.");

  // Every change of the page is looked at: a state shown for one frame is a flicker all the same.
  await page.evaluate(() => {
    const look = () => {
      if (document.querySelector('button[title="Stopping…"], button[aria-label="Stopping…"]')) {
        (window as { stoppingSeen?: boolean }).stoppingSeen = true;
      }
    };
    new MutationObserver(look).observe(document.body, { subtree: true, childList: true, attributes: true });
  });
  await stopButton(page).click();
  await expect(stopControl(page)).toHaveCount(0);
  await expect(page.getByTitle("Send", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as { stoppingSeen?: boolean }).stoppingSeen ?? false), "the stop flickered").toBe(false);
});

test("a reload while a reply is written shows it still coming, then whole", async ({ page }) => {
  const convo = await makeConversation(page);
  await scriptModel(page, "run", [slowly(16, 600)]);
  await open(page, `/chat/${convo.id}`);
  await send(page, "Go on.");
  await expect(newest(page)).toContainText("Word 2.");

  await page.reload();
  await expect(stopButton(page)).toBeVisible();
  await expect(newest(page)).toContainText("Word 1.");
  await expect(newest(page)).not.toContainText("Word 16.");
  await expect(newest(page)).toContainText("Word 16.", { timeout: 20_000 });
  await expect(stopControl(page)).toHaveCount(0);
  await expect(messages(page)).toHaveCount(3);
  expect(await hostRuns(page)).toBe(1);
});

test("a reply whose window was closed is found by the next one", async ({ page }) => {
  const convo = await makeConversation(page);
  await scriptModel(page, "run", [slowly(12, 700)]);
  await open(page, `/chat/${convo.id}`);
  await send(page, "Wait for me.");
  await expect(newest(page)).toContainText("Word 2.");

  // The next window opens once the first has been silent for longer than a living page ever is.
  const next = await closeWindow(page, { after: 61_000 });
  await expect(messages(next)).toHaveCount(3, { timeout: 20_000 });
  await expect(messages(next).nth(2)).toContainText("Word 1. Word 2.");
  await expect(messages(next).nth(2)).toContainText("Word 12.");
  await expect(stopControl(next)).toHaveCount(0);
  await next.reload();
  await expect(messages(next)).toHaveCount(3);
  await expect(messages(next).nth(2)).toContainText("Word 12.");
  expect(await hostRuns(next)).toBe(1);
});

/** A reply whose window closed after its first words, and nothing of it can be read back since:
 *  the next window opens on what had come. */
async function cutByAClosedWindow(page: Page) {
  const convo = await makeConversation(page);
  // Nothing of a turn can be read back once its window is gone.
  await keep(page, { framesKeptMs: 0, sessionsKeptMs: 0 });
  await scriptModel(page, "run", [slowly(40, 700)]);
  await open(page, `/chat/${convo.id}`);
  await send(page, "Stay.");
  await expect(newest(page)).toContainText("Word 2.");
  // What had come is in the turn's root, as the page beats.
  await expect.poll(async () => (await turnRoot(page, convo.id))?.turn?.partial ?? "").toContain("Word 2.");

  const next = await closeWindow(page, { after: 61_000 });
  await expect(messages(next)).toHaveCount(3, { timeout: 20_000 });
  return next;
}

const closedTooLong = "The window that was writing this reply was closed too long for it to be read back.";

test("a reply cut by a closed window keeps what had come, marked cut short, says why, and Retry writes another", async ({ page }) => {
  const next = await cutByAClosedWindow(page);
  const reply = messages(next).nth(2);
  await expect(reply).toContainText("Word 1. Word 2.");
  await expect(reply).not.toContainText("Word 40.");
  await expect(reply.getByText("interrupted", { exact: true })).toBeVisible();
  // Said on this window, which never asked for it: the one that did is gone.
  await expect(next.getByRole("alert")).toHaveText(closedTooLong);

  await scriptModel(next, "run", [{ pieces: ["A new reply."] }]);
  await next.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(reply).toContainText("A new reply.");
  await expect(reply.getByText("interrupted", { exact: true })).toHaveCount(0);
  await expect(next.getByRole("alert")).toHaveCount(0);
  expect(await hostRuns(next)).toBe(2);
  await next.reload();
  await expect(messages(next).nth(2)).toContainText("A new reply.");
  await expect(next.getByRole("alert")).toHaveCount(0);
});

test("a closed window's end is no longer said once the story is cut back past it", async ({ page }) => {
  const next = await cutByAClosedWindow(page);
  await expect(next.getByRole("alert")).toHaveText(closedTooLong);

  await messages(next).nth(1).getByTitle("Delete from here").click();
  await answer(next, true);
  await expect(messages(next)).toHaveCount(1);
  await next.reload();
  await expect(messages(next)).toHaveCount(1);
  // Long enough for the page to have read how the last turn ended.
  await next.waitForTimeout(2_000);
  await expect(next.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
  await expect(next.getByRole("alert")).toHaveCount(0);
});

test("a reply whose window closed before its first word says so, and Retry writes it", async ({ page }) => {
  const convo = await makeConversation(page);
  await keep(page, { framesKeptMs: 0, sessionsKeptMs: 0 });
  // Two minutes before its first word: the window is gone long before.
  await scriptModel(page, "run", [{ pieces: ["Too late."], firstAfter: 120_000 }]);
  await open(page, `/chat/${convo.id}`);
  await send(page, "Hello?");
  await expect(stopButton(page)).toBeVisible();
  // Gone once the turn was sent to the host.
  await expect.poll(async () => (await turnRoot(page, convo.id))?.turn?.stream_id ?? null)
    .not.toBeNull();

  const next = await closeWindow(page, { after: 61_000 });
  await expect(next.getByRole("alert")).toHaveText("The window that was writing this reply was closed too long for it to be read back.", { timeout: 20_000 });
  await expect(messages(next)).toHaveCount(2);
  await scriptModel(next, "run", [{ pieces: ["Here at last."] }]);
  await next.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(messages(next)).toHaveCount(3);
  await expect(messages(next).nth(2)).toContainText("Here at last.");
  await expect(next.getByRole("alert")).toHaveCount(0);
  expect(await hostRuns(next)).toBe(2);
});

for (const [what, title, after] of [
  ["a new version", "Regenerate", "Here at last."], ["more of a reply", "Continue the reply", "A first reply. Here at last."],
]) {
  test(`${what} lost whole with its window leaves the reply as it was and says so, and Retry asks for the same again`, async ({ page }) => {
    const convo = await conversationWith(page, ["Hello?", "A first reply."]);
    await keep(page, { framesKeptMs: 0, sessionsKeptMs: 0 });
    await scriptModel(page, "run", [{ pieces: ["Too late."], firstAfter: 120_000 }]);
    await open(page, `/chat/${convo.id}`);
    await expect(messages(page)).toHaveCount(3);
    await messages(page).nth(2).getByTitle(title).click();
    await expect.poll(async () => (await turnRoot(page, convo.id))?.turn?.stream_id ?? null).not.toBeNull();

    const next = await closeWindow(page, { after: 61_000 });
    await expect(next.getByRole("alert")).toHaveText(closedTooLong, { timeout: 20_000 });
    const reply = messages(next).nth(2);
    await expect(reply).toContainText("A first reply.");
    await expect(reply.getByText("interrupted", { exact: true })).toHaveCount(0);
    await scriptModel(next, "run", [{ pieces: ["Here at last."] }]);
    await next.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(reply).toContainText(after);
    await expect(next.getByRole("alert")).toHaveCount(0);
    await expect(messages(next)).toHaveCount(3);
    expect(await hostRuns(next)).toBe(2);
  });
}

test("regenerate adds a version, and the arrows go between them after a reload", async ({ page }) => {
  const convo = await makeConversation(page);
  await scriptModel(page, "run", [{ pieces: ["The first answer."] }, { pieces: ["The second answer."] }]);
  await open(page, `/chat/${convo.id}`);
  await send(page, "Answer me.");
  const reply = messages(page).nth(2);
  await expect(reply).toContainText("The first answer.");

  await reply.getByTitle("Regenerate").click();
  await expect(reply).toContainText("The second answer.");
  await expect(messages(page)).toHaveCount(3);

  await page.reload();
  const again = messages(page).nth(2);
  await expect(again).toContainText("The second answer.");
  await again.getByRole("button", { name: "Previous variant" }).click();
  await expect(again).toContainText("The first answer.");
  await again.getByRole("button", { name: "Next variant or regenerate" }).click();
  await expect(again).toContainText("The second answer.");
  expect(await hostRuns(page)).toBe(2);
});

test("continue adds to the reply on screen", async ({ page }) => {
  const convo = await makeConversation(page);
  await scriptModel(page, "run", [{ pieces: ["She waited."] }, { pieces: [" Then she left."] }]);
  await open(page, `/chat/${convo.id}`);
  await send(page, "And then?");
  const reply = messages(page).nth(2);
  await expect(reply).toContainText("She waited.");

  await reply.getByTitle("Continue the reply").click();
  await expect(reply).toContainText("She waited. Then she left.");
  await expect(messages(page)).toHaveCount(3);
  await page.reload();
  await expect(messages(page).nth(2)).toContainText("She waited. Then she left.");
});

test("more of a reply that stopped inside an action keeps it in one piece, while it is written and once it is kept", async ({ page }) => {
  const convo = await makeConversation(page);
  // Cut inside the action, which the model then closes where the reply stopped.
  await scriptModel(page, "run", [
    { pieces: ["*She walks to the door and"], stop: "maxTokens" },
    { pieces: ["* ", "opens ", "it ", "slowly. ", '"Come ', 'in." ', "*She ", "smiles.*"], every: 500 },
  ]);
  await open(page, `/chat/${convo.id}`);
  await send(page, "And then?");
  const reply = messages(page).nth(2);
  await expect(reply.locator(".rp-prose em")).toHaveText("She walks to the door and");

  await reply.getByTitle("Continue the reply").click();
  // The action is drawn closed as it comes, and what follows it waits until it is known to be outside.
  await expect(page.locator(".rp-prose em").last()).toHaveText("She walks to the door and opens it slowly.");
  await expect(page.locator(".rp-prose").last()).not.toContainText("*");
  for (let round = 0; round < 2; round++) {
    await expect(reply.locator(".rp-prose")).toHaveText('She walks to the door and opens it slowly. "Come in." She smiles.');
    await expect(reply.locator(".rp-prose em")).toHaveText(["She walks to the door and opens it slowly.", "She smiles."]);
    await page.reload();
  }
});

test("a message edited is sent again, and gets a new reply", async ({ page }) => {
  const convo = await conversationWith(page, ["Where is the key?", "Under the mat."]);
  const [, question, reply] = convo.messages;
  await scriptModel(page, "run", [{ pieces: ["In the drawer, as always."] }]);
  await open(page, `/chat/${convo.id}`);

  await page.locator(`[data-message-id="${reply.id}"]`).getByTitle("Delete from here").click();
  await answer(page, true);
  const asked = page.locator(`[data-message-id="${question.id}"]`);
  await asked.getByTitle("Edit").click();
  await asked.locator("textarea").fill("Where is the other key?");
  await asked.getByRole("button", { name: "Save" }).click();
  await expect(asked).toContainText("Where is the other key?");
  await asked.getByTitle("Regenerate").click();

  await expect(messages(page)).toHaveCount(3);
  await expect(messages(page).last()).toContainText("In the drawer, as always.");
  await page.reload();
  await expect(messages(page).nth(1)).toContainText("Where is the other key?");
  await expect(messages(page).last()).toContainText("In the drawer, as always.");
  await expect(page.getByText("Under the mat.")).toHaveCount(0);
});

test.describe("write for me", () => {
  // The phone's project at 390 px wide, the desktop as it is.
  test.beforeEach(async ({ page }, info) => {
    if (info.project.name === "phone") await page.setViewportSize({ width: 390, height: 844 });
  });

  const pen = (page: Page) => page.getByTitle("Write my reply for me (editable before sending)");
  /** The streams the host was asked, and how long before its end the last one was left, in ms. */
  const asked = (page: Page) => page.evaluate(() => {
    const { store } = window.evermindFake!;
    store.pull();
    const { streams } = store.model;
    return { systems: streams.map((s) => s.request.systemPrompt ?? ""), early: streams.at(-1)!.until - store.now() };
  });

  test("write for me puts a line in the box", async ({ page }) => {
    const convo = await makeConversation(page);
    await scriptModel(page, "stream", [{ pieces: ["I step ", "closer."] }]);
    await open(page, `/chat/${convo.id}`);
    await expect(messages(page).first()).toBeVisible();

    await pen(page).click();
    await expect(box(page)).toHaveValue("I step closer.");
    await expect(messages(page)).toHaveCount(1);
  });

  test("write for me goes on from what is typed, its start never said twice, and pressed again writes only its own part again", async ({ page }) => {
    const convo = await makeConversation(page);
    const typed = "I set the lantern down";
    await scriptModel(page, "stream", [
      { pieces: ["I set the ", "lantern down ", "and step back."] }, { pieces: ["and ", "close the door."] },
    ]);
    await open(page, `/chat/${convo.id}`);
    await expect(messages(page).first()).toBeVisible();
    await box(page).fill(typed);

    await pen(page).click();
    await expect(box(page)).toHaveValue(`${typed} and step back.`);
    await expect(pen(page)).toBeEnabled();
    await pen(page).click();
    await expect(box(page)).toHaveValue(`${typed} and close the door.`);
    // Each was told what was typed, and only that, as the start of the message.
    const { systems } = await asked(page);
    expect(systems.map((system) => system.includes(`«${typed}»`))).toEqual([true, true]);
    await expect(messages(page)).toHaveCount(1);
  });

  test("write for me that repeats itself is stopped, and the box holds what came before", async ({ page }) => {
    const convo = await makeConversation(page);
    const start = "*I put the letter down.* Sit down first.";
    const said = ["She called us all.", "She helped us all."];
    const loop = Array.from({ length: 160 }, (_, i) => ` ${said[i % 2]}`);
    await scriptModel(page, "stream", [{ pieces: [start, ...loop], every: 30, stop: "maxTokens" }]);
    await open(page, `/chat/${convo.id}`);
    await expect(messages(page).first()).toBeVisible();

    await pen(page).click();
    await expect(box(page)).toHaveValue(`${start} ${said.join(" ")}`);
    // Left long before its end: the rest of the loop is not waited for.
    expect((await asked(page)).early).toBeGreaterThan(500);
    await expect(messages(page)).toHaveCount(1);
  });
});

test("out of credits says why, in the person's language", async ({ page }) => {
  await speaks(page, "fr");
  const convo = await makeConversation(page);
  await scriptModel(page, "run", [{ pieces: [], fail: { code: "quota_exceeded", after: -1 } }]);
  await open(page, `/chat/${convo.id}`);
  await send(page, "Bonjour.", "Envoyer");

  await expect(page.getByText("Vous n'avez plus assez d'Energy pour cette réponse.", { exact: false })).toBeVisible();
  await expect(page.getByText("Mes IA", { exact: false })).toHaveCount(0);
  await expect(page.locator('a[href*="/settings/ai"]')).toHaveCount(0);
});

test("a reply too dear, of a model known to reason, says more Energy is needed, is asked no more, and leaves the story as it was", async ({ page }) => {
  const convo = await makeConversation(page);
  await open(page, "/");
  // The model is known to reason: its replies are asked with room for that, which costs the most.
  await changeStore(page, (entries) => entries.set("hm/qwen3.8-flash", entry({ reasons: 1 })));
  const dear = { pieces: [], fail: { code: "quota_exceeded", after: -1 } };
  await scriptModel(page, "run", [dear, { pieces: ["Asked twice."] }]);
  await open(page, `/chat/${convo.id}`);
  await send(page, "Are you there?");

  await expect(page.getByText("You do not have enough Energy left for this reply.", { exact: false })).toBeVisible();
  await expect(messages(page)).toHaveCount(2);
  expect(await page.evaluate(() => {
    const { runs, refused } = window.evermindFake!.store.model;
    return [runs.length, refused.length];
  })).toEqual([0, 1]);
  await page.reload();
  await expect(page.getByText("You do not have enough Energy left for this reply.", { exact: false })).toBeVisible();
  await expect(messages(page)).toHaveCount(2);
});

test("nothing leads to My AIs under a reply cut short", async ({ page }) => {
  const convo = await makeConversation(page);
  await scriptModel(page, "run", [{ pieces: ["She began to say"], stop: "maxTokens" }]);
  await open(page, `/chat/${convo.id}`);
  await send(page, "Speak.");

  const reply = messages(page).nth(2);
  await expect(reply).toContainText("She began to say");
  await expect(reply.getByRole("button", { name: "Continue", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Let Evermind set it" })).toHaveCount(0);
  await expect(page.getByText("My AIs", { exact: false })).toHaveCount(0);
  await expect(page.locator('a[href*="/settings/ai"]')).toHaveCount(0);
});

test("two tabs of one window show the reply once, and it comes whole", async ({ page }) => {
  const convo = await makeConversation(page);
  await scriptModel(page, "run", [slowly(12, 600)]);
  await open(page, `/chat/${convo.id}`);
  await send(page, "Both of you.");
  await expect(newest(page)).toContainText("Word 1.");

  // The pages that lead the turn, in turn, as the store holds it while the reply is written.
  const hands: string[] = [];
  let watching = true;
  const watched = (async () => {
    while (watching) {
      const lead = (await turnRoot(page, convo.id))?.turn?.page;
      if (lead && hands.at(-1) !== lead) hands.push(lead);
      await page.waitForTimeout(150);
    }
  })();
  const other = await openTab(page, { sameWindow: true });
  await expect(newest(other)).toContainText("Word 1.");
  for (const tab of [page, other]) {
    await expect(messages(tab)).toHaveCount(3, { timeout: 20_000 });
    await expect(messages(tab).nth(2)).toContainText("Word 12.");
    await expect(tab.locator(".msg-body").filter({ hasText: "Word 1." })).toHaveCount(1);
  }
  watching = false;
  await watched;
  // Handed over once at most, to the tab that came after: never taken back.
  expect(hands.length, `led by ${hands.join(", ")}`).toBeLessThanOrEqual(2);
  await other.reload();
  await expect(messages(other)).toHaveCount(3);
  expect(await hostRuns(other)).toBe(1);
});

test.describe("a turn that ends, or waits, as on a server", () => {
  // The phone's project at 390 px wide, the desktop as it is.
  test.beforeEach(async ({ page }, info) => {
    if (info.project.name === "phone") await page.setViewportSize({ width: 390, height: 844 });
  });

  /** Nothing of the page, nor of the story, scrolls sideways. */
  const sideways = (page: Page) => page.evaluate(() =>
    [document.scrollingElement!, ...document.querySelectorAll<HTMLElement>(".overflow-y-auto")]
      .filter((b) => b.scrollWidth > b.clientWidth).map((b) => b.tagName.toLowerCase() + "." + b.className));
  /** How many times `said` is on screen in the newest words. */
  const timesIn = async (page: Page, said: string) => (await newest(page).innerText()).split(said).length - 1;

  test("more of a reply whose model says its end again does not show it twice, while it comes or once it is kept", async ({ page }) => {
    const convo = await makeConversation(page);
    const said = "like a man who counts his coins";
    await scriptModel(page, "run", [
      { pieces: [`He rattles the change in his palm, ${said}`] },
      { pieces: ['"like a man ', "who counts ", "his coins", ", slowly. ", "Then he ", "puts them away."], every: 700 },
    ]);
    await open(page, `/chat/${convo.id}`);
    await send(page, "And then?");
    const reply = messages(page).nth(2);
    await expect(reply).toContainText(said);

    await reply.getByTitle("Continue the reply").click();
    await expect(stopButton(page)).toBeVisible();
    // Looked at all along: what the model says again never shows, not even its first words.
    const seen = new Set<string>();
    while (await stopControl(page).count()) {
      seen.add(await newest(page).innerText().catch(() => ""));
      await page.waitForTimeout(100);
    }
    for (const text of seen) expect(text.split("like a man").length - 1, text).toBeLessThanOrEqual(1);
    expect([...seen].some((text) => text.includes("slowly.") && !text.includes("puts them away"))).toBe(true);
    await expect(reply).toContainText(`${said}, slowly. Then he puts them away.`);
    await page.reload();
    await expect(messages(page).nth(2)).toContainText(`${said}, slowly. Then he puts them away.`);
    expect(await timesIn(page, "like a man")).toBe(1);
    expect(await hostRuns(page)).toBe(2);
  });

  test("a reply that repeats itself is stopped, says so, offers to write it again and never to continue it, and stays so after a reload", async ({ page }) => {
    const convo = await makeConversation(page);
    const [first, second] = ["She called us all.", "She helped us all."];
    const loop = Array.from({ length: 60 }, (_, i) => `${i % 2 ? second : first} `);
    await scriptModel(page, "run", [{ pieces: ["*She puts the letter down.* ", "Sit down first. ", ...loop], every: 30, stop: "maxTokens" }]);
    await open(page, `/chat/${convo.id}`);
    await send(page, "What happened that night?");

    const check = async () => {
      const reply = messages(page).nth(2);
      await expect(reply.getByText("This reply was stopped because it was repeating itself.")).toBeVisible();
      // What came before the repeat, with its first time.
      await expect(reply).toContainText(`Sit down first. ${first} ${second}`);
      expect([await timesIn(page, first), await timesIn(page, second)]).toEqual([1, 1]);
      await expect(reply.getByRole("button", { name: "Try again", exact: true })).toBeVisible();
      await expect(reply.getByRole("button", { name: "Continue", exact: true })).toHaveCount(0);
      await expect(reply.getByTitle("Continue the reply")).toHaveCount(0);
      await expect(reply.getByText("interrupted", { exact: true })).toHaveCount(0);
      expect(await sideways(page)).toEqual([]);
    };
    await check();
    await page.reload();
    await expect(messages(page)).toHaveCount(3);
    await check();
    // The host was asked to stop it: the loop is not written to its end.
    const run = await page.evaluate(() => {
      const { store } = window.evermindFake!;
      store.pull();
      return store.model.runs[0];
    });
    expect(run.cancelledAt).not.toBeNull();

    // Written again beside it, by one more ask of the model.
    await scriptModel(page, "run", [{ pieces: ["She left before dawn."] }]);
    await messages(page).nth(2).getByRole("button", { name: "Try again", exact: true }).click();
    await expect(messages(page).nth(2)).toContainText("She left before dawn.");
    await expect(messages(page).nth(2)).toContainText("2/2");
    await expect(messages(page).nth(2).getByText("This reply was stopped because it was repeating itself.")).toHaveCount(0);
    expect(await hostRuns(page)).toBe(2);
  });

  test("before the first word the page says that the model is thinking, and for how long, after a reload too", async ({ page }) => {
    const convo = await makeConversation(page, { name: "Juno" });
    await scriptModel(page, "run", [{ pieces: ["At ", "last."], reasons: true, firstAfter: 14_000 }]);
    await open(page, `/chat/${convo.id}`);
    await send(page, "Think about it.");

    const waits = page.getByText(/^Juno is thinking… \d+ s$/);
    await expect(waits).toBeVisible();
    const seconds = async () => Number(/(\d+) s$/.exec(await waits.innerText())![1]);
    const before = await seconds();
    await page.reload();
    await expect(waits).toBeVisible();
    // Counted from when the turn began, not from when this page opened.
    expect(await seconds()).toBeGreaterThanOrEqual(before);
    await expect(messages(page)).toHaveCount(3, { timeout: 20_000 });
    await expect(messages(page).nth(2)).toContainText("At last.");
    await expect(page.getByText("is thinking")).toHaveCount(0);
    expect(await hostRuns(page)).toBe(1);
  });

  test("two messages left without a reply lose their mark together once one comes", async ({ page }) => {
    const convo = await makeConversation(page);
    await scriptModel(page, "run", [{ pieces: [], stop: "contentFilter" }, { pieces: [], stop: "contentFilter" }, { pieces: ["I heard you both times."] }]);
    await open(page, `/chat/${convo.id}`);
    const marks = page.locator("[data-unanswered-mark]");
    await send(page, "Are you there?");
    await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
    await send(page, "Hello?");
    await expect(messages(page)).toHaveCount(3);
    await expect(marks).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();

    await send(page, "Answer me.");
    await expect(messages(page)).toHaveCount(5);
    await expect(messages(page).nth(4)).toContainText("I heard you both times.");
    await expect(marks).toHaveCount(0);
    await page.reload();
    await expect(messages(page)).toHaveCount(5);
    await expect(marks).toHaveCount(0);
    // Kept so, and not only drawn so: with the reply cut away, no older message says it waits.
    const root = await stored<{ tail: { role: string; meta: Record<string, unknown> }[] }>(page, `c/${convo.id}`);
    expect(root!.tail.map((m) => "unanswered" in m.meta)).toEqual([false, false, false, false, false]);
  });
});

test.describe("at 320 px", () => {
  test.use({ viewport: { width: 320, height: 640 } });

  test("nothing scrolls sideways while a reply is written", async ({ page }) => {
    const convo = await makeConversation(page, { name: "A name long enough to run past the edge of a narrow phone" });
    await scriptModel(page, "run", [{ pieces: ["A word far too long to fit: ", "y".repeat(80), " and more after it. ", ...slowly(20, 500).pieces], every: 500 }]);
    await open(page, `/chat/${convo.id}`);
    await send(page, "A question with a word far too long to fit: " + "x".repeat(80));
    await expect(newest(page)).toContainText("y".repeat(80));
    await expect(stopButton(page)).toBeVisible();

    const wider = await page.evaluate(() => {
      const boxes = [document.scrollingElement!, ...document.querySelectorAll<HTMLElement>(".overflow-y-auto")];
      return boxes.filter((b) => b.scrollWidth > b.clientWidth).map((b) => b.tagName.toLowerCase() + "." + b.className);
    });
    expect(wider, "scrolls sideways").toEqual([]);
    await expect(stopButton(page)).toBeVisible();
  });
});
