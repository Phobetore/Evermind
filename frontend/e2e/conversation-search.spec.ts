import { expect, test, type APIRequestContext, type Page, type Route } from "@playwright/test";
import { API } from "../playwright.config";
import { badGateway, conversation, conversationWithReply, inLocale, makeConversation, misfits, rootAt, stamp, t } from "./fixtures";

/** The list of conversations searched: its titles and its characters' names at once, its messages by
 *  the server once the typing pauses, a conversation found by a message opened at that message. */

const field = (page: Page, locale = "en") =>
  page.getByRole("searchbox", { name: t("chatList.searchPlaceholder", undefined, locale) });
const rows = (page: Page) => page.locator('main a[href^="#/chat/"]');
const row = (page: Page, id: string) => page.locator(`main a[href^="#/chat/${id}"]`);
const said = (page: Page, key: string, locale = "en") =>
  page.getByRole("status").filter({ hasText: t(key, undefined, locale) });
const message = (page: Page, id: string) => page.locator(`[data-message-id="${id}"]`);

/** The server's search, as a route sees it. */
const searchOf = (url: URL) => url.pathname.endsWith("/api/conversations/search");
/** Words no other test writes: letters only, as a search word is typed. */
const unique = () => stamp().replace(/[^a-z0-9]/g, "");

// A search still on its way as a test ends is let go, not failed on.
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

/** A conversation of the server's whose message of the person's says `words`. */
async function saying(request: APIRequestContext, words: string) {
  const convo = await conversationWithReply(request);
  const mine = convo.messages.find((m: { role: string }) => m.role === "user");
  await request.patch(`${API}/api/messages/${mine.id}`, { data: { content: words } });
  return { id: convo.id as string, message: mine as { id: string; position: number } };
}

async function titled(request: APIRequestContext, title: string, fields: Record<string, unknown> = {}) {
  const convo = await makeConversation(request, fields);
  await request.patch(`${API}/api/conversations/${convo.id}`, { data: { title } });
  return convo as { id: string };
}

test("a word of a message finds its conversation, in bold in the words around it, and opens it at the message", async ({ page, request }) => {
  const word = `lantern${unique()}`;
  const { id, message: mine } = await saying(request, `*She lifts the ${word} high.*\n\nNobody answers.`);
  await page.goto("/#/chat");
  await field(page).fill(word);

  await expect(rows(page)).toHaveCount(1);
  const found = row(page, id);
  await expect(found).toHaveAttribute("href", `#/chat/${id}?at=${mine.position}&q=${word}`);
  await expect(found).toContainText(`She lifts the ${word} high. Nobody answers.`);
  await expect(found.locator("mark")).toHaveText(word);
  await found.getByText("Nobody answers.").click();

  await expect(message(page, mine.id)).toBeInViewport();
  await expect(message(page, mine.id)).toHaveAttribute("data-found");
});

test("the messages are searched whatever the accents: eloise finds Éloïse", async ({ page, request }) => {
  const word = unique();
  const { id } = await saying(request, `La lettre d'Éloïse ${word} est arrivée.`);
  await page.goto("/#/chat");
  await field(page).fill(`eloise ${word}`);

  await expect(rows(page)).toHaveCount(1);
  await expect(row(page, id).locator("mark")).toHaveText(`Éloïse ${word}`);
});

test("words nothing holds say so", async ({ page, request }) => {
  await saying(request, "Nothing to see.");
  await page.goto("/#/chat");
  await field(page).fill(`nowhere${unique()}`);

  await expect(said(page, "chatList.noMatch")).toBeVisible();
  await expect(rows(page)).toHaveCount(0);
});

test("titles and names are found at once, while the messages are searched, and stay plain", async ({ page, request }) => {
  const word = unique();
  const harbour = await titled(request, `Harbour ${word}`);
  const named = await makeConversation(request, { name: `Wilhelmina ${word}` });
  // The server's answer held back, to see what the page shows before it.
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  await page.route(searchOf, async (route) => {
    await held;
    await route.continue().catch(() => {});
  });
  await page.goto("/#/chat");

  await field(page).fill(`HARBOUR ${word}`);
  await expect(rows(page)).toHaveCount(1);
  await expect(row(page, harbour.id)).toHaveAttribute("href", `#/chat/${harbour.id}`);
  await expect(said(page, "chatList.searchingMessages")).toBeVisible();

  await field(page).fill(`wilhelmina ${word}`);
  await expect(rows(page)).toHaveCount(1);
  await expect(row(page, named.id)).toHaveAttribute("href", `#/chat/${named.id}`);
  await expect(row(page, named.id).locator("mark")).toHaveCount(0);

  release();
  await expect(said(page, "chatList.searchingMessages")).toHaveCount(0);
  await expect(rows(page)).toHaveCount(1);
});

