import { expect, test, type Page } from "@playwright/test";
import { changeStore, entry, makeConversation, open, storedKeys } from "./fixtures";
import { CATALOG } from "./keys";

/** The store as the edition finds it when it opens: written by a later version, or holding what an
 *  interrupted write left behind. */

test("a store of a version this build does not know shows why, not a blank page", async ({ page }) => {
  await open(page, "/");
  await changeStore(page, (entries) => entries.set("meta/schema", entry({ version: 2 })));

  await page.reload();
  const said = page.getByRole("alert");
  await expect(said).toContainText("was written by another version of Evermind");
  await expect(said.getByRole("button", { name: "Reload" })).toBeVisible();
  // Nothing written over what a later version keeps.
  await changeStore(page, (entries) => expect(entries.get("meta/schema")!.value).toEqual({ version: 2 }));
});

test("two tabs that write at the same instant lose nothing of each other, and one that goes meanwhile is noted", async ({ page, context }) => {
  const a = await tab(page);
  const b = await tab(await context.newPage());
  const write = (one: Page, name: string) => one.evaluate(async (name) => {
    const { host } = window.evermindFake!;
    for (let i = 0; i < 40; i++) await host.storage.set({ key: `probe/${name}-${i}`, value: i });
  }, name);
  const c = await tab(await context.newPage());
  const gone = await c.evaluate(() => window.evermindFake!.host.id);
  await Promise.all([write(a, "a"), write(b, "b"), c.goto("about:blank")]);
  expect((await storedKeys(a)).filter((key) => key.startsWith("probe/"))).toHaveLength(80);
  // Its sessions die some time after: the host heard it go.
  await write(a, "after");
  expect(await a.evaluate(() => JSON.parse(window.evermindFake!.store.dump()).model.closedAt)).toEqual([[gone, expect.any(Number)]]);
});

test("a conversation whose turn's record is broken opens on its story, and its next message gets its reply", async ({ page }) => {
  const convo = await makeConversation(page);
  for (const value of [{ turn: { run_id: "x" }, last: null }, { turn: { run_id: 5, partial: null }, last: { kind: 42 } }]) {
    await open(page, "/");
    await changeStore(page, (entries) => entries.set(`t/${convo.id}`, entry(value)));
    await open(page, `/chat/${convo.id}`);
    await page.reload();
    await expect(page.locator("[data-message-id]").first()).toContainText("The door was already open.");
    await expect(page.getByText("Something went wrong.")).toHaveCount(0);
    const replies = page.locator(".msg-body").filter({ hasText: "Hello." });
    const before = await replies.count();
    await page.locator("textarea").first().fill("Who is there?");
    await page.getByTitle("Send", { exact: true }).click();
    await expect(replies).toHaveCount(before + 1);
  }
});

test("a message refused by a full storage says why, and its words stay in the box", async ({ page }) => {
  const convo = await makeConversation(page);
  await open(page, `/chat/${convo.id}`);
  await page.evaluate(() => {
    const { store, change } = window.evermindFake!;
    return change(() => (store.quota = 1));
  });
  const box = page.locator("textarea").first();
  await box.fill("Who is there?");
  await page.getByTitle("Send", { exact: true }).click();
  await expect(page.getByText(
    "Your storage is full. Delete cards or conversations you no longer need, or the history of Spending, then try again.",
  ).first()).toBeVisible();
  await expect(box).toHaveValue("Who is there?");
  await expect(page.locator("[data-message-id]")).toHaveCount(1);
});

test("a message refused by a full storage keeps its words through a reload once room is made, with nothing typed since", async ({ page }) => {
  const convo = await makeConversation(page);
  await page.clock.install();
  await open(page, `/chat/${convo.id}`);
  const quota = (value: number | null) => page.evaluate((value) => {
    const { store, change } = window.evermindFake!;
    return change(() => (store.quota = value));
  }, value);
  await quota(1);
  const box = page.locator("textarea").first();
  await box.fill("Who is there?");
  await page.getByTitle("Send", { exact: true }).click();
  await expect(page.getByText("Your storage is full.").first()).toBeVisible();
  // Room is made elsewhere; the page waits a minute, and is reloaded.
  await quota(null);
  await page.clock.runFor(60_000);
  await page.reload();
  await expect(page.locator("textarea").first()).toHaveValue("Who is there?");
});

