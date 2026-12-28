import { expect, test, type Page } from "@playwright/test";
import { API } from "../playwright.config";
import { addModel, cardEnds, inLocale, makeCharacter, MOCK, rootAt, t } from "./fixtures";
import { expectWithin, pageFactor } from "./pace";

/**
 * The card assistant is a job the server owns (see scripts/mock_llm.py for the stand-in model's
 * markers): the page watches the card being written, and a page that goes away finds the job again.
 *
 * A marker is a word in the brief, which the stand-in model reads. A card at the suite's pace takes
 * a few seconds; MOCK_THINKS adds two seconds of reasoning first, which gives a test room to act
 * while the job runs. SLOWLY is for a test that needs a job still going when it looks and does not
 * wait for the end: it stops it.
 */

const NAME = "Nyra the Cartographer";
const TAGLINE = "She sells maps of places that do not exist yet.";

const brief = (page: Page) => page.getByPlaceholder(/^Describe the character you want/);
const generate = (page: Page) => page.getByRole("button", { name: "Generate the card" });
const stop = (page: Page) => page.getByRole("button", { name: "Stop", exact: true });
const nameField = (page: Page) => page.getByLabel("Name", { exact: true });
const taglineField = (page: Page) => page.getByLabel("Tagline");
const chips = (page: Page) => page.getByRole("list", { name: "Fields written" }).getByRole("listitem");
const done = (page: Page) => chips(page).filter({ hasText: /done$/ });
/** What the form says under the assistant block once the job has ended. */
const said = (page: Page) => page.locator("p.break-words").filter({ hasText: /Press Generate again|ran out of room|spent its whole answer/ });

async function ask(page: Page, request: Parameters<typeof makeCharacter>[0], words: string) {
  // The connection to the stand-in model is made along with a card, as the other specs do.
  await makeCharacter(request);
  // A model that thinks teaches its AI that it reasons, which stops its ceiling being sent: an AI
  // of its own, so that the one every other test uses is left as it was.
  const own = /THINKS/.test(words)
    ? await addModel(request, { base_url: MOCK, model: `assist-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` })
    : null;
  await page.goto("/#/characters/new");
  if (own) await page.getByLabel(t("characters.assist.connectionSelectTitle")).selectOption(own.id);
  await brief(page).fill(words);
  await generate(page).click();
}

// A job left running would go on writing into the tests that come next.
test.afterEach(async ({ page, request }) => {
  const kept = await page.evaluate(() => localStorage.getItem("evermind:assist:new")).catch(() => null);
  if (kept) await request.delete(`${API}/api/characters/assist/${JSON.parse(kept).id}`);
});

test("a card is written under the eyes of the person, and fills the form", async ({ page, request }) => {
  const ended = cardEnds(page);
  await ask(page, request, "A seller of maps");

  await expect(stop(page)).toBeVisible();
  await expect(brief(page)).toBeDisabled();
  await expect(done(page).first(), "no field turned done before the end").toBeVisible();
  await ended;
  await expect(nameField(page)).toHaveValue(NAME);
  await expect(taglineField(page)).toHaveValue(TAGLINE);
  await expect(stop(page)).toHaveCount(0);
  await expect(brief(page)).toBeEnabled();
});

test("a card goes on being written while the page is away", async ({ page, request }) => {
  const ended = cardEnds(page);
  await ask(page, request, "A seller of maps MOCK_THINKS");
  await expect(stop(page)).toBeVisible();
  // Stop shows at the click; the job is found again once the server's answer has been written down.
  await expect.poll(() => page.evaluate(() => localStorage.getItem("evermind:assist:new")),
    { message: "the job written down" }).not.toBeNull();

  await page.reload();

  await expect(brief(page)).toHaveValue("A seller of maps MOCK_THINKS");
  await expect(brief(page)).toBeDisabled();
  await expect(stop(page)).toBeVisible();
  await ended;
  await expect(nameField(page)).toHaveValue(NAME);
  await expect(stop(page)).toHaveCount(0);
  const found = await page.evaluate(() => localStorage.getItem("evermind:assist:new"));
  expect(found, "the job was still remembered after its end").toBeNull();
});

test("a card cut short keeps what was written and says what is missing", async ({ page, request }) => {
  const ended = cardEnds(page);
  await ask(page, request, "A seller of maps MOCK_CUT");

  await ended;
  await expect(nameField(page)).toHaveValue(NAME);
  await expect(page.getByLabel("First message")).toHaveValue(/There you are/);
  const sentence = said(page);
  await expect(sentence).toContainText("ran out of room");
  await expect(sentence).toContainText("Alternate openings");
  await expect(sentence).toContainText("Tags");
  await expect(sentence).not.toContainText("Tagline");
  await expect(sentence).toContainText("Press Generate again");
});

