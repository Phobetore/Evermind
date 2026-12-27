import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { conversationWith, makeCard, open, withPortrait } from "./fixtures";

/** The edition as the platform's frame receives it: under the platform's security policy, inside a
 *  frame with the platform's sandbox, drawing what the package carries, and leaving the browser's
 *  storage and cookies alone (the frame shared them with the platform and its other apps until each
 *  app had an origin of its own, and nothing says it never will again). */

type Platform = {
  csp: { directives: Record<string, string[]> };
  sandbox: { value: string; allow: string };
};
const platform = JSON.parse(
  readFileSync(new URL("../../integrations/anna/platform.json", import.meta.url), "utf8"),
) as Platform;
const POLICY = Object.entries(platform.csp.directives)
  .map(([directive, sources]) => `${directive} ${sources.join(" ")}`)
  .join("; ");

const EDITION = "html[data-edition=evermind-anna-edition]";

/** A presentation the layout draws, not one shown as plain text. */
const NOTES = "<p><b>Toured</b> through every page, with <i>words</i> laid out.</p>";

/** Each page of the edition, its starter library, a card's presentation laid out, and a reply
 *  written: what the edition does on the platform. */
async function tour(page: Page): Promise<void> {
  const convo = await conversationWith(page, ["A question.", "An answer."], { name: "Toured", creator_notes: NOTES });
  await withPortrait(page, convo.character_id);

  for (const route of [
    "/", "/chat", `/chat/${convo.id}`, `/characters/${convo.character_id}`, `/characters/${convo.character_id}/edit`,
    "/characters/new", "/personas", "/settings", "/settings/way/balanced",
  ]) {
    await open(page, route);
    await expect(page.locator("main")).not.toBeEmpty();
    await page.waitForLoadState("networkidle");
  }

  await open(page, "/");
  await page.getByTitle("Starter library").click();
  const library = page.getByRole("dialog");
  await expect(library.getByRole("button", { name: "Install" }).first()).toBeVisible();
  await library.getByRole("button", { name: /close/i }).first().click();

  await open(page, `/characters/${convo.character_id}`);
  const presentation = page.locator(".card-presentation");
  await expect(presentation.locator("b", { hasText: "Toured" })).toBeVisible();

  await open(page, `/chat/${convo.id}`);
  await page.locator("textarea").first().fill("Are you there?");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  // The stand-in of the host's models answers "Hello." to anything.
  await expect(page.locator("[data-message-id]").last()).toContainText("Hello.");
}

test("the edition runs under the platform's policy, and nothing is refused", async ({ page }) => {
  // The policy is there to be broken: without it, nothing below would be tested.
  const served = await page.request.get("/index.html");
  expect(served.headers()["content-security-policy"]).toBe(POLICY);

  const refused: string[] = [];
  await page.exposeFunction("evermindPolicyRefused", (line: string) => refused.push(line));
  // On every frame of every page the test opens, before anything of the page runs.
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      const note = (window as unknown as { evermindPolicyRefused: (line: string) => void }).evermindPolicyRefused;
      void note(`${event.violatedDirective} ${event.blockedURI} at ${event.sourceFile}:${event.lineNumber}`);
    });
  });
  const thrown: string[] = [];
  page.on("pageerror", (error) => thrown.push(error.message));

  await tour(page);

  expect(refused, "the policy refused something").toEqual([]);
  expect(thrown, "a page threw").toEqual([]);
});

