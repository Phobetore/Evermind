import { expect, test } from "@playwright/test";
import { API } from "../playwright.config";
import { addModel, conversationWithReply, damageColour, errorLine, replyEnds } from "./fixtures";

/** A conversation with something already in it, then pointed at an address
 *  where nothing is listening — which is what a stopped AI server looks like.
 *  The exchange comes first because asking for a suggestion on an empty
 *  conversation fails for its own reason, and would test that instead. */
async function conversationWithNoModel(request: import("@playwright/test").APIRequestContext) {
  const convo = await conversationWithReply(request);
  const off = await addModel(request, { base_url: "http://127.0.0.1:5999/v1", api_key: "x", model: "absent", name: "off" });
  await request.patch(`${API}/api/conversations/${convo.id}`, {
    data: { model_id: off.id },
  });
  return convo;
}

test("asking for a suggested message says the model did not answer", async ({ page, request }) => {
  const convo = await conversationWithNoModel(request);
  await page.goto(`/#/chat/${convo.id}`);
  await expect(page.locator("textarea").first()).toBeVisible();

  await page.locator('button[title="Write my reply for me (editable before sending)"]').click();

  const notice = page.getByText(/no answer from the model/i);
  await expect(notice, "nothing said the model had not answered").toBeVisible({ timeout: 20_000 });
  // Still there a while later: a message that fades is one nobody reads.
  await page.waitForTimeout(5_000);
  await expect(notice, "the notice vanished before it could be read").toBeVisible();
  // And not dressed as damage: not in the colour of an error.
  await expect(notice).not.toHaveCSS("color", await damageColour(page));
  await expect(errorLine(page), "a model that is merely off was reported as a fault").toHaveCount(0);
});

test("a reply that never comes says so too", async ({ page, request }) => {
  const convo = await conversationWithNoModel(request);
  await page.goto(`/#/chat/${convo.id}`);
  await expect(page.locator("textarea").first()).toBeVisible();

  await page.locator("textarea").first().fill("Bonjour ?");
  const ends = replyEnds(page, convo.id);
  await page.locator('button[title="Send"]').click();

  await ends;
  await expect(page.getByText(/no answer from the model/i)).toBeVisible();
  // Once, not twice: one for the reply, and not the leftover from a suggestion.
  await expect(page.getByText(/no answer from the model/i),
    "the notice was on screen twice at once").toHaveCount(1);
  await expect(errorLine(page),
    "a server that is merely off was reported as a fault").toHaveCount(0);
  // The message that was sent is still there to try again from.
  await expect(page.getByText("Bonjour ?")).toBeVisible();
});

// What the two above are not: a failure, in the colour the first is tested against, and in the line
// the second looks for none of.
test("a reply that fails is told in the colour of an error", async ({ page, request }) => {
  const convo = await conversationWithReply(request, { failing: true });
  await page.goto(`/#/chat/${convo.id}`);
  await expect(page.locator("textarea").first()).toBeVisible();
  // Once the page has settled: a name arriving moves the button from under a click.
  await page.waitForLoadState("networkidle");
  await page.locator('button[title="Regenerate"]').first().click({ force: true });

  const line = errorLine(page).first();
  await expect(line).toContainText("told to fail", { timeout: 20_000 });
  await expect(line).toHaveCSS("color", await damageColour(page));
});
