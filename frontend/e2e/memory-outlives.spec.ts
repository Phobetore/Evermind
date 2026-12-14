import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { chat, conversation, errorLine, makeConversation, openPanel, replyEnds } from "./fixtures";

/** A Remember or a Condense goes on when its page is left, as a reply does, while another
 *  conversation is answered; coming back shows it running, then what it did. The fake model takes
 *  twelve seconds over a memory request in a conversation that says MOCK_SLOW_MEMORY, and n seconds
 *  over one that says MOCK_MEMORY_HELD_n: each test holds it only as long as its rule needs. */

const MARK = "This conversation's memory could not be updated";

/** A story of five exchanges, under the eight replies that would bring the automatic pass; each
 *  says `memory`, which sets how long the fake model holds a pass over it. */
async function slowStory(request: APIRequestContext, memory = "MOCK_SLOW_MEMORY") {
  const convo = await makeConversation(request);
  for (let n = 1; n <= 5; n++) {
    const content = `Turn ${n}. ${memory}`;
    expect((await chat(request, { conversation_id: convo.id, mode: "send", content })).ok()).toBe(true);
  }
  return convo.id as string;
}

/** Ten facts, one a turn, drawn at once from the story, then two passes more over one exchange
 *  each: Condense leaves the facts of the two newest passes alone, and merges the ten. */
async function threePasses(request: APIRequestContext, id: string) {
  expect((await request.post(`${API}/api/conversations/${id}/memories/extract`)).ok()).toBe(true);
  for (let n = 6; n <= 7; n++) {
    const content = `Turn ${n}. MOCK_MEMORY_HELD_0`;
    expect((await chat(request, { conversation_id: id, mode: "send", content })).ok()).toBe(true);
    expect((await request.post(`${API}/api/conversations/${id}/memories/extract`)).ok()).toBe(true);
  }
}

const running = async (request: APIRequestContext, id: string): Promise<boolean> =>
  (await conversation(request, id)).memory_running;

/** The panel of the conversation, opened if the screen is too narrow to open it by itself. */
async function panelOf(page: Page, id: string) {
  await page.goto(`/#/chat/${id}`);
  await expect(page.locator("textarea").first()).toBeVisible();
  return openPanel(page);
}

/** Away from the conversation: home, then another character's conversation, whose reply is read
 *  while the memory of the first is still being worked on. */
async function elsewhere(page: Page, request: APIRequestContext, id: string) {
  await page.goto("/#/");
  await expect(page.locator("main h1")).toBeVisible();
  const other = await makeConversation(request, { name: `Other ${Date.now()}` });
  await page.goto(`/#/chat/${other.id}`);
  await page.locator("textarea").first().fill("Hello there.");
  const ends = replyEnds(page, other.id);
  await page.getByTitle("Send", { exact: true }).click();
  await ends;
  await expect(page.locator("[data-message-id]")).toHaveCount(3);
  expect(await running(request, id), "the first conversation's memory is no longer being worked on").toBe(true);
}

for (const { name, button, story, before, after } of [
  {
    name: "Remember",
    button: "Remember",
    // The pass asked from the page is held twelve seconds: it outlasts a whole other reply.
    story: "MOCK_SLOW_MEMORY",
    before: async () => {},
    after: "Turn 5 happened (MOCK_SLOW_MEMORY).",
  },
  {
    name: "Condense",
    button: "Condense",
    // Ten facts, one a turn, enough to merge, and two passes after them: they say
    // MOCK_SLOW_MEMORY, so the merge asked from the page is the one held twelve seconds.
    story: "MOCK_MEMORY_HELD_0",
    before: threePasses,
    after: "The whole story so far, in one line.",
  },
]) {
  test(`a ${name} goes on while its page is left and another conversation is answered`, { tag: "@desktop" }, async ({ page, request }) => {
    const id = await slowStory(request, story);
    await before(request, id);
    let panel = await panelOf(page, id);
    await panel.getByRole("button", { name: button, exact: true }).click();
    await expect.poll(() => running(request, id)).toBe(true);

    await elsewhere(page, request, id);

    panel = await panelOf(page, id);
    const asked = panel.getByRole("button", { name: button, exact: true });
    // Found running: as if asked from here, both buttons waiting.
    await expect(asked).toBeDisabled();
    await expect(asked.locator(".animate-spin")).toBeVisible();
    await expect(panel.getByRole("button", { name: button === "Remember" ? "Condense" : "Remember", exact: true })).toBeDisabled();
    // Then done, and what it did is there.
    await expect(asked).toBeEnabled({ timeout: 20_000 });
    // Not exact: a fact is drawn with the turn it was drawn from.
    await expect(panel.getByText(after)).toBeVisible();
    await expect(errorLine(panel)).toHaveCount(0);
    expect(await running(request, id)).toBe(false);
  });
}

test("a Remember that fails after its page was left is told on the header and in the panel", { tag: "@desktop" }, async ({ page, request }) => {
  // Held four seconds, then refused: long enough to be left for the home page while it runs.
  const id = await slowStory(request, "MOCK_MEMORY_HELD_4 MOCK_FORGETS");
  let panel = await panelOf(page, id);
  await panel.getByRole("button", { name: "Remember", exact: true }).click();
  await expect.poll(() => running(request, id)).toBe(true);
  await page.goto("/#/");
  await expect(page.locator("main h1")).toBeVisible();
  expect(await running(request, id), "the Remember ended before its page was left").toBe(true);
  await expect.poll(async () => (await conversation(request, id)).memory_error?.error ?? null, { timeout: 20_000 })
    .toBe("The mock was told to forget.");

  await page.goto(`/#/chat/${id}`);
  await expect(page.locator("textarea").first()).toBeVisible();
  const close = page.getByRole("button", { name: "Close panel" });
  if (await close.isVisible()) await close.click();
  await expect(page.getByRole("img", { name: MARK })).toBeVisible();

  panel = await panelOf(page, id);
  await expect(errorLine(panel)).toHaveText("The model reported an error: The mock was told to forget.");
  await expect(panel.getByRole("button", { name: "Try again", exact: true })).toBeEnabled();
});