test("stopping keeps what was complete", async ({ page, request }) => {
  const ended = cardEnds(page);
  await ask(page, request, "A seller of maps SLOWLY");

  await expect(done(page).first()).toBeVisible();
  await stop(page).click();

  await ended;
  await expect(stop(page)).toHaveCount(0);
  await expect(nameField(page)).toHaveValue(NAME);
  await expect(said(page)).toContainText("Stopped before the end");
  expect(await page.evaluate(() => localStorage.getItem("evermind:assist:new"))).toBeNull();
});

test("what is typed while the card is written is kept", async ({ page, request }) => {
  const ended = cardEnds(page);
  await ask(page, request, "A seller of maps MOCK_THINKS");
  await expect(stop(page)).toBeVisible();

  await nameField(page).fill("Typed meanwhile");

  await ended;
  await expect(taglineField(page)).toHaveValue(TAGLINE);
  await expect(stop(page)).toHaveCount(0);
  await expect(nameField(page)).toHaveValue("Typed meanwhile");
});

test("a model that only thinks is said so", async ({ page, request }) => {
  const ended = cardEnds(page);
  await ask(page, request, "A seller of maps MOCK_ONLY_THINKS");

  await expect(page.getByText(/The model is thinking/)).toBeVisible();
  await ended;
  await expect(said(page)).toContainText("spent its whole answer thinking");
  await expect(said(page)).toHaveAttribute("role", "alert");
  await expect(stop(page)).toHaveCount(0);
  await expect(nameField(page)).toHaveValue("");
});

test("an AI that answers in words is quoted as it wrote, and what to do then is said", async ({ page, request }) => {
  const words = "I would rather not write this one as it stands.\n\nWhat I can write instead:\n- **a rival** with a grudge "
    + "of her own;\n- <b>the harbour master</b>, who sees everything.\n\nWhich of the two do you prefer?";
  const ended = cardEnds(page);
  // A second AI, so that the assistant shows the list to choose another one from.
  await addModel(request, { base_url: MOCK, model: `another-${Date.now()}` });
  await ask(page, request, "A seller of maps MOCK_DECLINES");

  await ended;
  await expect(page.getByRole("alert")).toHaveText(t("errors.modelNoCard"));
  const quoted = page.locator("blockquote");
  await expect(quoted).toBeVisible();
  expect(await quoted.evaluate((el) => el.textContent)).toBe(words);
  expect(await quoted.evaluate((el) => (el as HTMLElement).innerText), "a line break is lost").toBe(words);
  await expect(quoted.locator("*")).toHaveCount(0);
  await expect(page.getByText(t("characters.assist.otherWayOrAi"))).toBeVisible();
  await expect(page.getByLabel(t("characters.assist.connectionSelectTitle"))).toBeEnabled();
  // Neither the whole card named as missing nor the press that would be answered the same.
  await expect(page.getByText(/Still missing/)).toHaveCount(0);
  await expect(brief(page)).toHaveValue("A seller of maps MOCK_DECLINES");
  await expect(brief(page)).toBeEnabled();

  // Asked again, what was said of the one before is gone.
  await brief(page).fill("A seller of maps");
  await generate(page).click();
  await expect(quoted).toHaveCount(0);
  await expect(nameField(page)).toHaveValue(NAME);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a tag typed again in another case is there once", async ({ page, request }) => {
  await makeCharacter(request);
  await page.goto("/#/characters/new");
  const box = page.getByPlaceholder("Add a tag, then Enter");
  await box.fill("Fantasy");
  await box.press("Enter");
  // The placeholder goes once there is a tag; the box keeps the focus, as for a person typing on.
  await page.keyboard.type(" fantasy ");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: /^Remove\s+fantasy$/i })).toHaveCount(1);
  // exact: a name given as text otherwise matches in any case, and would pass a lost spelling.
  await expect(page.getByRole("button", { name: "Remove Fantasy", exact: true })).toHaveCount(1);
});

test("a card that has tags keeps each of them once", async ({ page, request }) => {
  // Passes on the code before the fix too: the card's own tags replace the model's whole list, so
  // this path never doubled. It pins that it stays so. The stand-in model writes "fantasy" and
  // "mystery": the card's own spelling of the same tags.
  const card = await makeCharacter(request, { tags: ["Fantasy", " Mystery "] });
  await page.goto(`/#/characters/${card.id}/edit`);
  await brief(page).fill("A seller of maps");
  await generate(page).click();

  // The card ended: a field it had empty is filled, the ones it had are its own.
  await expect(page.getByLabel("Personality")).toHaveValue(/sly/);
  await expect(nameField(page)).toHaveValue("Vane");
  const tags = page.getByRole("button", { name: /^Remove\s+(fantasy|mystery)\s*$/i });
  await expect(tags).toHaveCount(2);
});