test("titles and names are read whatever their accents, at once: eloise finds Éloïse before the server answers", async ({ page, request }) => {
  const word = unique();
  const letter = await titled(request, `La lettre d'Éloïse ${word}`);
  const named = await makeConversation(request, { name: `Éloïse ${word}` });
  // Never answered while the test looks: what is found is found by the page alone.
  await page.route(searchOf, () => new Promise<void>(() => {}));
  await page.goto("/#/chat");

  await field(page).fill(`eloise ${word}`);
  await expect(row(page, letter.id)).toBeVisible();
  await expect(row(page, named.id)).toBeVisible();
  await expect(rows(page)).toHaveCount(2);
  await expect(said(page, "chatList.searchingMessages")).toBeVisible();
});

test("an apostrophe typed curly or straight finds the other, in a title and in a message", async ({ page, request }) => {
  // A phone's keyboard types it curly or straight, and a model writes either.
  const word = unique();
  const shadow = await titled(request, `L’ombre du phare ${word}`);
  const { id } = await saying(request, `Elle s'approche de ${word}.`);
  await page.goto("/#/chat");

  await field(page).fill(`l'ombre du phare ${word}`);
  await expect(rows(page)).toHaveCount(1);
  await expect(row(page, shadow.id)).toBeVisible();

  await field(page).fill(`s’approche de ${word}`);
  await expect(rows(page)).toHaveCount(1);
  await expect(row(page, id).locator("mark")).toHaveText(`s'approche de ${word}`);
});

test("a conversation found by its name and by a message too opens at its end, with no words under it", async ({ page, request }) => {
  const word = unique();
  // Its greeting, a message of it, holds the words its character's name holds.
  const convo = await makeConversation(request, { name: `Wilhelmina ${word}`, greeting: `Wilhelmina ${word} waits.` });
  await page.goto("/#/chat");
  const answered = page.waitForResponse((r) => searchOf(new URL(r.url())));
  await field(page).fill(`wilhelmina ${word}`);
  expect(await (await answered).json()).toEqual([expect.objectContaining({ id: convo.id })]);

  await expect(said(page, "chatList.searchingMessages")).toHaveCount(0);
  await expect(rows(page)).toHaveCount(1);
  await expect(row(page, convo.id)).toHaveAttribute("href", `#/chat/${convo.id}`);
  await expect(row(page, convo.id).locator("mark")).toHaveCount(0);
});

test("the messages are asked of the server once the typing pauses, not at each letter", async ({ page, request }) => {
  const word = `lantern${unique()}`;
  const { id } = await saying(request, `The ${word} is lit.`);
  const asked: string[] = [];
  page.on("request", (r) => {
    const url = new URL(r.url());
    if (searchOf(url)) asked.push(url.searchParams.get("q") ?? "");
  });
  await page.goto("/#/chat");

  await field(page).pressSequentially(word, { delay: 30 });
  await expect(row(page, id).locator("mark")).toHaveText(word);
  expect(asked).toEqual([word]);
  // A pause, then more letters: asked once more, for all of them.
  await field(page).pressSequentially(" is", { delay: 30 });
  await expect(row(page, id).locator("mark")).toHaveText(`${word} is`);
  expect(asked).toEqual([word, `${word} is`]);
});

test("a search of the messages that is never answered ends as one that failed", async ({ page, request }) => {
  const word = unique();
  const reef = await titled(request, `Reef ${word}`);
  await page.clock.install();
  // Held for good: no answer ever begins.
  await page.route(searchOf, () => new Promise<void>(() => {}));
  await page.goto("/#/chat");
  const asked = page.waitForRequest((r) => searchOf(new URL(r.url())));
  await field(page).fill(`reef ${word}`);
  await page.clock.runFor(300);
  await asked;
  await expect(said(page, "chatList.searchingMessages")).toBeVisible();

  await page.clock.runFor(10_000);
  await expect(said(page, "chatList.searchFailed")).toBeVisible();
  await expect(row(page, reef.id)).toBeVisible();
});

