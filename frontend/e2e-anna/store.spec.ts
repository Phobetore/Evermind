import { expect, test, type Page } from "@playwright/test";
import { changeStore, entry, makeConversation, open, storedKeys } from "./fixtures";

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

/** A tab of the edition, once the fake platform is loaded in it. */
async function tab(page: Page): Promise<Page> {
  await open(page, "/");
  await page.waitForFunction(() => !!window.evermindFake);
  return page;
}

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