test("two conversations are answered at the same time", async ({ request }) => {
  const [first, second] = [await makeConversation(request), await makeConversation(request)];
  for (const id of [first.id, second.id]) {
    await request.patch(`${API}/api/conversations/${id}`, { data: { author_note: "SLOWLY" } });
  }
  const turn = async (id: string) => (await request.get(`${API}/api/conversations/${id}/turn`)).json();
  const ask = (id: string) => request.post(`${API}/api/chat`, {
    data: { conversation_id: id, mode: "send", content: "Go on.", message_mode: "say" },
  });

  expect((await ask(first.id)).ok()).toBe(true);
  expect((await ask(second.id)).ok()).toBe(true);
  // The second reply has words before the first has ended: it did not wait for it.
  await expect.poll(async () => (await turn(second.id)).text ?? "", { timeout: 20_000 }).not.toBe("");
  expect((await turn(first.id)).running, "the first reply ended before the second began").toBe(true);

  for (const id of [first.id, second.id]) {
    await expect.poll(async () => (await turn(id)).running, { timeout: 60_000 }).toBe(false);
    const { messages } = await conversation(request, id);
    expect(messages.at(-1).role).toBe("assistant");
    expect(messages.at(-1).variants[0].length).toBeGreaterThan(0);
  }
});

/** Ten facts, one a turn, enough to merge, and two passes after them. A merge reads the facts
 *  and the character's name, not the story: the name says how long the fake model holds it. */
async function tenFacts(request: APIRequestContext, mergeHeld: number) {
  const id = await slowStory(request, "MOCK_MEMORY_HELD_0");
  await threePasses(request, id);
  const { character_id } = await conversation(request, id);
  const name = `Vane MOCK_MEMORY_HELD_${mergeHeld}`;
  expect((await request.put(`${API}/api/characters/${character_id}`, { data: { name } })).ok()).toBe(true);
  return id;
}

test("Try again under a failed Condense condenses, and the line and the mark go when it does", { tag: "@desktop" }, async ({ page, request }) => {
  test.setTimeout(120_000);
  // Neither merge is held: the page stays while they run.
  const id = await tenFacts(request, 0);
  // A Condense that fails, its asker gone: the fake model refuses a merge that names MOCK_FORGETS.
  const { character_id } = await conversation(request, id);
  const rename = (name: string) =>
    request.put(`${API}/api/characters/${character_id}`, { data: { name: `${name} MOCK_MEMORY_HELD_0` } });
  expect((await rename("Vane MOCK_FORGETS")).ok()).toBe(true);
  expect((await request.post(`${API}/api/conversations/${id}/memories/consolidate`)).status()).toBe(502);
  expect((await conversation(request, id)).memory_error?.operation).toBe("consolidate");
  expect((await rename("Vane")).ok()).toBe(true);

  const panel = await panelOf(page, id);
  const line = errorLine(panel);
  await expect(line).toHaveText("Could not condense the facts: The model reported an error: The mock was told to forget.");
  const asked: string[] = [];
  page.on("request", (r) => r.method() === "POST" && r.url().includes("/memories/") && asked.push(r.url()));
  await panel.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(panel.getByText("The whole story so far, in one line.")).toBeVisible({ timeout: 20_000 });
  expect(asked.map((url) => url.split("/memories/")[1])).toEqual(["consolidate"]);
  await expect(line).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Try again", exact: true })).toHaveCount(0);
  expect((await conversation(request, id)).memory_error).toBeNull();
  const close = panel.getByRole("button", { name: "Close panel" });
  if (await close.isVisible()) await close.click();
  await expect(page.getByRole("img", { name: MARK })).toHaveCount(0);
});

test("a panel left open elsewhere meets a Condense under way when it asks, follows it, and shows what it merged", { tag: "@desktop" }, async ({ page, request }) => {
  // The other device's merge is held four seconds: it outlasts the poll, the click and the spinner.
  const id = await tenFacts(request, 4);
  const panel = await panelOf(page, id);
  await expect(panel.getByText("Turn 5 happened (MOCK_SLOW_MEMORY).")).toBeVisible();

  // Another device asks for it while this panel stays open.
  const other = request.post(`${API}/api/conversations/${id}/memories/consolidate`);
  await expect.poll(() => running(request, id)).toBe(true);
  const condense = panel.getByRole("button", { name: "Condense", exact: true });
  await condense.click();
  await expect(condense.locator(".animate-spin")).toBeVisible();
  await expect(panel.getByRole("button", { name: "Remember", exact: true })).toBeDisabled();
  await expect(panel.getByText("The whole story so far, in one line.")).toBeVisible({ timeout: 20_000 });
  await expect(panel.getByText("Turn 5 happened (MOCK_SLOW_MEMORY).")).toHaveCount(0);
  await expect(condense).toBeEnabled();
  await expect(errorLine(panel)).toHaveCount(0);
  expect((await other).ok()).toBe(true);
});