test("in the platform's frame, the edition opens, asks in its own dialog, and downloads a card", async ({ page }) => {
  const card = await makeCard(page, { name: "Framed" });

  const host = await page.goto("/frame.html");
  // The page around the frame is the platform's, with a policy of its own: it must be free to frame.
  expect(host!.headers()["content-security-policy"]).toBeUndefined();
  const frame = page.locator("iframe");
  expect(await frame.getAttribute("sandbox"), "the frame's sandbox is the platform's").toBe(platform.sandbox.value);
  expect(await frame.getAttribute("allow"), "the frame is granted what the platform grants").toBe(platform.sandbox.allow);

  const app = page.frameLocator("iframe");
  await expect(app.locator(EDITION)).toBeAttached();
  await app.locator(`a.card-tile[href$="/characters/${card.id}"]`).click();
  await app.getByRole("link", { name: /edit/i }).first().click();

  // The browser's own box is refused in this frame: it answers nothing and shows nothing.
  const browserAsked: string[] = [];
  page.on("dialog", (dialog) => {
    browserAsked.push(dialog.message());
    void dialog.dismiss();
  });
  await app.getByRole("button", { name: "Delete", exact: true }).click();
  const box = app.getByRole("alertdialog");
  await expect(box).toContainText(/Delete ".Framed."\?/);
  // The box ignores a tap in its first moments, so that a double tap does not answer it.
  await page.waitForTimeout(600);
  await box.getByRole("button", { name: "Cancel" }).click();
  await expect(box).toHaveCount(0);
  expect(browserAsked).toEqual([]);

  const download = page.waitForEvent("download");
  await app.getByRole("button", { name: "PNG" }).click();
  expect((await download).suggestedFilename()).toBe("Framed.png");
});

