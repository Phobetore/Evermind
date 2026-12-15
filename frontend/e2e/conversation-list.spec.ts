import { expect, test } from "@playwright/test";
import { API } from "../playwright.config";
import { conversation, conversationWithReply, t } from "./fixtures";

/** The lists of conversations say, for each, the moment it is placed by. */

test("a branch made now is first and says so, though the messages it copied are older", async ({ page, request }) => {
  const convo = await conversationWithReply(request);
  const reply = (await conversation(request, convo.id)).messages.at(-1);
  // Its messages a little older than the branch, which the clock below makes a minute.
  await new Promise((done) => setTimeout(done, 2000));
  const branch = await (await request.post(`${API}/api/messages/${reply.id}/branch`, { data: {} })).json();

  const listed = await (await request.get(`${API}/api/conversations`)).json();
  expect(listed[0].id).toBe(branch.id);
  const copied = Date.parse(listed[0].last_message_at);
  expect(Date.parse(listed[0].active_at) - copied).toBeGreaterThanOrEqual(1500);
  // A minute after the messages were written: under a minute after the branch was made.
  await page.clock.setFixedTime(copied + 61_000);

  const justNow = t("time.justNow");
  const aMinute = t("time.minutesAgo", { count: 1 });
  await page.goto("/#/chat");
  const first = page.locator('a[href^="#/chat/"]').first();
  await expect(first).toHaveAttribute("href", `#/chat/${branch.id}`);
  await expect(first).toContainText(justNow);
  await expect(first).not.toContainText(aMinute);

  // The card's own list: the branch first, made just now; the conversation it came from, a minute ago.
  await page.goto(`/#/characters/${convo.character_id}`);
  const rows = page.locator("section", { has: page.getByRole("heading", { name: t("characters.detail.yourConversationsHeading") }) })
    .getByRole("button");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText(justNow);
  await expect(rows.last()).toContainText(aMinute);
});