test("a list with no conversation has no field to search", async ({ page }) => {
  await page.route((url) => url.pathname.endsWith("/api/conversations"), (route) =>
    route.request().method() === "GET" ? route.fulfill({ json: [] }) : route.continue());
  await page.goto("/#/chat");

  await expect(page.getByText(t("chatList.emptyState.title"))).toBeVisible();
  await expect(page.getByRole("searchbox")).toHaveCount(0);
});

test("an answer to words typed before others is not taken", async ({ page, request }) => {
  const word = unique();
  const quay = await titled(request, `Quay ${word}`);
  const other = await saying(request, "Elsewhere.");
  // The older words are answered whole before the newer are typed: dropping the question asked for
  // them stops nothing then. The newer words' answer is held until the page has been looked at.
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  await page.route(searchOf, async (route: Route) => {
    if (new URL(route.request().url()).searchParams.get("q")?.startsWith("stale")) {
      // Naming a conversation the newer words do not find.
      return route.fulfill({ json: [{ id: other.id, position: 1, excerpt: "stale" }] });
    }
    await held;
    return route.continue().catch(() => {});
  });
  await page.goto("/#/chat");

  await field(page).fill(`stale${word}`);
  await expect(row(page, other.id), "the answer to the words it was asked for is taken").toBeVisible();
  const asked = page.waitForRequest((r) => searchOf(new URL(r.url())) && new URL(r.url()).searchParams.get("q") === `quay ${word}`);
  await field(page).fill(`quay ${word}`);
  await asked;
  // The only answer there is meanwhile is to other words: the newer are still being searched.
  await expect(said(page, "chatList.searchingMessages")).toBeVisible();
  await expect(row(page, other.id)).toHaveCount(0);
  await expect(rows(page)).toHaveCount(1);

  release();
  await expect(said(page, "chatList.searchingMessages")).toHaveCount(0);
  await expect(row(page, other.id)).toHaveCount(0);
  await expect(row(page, quay.id)).toBeVisible();
});

test("a search of the messages that fails says so, and keeps what the titles found", async ({ page, request }) => {
  const word = unique();
  const reef = await titled(request, `Reef ${word}`);
  await page.route(searchOf, (route) => route.fulfill(badGateway));
  await page.goto("/#/chat");
  await field(page).fill(`reef ${word}`);

  await expect(said(page, "chatList.searchFailed")).toBeVisible();
  await expect(row(page, reef.id)).toBeVisible();
  await expect(said(page, "chatList.noMatch")).toHaveCount(0);

  // Nor does it say that no conversation holds words no title holds.
  await field(page).fill(`nowhere${word}`);
  await expect(rows(page)).toHaveCount(0);
  await expect(said(page, "chatList.searchFailed")).toBeVisible();
  await expect(said(page, "chatList.noMatch")).toHaveCount(0);
});

test("one character is not asked of the server, and what no title holds is said of the titles", async ({ page, request }) => {
  await saying(request, "§ marks the place.");
  const asked: string[] = [];
  page.on("request", (r) => {
    if (searchOf(new URL(r.url()))) asked.push(r.url());
  });
  await page.goto("/#/chat");
  // An emoji is one character, written with two units of JavaScript's.
  for (const one of ["§", "🌙"]) {
    await field(page).fill(one);

    await expect(said(page, "chatList.noTitleMatch")).toBeVisible();
    // Past the pause the search waits for after the last letter.
    await page.waitForTimeout(600);
    expect(asked, one).toEqual([]);
    await expect(said(page, "chatList.searchingMessages")).toHaveCount(0);
  }
});

test("a message far up a story of 200 is found, and opened on screen, lit", async ({ page, request }) => {
  const word = `moonstone${unique()}`;
  const convo = await conversationWithReply(request);
  const many = Array.from({ length: 201 }, (_, i) => ({
    ...convo.messages[0], id: `m${i}`, role: i % 2 ? "user" : "assistant", position: i,
    meta: i === 0 ? { greeting: true } : {}, content: i === 3 ? `The word was ${word}.` : `Message ${i}.`,
    variants: [i === 3 ? `The word was ${word}.` : `Message ${i}.`], active_index: 0,
  }));
  await page.route(`**/api/conversations/${convo.id}`, (route) => route.fulfill({ json: { ...convo, messages: many } }));
  await page.route(searchOf, (route) =>
    route.fulfill({ json: [{ id: convo.id, position: 3, excerpt: `The word was ${word}.` }] }));
  await page.goto("/#/chat");
  await field(page).fill(word);
  await row(page, convo.id).getByText(`The word was ${word}.`).click();

  await expect(message(page, "m3")).toBeInViewport();
  await expect(message(page, "m3")).toHaveAttribute("data-found");
  await expect(message(page, "m200")).toHaveCount(0);
});