test("what an interrupted write left two days ago is gone after the app is opened", async ({ page }) => {
  const convo = await makeConversation(page);
  const DAY = 24 * 60 * 60 * 1000;
  const twoDaysAgo = new Date(Date.now() - 2 * DAY);
  const orphan = `media/${"e".repeat(32)}`;
  const orphanPage = `m/${convo.id}/${"f".repeat(12)}`;
  const recent = `media/${"d".repeat(32)}`;
  await changeStore(page, (entries) => {
    entries.set(orphan, entry({ type: "image/webp", data: "AAAA" }, twoDaysAgo));
    entries.set(orphanPage, entry({ messages: [] }, twoDaysAgo));
    // Written a moment ago: it may be a write still under way in another window.
    entries.set(recent, entry({ type: "image/webp", data: "AAAA" }));
    // The page that set this test up swept already: the last sweep is made a day old.
    entries.set("meta/swept", entry({ last: twoDaysAgo.toISOString().replace("Z", "000") }, twoDaysAgo));
  });

  await open(page, `/chat/${convo.id}`);
  await expect(page.locator("[data-message-id]").first()).toBeVisible();
  await expect.poll(async () => (await storedKeys(page)).filter((key) => [orphan, orphanPage].includes(key))).toEqual([]);
  expect(await storedKeys(page)).toContain(recent);
  expect(await storedKeys(page)).toContain(`c/${convo.id}`);
});

/** A tab of the edition. */
async function tab(page: Page): Promise<Page> {
  await open(page, "/");
  return page;
}

test("the platform's list of models is the one a test sets for every tab, its balance with it, or the stand-in's own", async ({ page, context }) => {
  const listed = (one: Page) => one.evaluate(() => window.evermindFake!.host.llm.catalog());
  const a = await tab(page);
  expect(await listed(a)).toMatchObject({ models: expect.arrayContaining([expect.objectContaining({ modelName: "qwen3.8-flash" })]), quota: { remainingCU: 1000 } });
  const set = { models: [{ modelName: "only", pricing: { unit: "per_million_tokens", inputCU: 1, outputCU: 2 } }], quota: { remainingCU: 7 } };
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [CATALOG, JSON.stringify(set)]);
  const b = await tab(await context.newPage());
  expect(await listed(b)).toEqual(set);
  await a.reload();
  expect(await listed(await tab(a))).toEqual(set);
});

test("two tabs are windows on one server: what one writes or sends, the other reads", async ({ page, context }) => {
  const a = await tab(page);
  const b = await tab(await context.newPage());
  await a.evaluate(() => window.evermindFake!.host.storage.set({ key: "probe/a", value: 1 }));
  expect(await b.evaluate(() => window.evermindFake!.host.storage.get({ key: "probe/a" }))).toMatchObject({ exists: true, value: 1 });
  await b.evaluate(() => window.evermindFake!.host.storage.set({ key: "probe/b", value: 2 }));
  // The second tab's write did not take the first one's away.
  await a.reload();
  await tab(a);
  expect(await storedKeys(a)).toEqual(expect.arrayContaining(["probe/a", "probe/b"]));

  // A turn sent in one tab is the host's, and the other sees it.
  const session = await a.evaluate(async () => {
    const { host } = window.evermindFake!;
    const { app_session_uuid } = await host.agent.create({ system_prompt: "p" }, null);
    for await (const frame of host.agent.run({ app_session_uuid, content: "Hi", run_id: "run-probe" }, { firstFrameTimeoutMs: 60_000 })) void frame;
    return app_session_uuid;
  });
  const status = await b.evaluate(
    (s) => window.evermindFake!.host.agent.runStatus({ app_session_uuid: s, run_id: "run-probe" }), session,
  );
  expect(status).toMatchObject({ status: "completed" });
  expect(await b.evaluate(() => window.evermindFake!.store.model.runs.length)).toBe(1);
});