test("a brief of a hundred thousand characters is kept whole, and said too long for the model", async ({ page, request }, info) => {
  // On the blank page, before the app: how much slower than the reference PC this browser is.
  const factor = await pageFactor(page);
  await makeCharacter(request);
  await page.goto("/#/characters/new");
  const text = "A seller of maps who draws tomorrow. ".repeat(2_800).slice(0, 100_000);

  let started = Date.now();
  await brief(page).fill(text);
  const pasted = Date.now() - started;
  started = Date.now();
  await brief(page).press("End");
  await brief(page).pressSequentially("!");
  const typed = Date.now() - started;
  info.annotations.push({ type: "timing", description: `pasted in ${pasted} ms, one key after it in ${typed} ms` });
  expectWithin(pasted, 3_000, factor, "pasting froze the page");
  expectWithin(typed, 1_000, factor, "a key pressed in a long brief froze the page");
  expect((await brief(page).inputValue()).length).toBe(100_001);

  await generate(page).click();
  // The stand-in AI reads 16384 tokens, which the brief alone outgrows.
  const refused = page.getByText(/too long for this model/);
  await expect(refused).toBeVisible();
  await expect(refused).toContainText("this AI reads 16,384 at a time");
  await expect(brief(page)).toBeEnabled();
});

test("the panel fits a narrow phone", async ({ page, request }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await ask(page, request, "A seller of maps SLOWLY");

  await expect(done(page).first()).toBeVisible();
  const overflow = await page.evaluate(() => {
    const guilty = [...document.querySelectorAll("body *")]
      .filter((el) => {
        const box = el.getBoundingClientRect();
        return box.width > 0 && box.right > 321 && getComputedStyle(el).position !== "fixed";
      })
      .map((el) => el.tagName.toLowerCase() + "." + String(el.className).split(" ")[0]);
    return { page: document.documentElement.scrollWidth, guilty };
  });
  expect(overflow.guilty, `elements past the right edge: ${overflow.guilty}`).toEqual([]);
  expect(overflow.page).toBeLessThanOrEqual(320);
});

test("an opening the AI wrote that cannot be read is said, and the fields after it are kept", async ({ page, request }) => {
  const ended = cardEnds(page);
  // The stand-in model leaves straight quotes unescaped in a line of an alternate opening.
  await ask(page, request, "A seller of maps MOCK_STRAY_QUOTE");

  await ended;
  await expect(nameField(page)).toHaveValue(NAME);
  await expect(page.getByLabel(t("characters.form.exampleDialoguesLabel"))).toHaveValue(/Are your maps reliable/);
  await expect(page.getByRole("button", { name: /^Remove\s+mystery$/i })).toHaveCount(1);
  const sentence = said(page);
  await expect(sentence).toContainText("could not be read");
  await expect(sentence).toContainText("Alternate openings");
  await expect(sentence).not.toContainText("Tags");
  // Announced by a screen reader once, as it appears.
  await expect(sentence).toHaveAttribute("role", "status");
});

/** A card with every field the assistant writes, and a lorebook entry with a key. */
const FULL = {
  personality: "Dry.", scenario: "A storm.", alternate_greetings: ["Hello."], example_dialogues: "<START>",
  tags: ["sea"], lore_entries: [{ keys: ["lamp"], content: "It never goes out." }],
};

test("a card that lacks nothing says so before the call, and after it what was added", async ({ page, request }) => {
  const card = await makeCharacter(request, FULL);
  await page.goto(`/#/characters/${card.id}/edit`);
  const line = page.getByText(t("characters.assist.allFilled"));
  await expect(line).toBeVisible();

  const ended = cardEnds(page);
  await brief(page).fill("A seller of maps MOCK_LORE");
  await generate(page).click();
  await ended;
  await expect(page.getByRole("status").filter({ hasText: t("characters.assist.addedLore", { count: 1 }) })).toBeVisible();
  await expect(nameField(page)).toHaveValue("Vane");
  await expect(page.getByLabel("Personality")).toHaveValue("Dry.");

  // A card with a field left empty is not told it lacks nothing.
  const lacking = await makeCharacter(request, { ...FULL, scenario: "" });
  await page.goto(`/#/characters/${lacking.id}/edit`);
  await expect(brief(page)).toBeVisible();
  await expect(line).toHaveCount(0);
});

for (const locale of ["en", "fr", "de", "es"]) {
  test(`the line of a card that lacks nothing fits a small phone, in ${locale}, at the largest text`, async ({ page, request }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.addInitScript(rootAt, "32px");
    await inLocale(page, locale);
    const card = await makeCharacter(request, FULL);
    await page.goto(`/#/characters/${card.id}/edit`);
    const line = page.getByText(t("characters.assist.allFilled", undefined, locale));
    await expect(line).toBeVisible();
    // The line and the button above it, within the screen and their own boxes. The rest of the
    // form is not this test's: its lorebook and its tags are measured where they are made.
    for (const part of [line, page.getByRole("button", { name: t("characters.assist.generateButton", undefined, locale) })]) {
      const box = await part.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, overflow: el.scrollWidth - el.clientWidth };
      });
      expect(box.left, `${locale}: starts off the screen`).toBeGreaterThanOrEqual(0);
      expect(box.right, `${locale}: ends off the screen`).toBeLessThanOrEqual(320);
      expect(box.overflow, `${locale}: wider than its box`).toBeLessThanOrEqual(0);
    }
  });
}