/** Whether `words`, in what a message says (not in its header), are drawn inside the story's box. */
function wordsInSight(page: Page, id: string, words: string) {
  return page.evaluate(([id, words]) => {
    const story = document.querySelector("[data-story]")!.getBoundingClientRect();
    const said = document.querySelector(`[data-message-id="${id}"] [data-message-text]`)!;
    const walker = document.createTreeWalker(said, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.textContent!.indexOf(words);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + words.length);
      const box = range.getBoundingClientRect();
      return box.top >= story.top && box.bottom <= story.bottom;
    }
    return false;
  }, [id, words] as const);
}

test("words found at the end of a long message are opened on screen, and marked", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const word = `pierrelune${unique()}`;
  // A reply of Immersif's length, the words in its last line.
  const long = `${"La brume monte du port et les cloches sonnent au loin, lentement. ".repeat(32)}Elle serre la ${word} contre elle.`;
  const { id, message: mine } = await saying(request, long);
  await page.goto("/#/chat");
  await field(page).fill(word);
  await row(page, id).locator("mark").click();

  await expect(message(page, mine.id)).toHaveAttribute("data-found");
  expect(await wordsInSight(page, mine.id, word)).toBe(true);
  expect(await page.evaluate(() => [...(CSS.highlights.get("found-words") ?? [])].map(String))).toEqual([word]);
  // Marked a moment, as the message is lit.
  await expect(message(page, mine.id)).not.toHaveAttribute("data-found");
  expect(await page.evaluate(() => CSS.highlights.has("found-words"))).toBe(false);
});

test("words the speaker's name holds too are marked where the message says them, at the end of a long reply", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  // Drawn over the message too, by its header.
  const name = `Aldric${unique()}`;
  const long = `${"La brume monte du port et les cloches sonnent au loin, lentement. ".repeat(32)}*${name} s'approche de la porte.*`;
  const { id } = await makeConversation(request, { name, greeting: long });
  const [greeting] = (await conversation(request, id)).messages;
  await page.goto(`/#/chat/${id}?${new URLSearchParams({ at: String(greeting.position), q: name.toLowerCase() })}`);

  await expect(message(page, greeting.id)).toHaveAttribute("data-found");
  await expect(message(page, greeting.id).locator(".chat-name")).toHaveText(name);
  const marked = await page.evaluate(() => [...(CSS.highlights.get("found-words") ?? [])].map((range) => ({
    words: String(range),
    inText: !!(range as Range).startContainer.parentElement?.closest("[data-message-text]"),
  })));
  expect(marked).toEqual([{ words: name, inText: true }]);
  expect(await wordsInSight(page, greeting.id, name)).toBe(true);
});

for (const locale of ["en", "fr", "de", "es"]) {
  test(`what the field says it searches is read whole at 390 and 320 pixels, and with a root of 32, in ${locale}`, async ({ page, request }) => {
    await makeConversation(request);
    await inLocale(page, locale);
    for (const [width, height, root] of [[390, 700, 16], [320, 700, 16], [320, 640, 32]] as const) {
      await page.setViewportSize({ width, height });
      await page.goto("/#/chat");
      // On the page drawn: the same address again draws no new page. The field's text stays at 16
      // pixels on a phone whatever the root, and the room beside its icon must not shrink as it grows.
      await page.evaluate(rootAt, `${root}px`);
      await expect(field(page, locale)).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      const { needed, room } = await field(page, locale).evaluate((input: HTMLInputElement) => {
        const drawn = getComputedStyle(input, "::placeholder");
        const own = getComputedStyle(input);
        const pen = document.createElement("canvas").getContext("2d")!;
        pen.font = `${drawn.fontStyle} ${drawn.fontWeight} ${drawn.fontSize} ${drawn.fontFamily}`;
        return {
          needed: pen.measureText(input.placeholder).width,
          room: input.clientWidth - parseFloat(own.paddingLeft) - parseFloat(own.paddingRight),
        };
      });
      expect(needed, `${width} pixels, a root of ${root}`).toBeLessThanOrEqual(room);
    }
  });

  for (const [width, height, root] of [[390, 844, 16], [320, 640, 32]] as const) {
    test(`a conversation found by a message fits ${width} pixels with a root of ${root}, in ${locale}`, async ({ page, request }) => {
      const word = `Lichtturmwärterhäuschen${unique()}`;
      await saying(request, `Before it, a long while: ${"the waves come and go, ".repeat(6)}then the ${word} at last, ${"and the night goes on, ".repeat(6)}`);
      await inLocale(page, locale);
      if (root !== 16) await page.addInitScript(rootAt, `${root}px`);
      await page.setViewportSize({ width, height });
      await page.goto("/#/chat");
      await field(page, locale).fill(word);

      await expect(rows(page)).toHaveCount(1);
      await expect(rows(page).locator("mark")).toHaveText(word);
      expect(await misfits(page)).toEqual([]);
    });
  }
}