test("the fonts and the starter portraits are drawn", async ({ page }) => {
  const convo = await conversationWith(page, ["A question.", "An answer."]);
  await open(page, `/chat/${convo.id}`);
  await expect(page.locator("[data-message-id]").last()).toContainText("An answer.");

  const fonts = await page.evaluate(async () => {
    await document.fonts.ready;
    return {
      loaded: [...document.fonts].filter((face) => face.status === "loaded").map((face) => face.family.replace(/["']/g, "")),
      files: performance.getEntriesByType("resource").map((entry) => entry.name).filter((name) => name.endsWith(".woff2")),
    };
  });
  expect(new Set(fonts.loaded)).toEqual(new Set(["Fraunces Variable", "Newsreader Variable"]));
  for (const file of fonts.files) expect(new URL(file).pathname, "a font of the package").toMatch(/^\/assets\//);

  await open(page, "/");
  await page.getByTitle("Starter library").click();
  const portraits = page.getByRole("dialog").locator("img");
  await expect(portraits.first()).toBeVisible();
  const drawn = () => portraits.evaluateAll((all: HTMLImageElement[]) => all.map((img) => ({
    path: new URL(img.currentSrc).pathname, width: img.naturalWidth,
  })));
  // Each portrait has come: lazy ones are scrolled to first.
  for (const one of await portraits.all()) await one.scrollIntoViewIfNeeded();
  await expect.poll(async () => (await drawn()).filter((one) => one.width === 0)).toEqual([]);
  const shown = await drawn();
  expect(shown.length).toBeGreaterThanOrEqual(6);
  for (const one of shown) expect(one.path, "a portrait of the package").toMatch(/^\/assets\/.+\.jpg$/);
});

/** What the edition's code may still find a library doing to the browser's storage, each named with
 *  why it is harmless here. */
const LIBRARY_ACCESSES = [
  {
    what: "sessionStorage.getItem",
    key: "remix-router-transitions",
    // react-router 7, as it makes the router (restoreAppliedTransitions, in its main chunk):
    // `_window.sessionStorage.getItem(TRANSITIONS_STORAGE_KEY)`, in a try. It reads back the view
    // transitions a page applied before a reload; the edition applies none, so it writes nothing.
    why: "react-router reads back view transitions, and the edition has none",
  },
  {
    what: "window.sessionStorage",
    key: null,
    // The same line reaches for the store before it reads from it: one reach for each read above,
    // never more, so that a reach of the edition's own does not hide behind it.
    alongside: { what: "sessionStorage.getItem", key: "remix-router-transitions" },
    why: "react-router reaches for the store to read back its view transitions",
  },
];

type Access = { what: string; key: string | null; frame: string };

/** The edition's own accesses that no library entry names, or that outnumber the reads they come with. */
function unnamedAccesses(own: Access[]): Access[] {
  const same = (one: { what: string; key: string | null }, other: { what: string; key: string | null }) =>
    one.what === other.what && one.key === other.key;
  const left = new Map(LIBRARY_ACCESSES.map((known) => [
    known,
    known.alongside ? own.filter((access) => same(access, known.alongside!)).length : Infinity,
  ]));
  return own.filter((access) => {
    const known = LIBRARY_ACCESSES.find((entry) => same(entry, access));
    if (!known || left.get(known)! <= 0) return true;
    left.set(known, left.get(known)! - 1);
    return false;
  });
}

test("the edition never touches the browser's storage or cookies", async ({ page }) => {
  const accesses: Access[] = [];
  await page.exposeFunction("evermindStorageTouched", (access: Access) => accesses.push(access));
  // Named, so that its own frames are told apart from the caller's in a stack.
  await page.addInitScript({
    content: `(${watchStorage.toString()})();\n//# sourceURL=evermind-storage-watch.js`,
  });

  await tour(page);

  const own = accesses.filter((access) => new URL(access.frame, "http://x").pathname.startsWith("/assets/"));
  const unnamed = unnamedAccesses(own);
  expect(unnamed, "the edition's code touched the browser's storage or cookies").toEqual([]);
  // The watch works: the stand-in of the platform keeps its store in the page's localStorage.
  expect(accesses.some((access) => access.frame.includes("/static/anna-apps/")), "nothing was seen at all").toBe(true);
});

/** Runs in the page, before anything else: every reach for localStorage or sessionStorage, every
 *  use of them, and every use of document.cookie is reported with the first frame of its caller. The
 *  reach itself is watched, so that what goes round the methods (`Object.keys(localStorage)`,
 *  `localStorage.k = "1"`) is seen too. */
function watchStorage(): void {
  const report = (what: string, key: unknown) => {
    const lines = (new Error().stack ?? "").split("\n").slice(1);
    const caller = lines.find((line) => !line.includes("evermind-storage-watch.js")) ?? "";
    const frame = /\(?((?:https?|blob):[^\s)]+?):\d+:\d+\)?$/.exec(caller.trim())?.[1] ?? caller.trim();
    const touched = (window as unknown as { evermindStorageTouched: (access: Access) => Promise<void> }).evermindStorageTouched;
    void touched({ what, key: key === undefined ? null : String(key), frame });
  };
  // The stores' getters live on the window itself in Chromium, on its prototype elsewhere.
  const getters = new Map<string, () => Storage>();
  for (const name of ["localStorage", "sessionStorage"] as const) {
    const owner = Object.getOwnPropertyDescriptor(window, name) ? window : Window.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(owner, name)!;
    getters.set(name, descriptor.get!);
    Object.defineProperty(owner, name, {
      configurable: true,
      enumerable: descriptor.enumerable,
      get(this: Window) {
        report(`window.${name}`, undefined);
        return descriptor.get!.call(this);
      },
    });
  }
  // Through the getters as they were, so that telling the stores apart reports nothing.
  const which = (store: Storage) => {
    try {
      return store === getters.get("sessionStorage")!.call(window) ? "sessionStorage" : "localStorage";
    } catch {
      return "storage";
    }
  };
  for (const method of ["getItem", "setItem", "removeItem", "clear", "key"] as const) {
    const original = Storage.prototype[method] as (...args: unknown[]) => unknown;
    Object.defineProperty(Storage.prototype, method, {
      configurable: true,
      writable: true,
      value: function (this: Storage, ...args: unknown[]) {
        report(`${which(this)}.${method}`, method === "clear" ? undefined : args[0]);
        return original.apply(this, args);
      },
    });
  }
  const length = Object.getOwnPropertyDescriptor(Storage.prototype, "length")!;
  Object.defineProperty(Storage.prototype, "length", {
    configurable: true,
    get(this: Storage) {
      report(`${which(this)}.length`, undefined);
      return length.get!.call(this);
    },
  });
  const cookie = Object.getOwnPropertyDescriptor(Document.prototype, "cookie")!;
  Object.defineProperty(Document.prototype, "cookie", {
    configurable: true,
    get(this: Document) {
      report("document.cookie get", undefined);
      return cookie.get!.call(this);
    },
    set(this: Document, value: string) {
      report("document.cookie set", value.split("=")[0]);
      cookie.set!.call(this, value);
    },
  });
}

