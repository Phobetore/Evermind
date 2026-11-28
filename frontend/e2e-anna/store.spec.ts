import { expect, test } from "@playwright/test";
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