for (const locale of ["fr", "de"] as const) {
  test(`a row of the list reads its name, title, time and count on a small phone with very large text, found by a message too, in ${locale}`, async ({ page, request }) => {
    const word = unique();
    const convo = await titled(request, "Le frère d'Éloïse a le cœur lourd depuis l'hiver dernier… (2)", {
      name: "Frère Anselme", greeting: `Éloïse pose la main sur son cœur ${word}.`,
    });
    await inLocale(page, locale);
    const found = row(page, convo.id);
    /** Where the name is drawn, beside the avatar or under it, and whether it is cut. */
    const placed = () => found.evaluate((link) => {
      const [avatar, name] = [link.querySelector("button, div")!, link.querySelector("h2")!];
      const [a, n] = [avatar.getBoundingClientRect(), name.getBoundingClientRect()];
      return { beside: n.left >= a.right && n.top < a.bottom, cut: name.scrollWidth > name.clientWidth + 1 };
    });
    /** Where the row's two buttons are, and how far down the row its name, title and count end. */
    const shape = () => found.evaluate((link, names) => {
      const top = link.getBoundingClientRect().top;
      const [rename, remove] = names.map((name) => [...link.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === name)!
        .getBoundingClientRect());
      const said = link.querySelector("h2")!.parentElement!.parentElement!.getBoundingClientRect();
      return { together: Math.abs(rename.top - remove.top) < 1, read: said.bottom - top, high: link.getBoundingClientRect().height };
    }, [t("chatList.renameLabel", undefined, locale), t("common.delete", undefined, locale)]);

    // A phone with the usual text: the row is as it was, the name beside the avatar.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/#/chat");
    await expect(found).toBeVisible();
    expect((await placed()).beside, "at 390px").toBe(true);

    await page.addInitScript(rootAt, "32px");
    await page.setViewportSize({ width: 320, height: 640 });
    await page.reload();
    await expect(found).toBeVisible();
    expect(await placed(), "at 320px with a root of 32px").toEqual({ beside: false, cut: false });
    const count = t("chatList.messageCount", { count: 1 }, locale);
    await expect(found).toContainText(count);
    expect(await misfits(page, `main a[href^="#/chat/${convo.id}"]`, { words: true })).toEqual([]);
    // Its two buttons side by side, and the whole row on the screen: a button alone on its line came
    // before the name of the conversation it goes with, a screen and more down.
    const narrow = await shape();
    expect(narrow.together, "Rename and Delete are apart").toBe(true);
    expect(narrow.high, "the row is higher than the screen").toBeLessThanOrEqual(640);

    // Found by a message, it still says which conversation it is.
    await field(page, locale).fill(word);
    await expect(found.locator("mark")).toBeVisible();
    await expect(found.locator("h2")).toBeVisible();
    expect((await placed()).cut, "found, the name is cut").toBe(false);
    expect(await misfits(page, `main a[href^="#/chat/${convo.id}"]`, { words: true })).toEqual([]);
    // The words around those found come after: the name, the title and the count are on its first screen.
    const searched = await shape();
    expect(searched.together, "found, Rename and Delete are apart").toBe(true);
    expect(searched.read, "found, the name, the title and the count end past the first screen").toBeLessThanOrEqual(640);
  });
}
