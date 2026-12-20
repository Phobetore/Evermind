import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, test, vi } from "vitest";
import { CharacterGreetings } from "@/components/cards/CharacterGreetings";
import { CharacterNotes } from "@/components/cards/CharacterNotes";
import { ImportModal } from "@/components/cards/ImportModal";
import { whenLayout } from "@/components/cards/Presentation";
import { NoAiWarning, StartChatModal } from "@/components/cards/StartChatModal";
import { WhatTheModelReads } from "@/components/cards/WhatTheModelReads";
import { AssistProgress } from "@/components/editor/AssistProgress";
import { AccessProvider } from "@/components/layout/Access";
import { CutList } from "@/components/spending/CutList";
import { ConfirmProvider } from "@/components/ui/Confirm";
import { ReadingCard } from "@/components/ways/ReadingCard";
import { WayChoices } from "@/components/ways/WayChoices";
import { WaysList } from "@/components/ways/WaysList";
import { data } from "@/data";
import { BUILT_IN } from "@/engine";
import { besides, NOT_HERE, OF_ENERGY } from "@/i18n/edition.fixture";
import { I18nProvider } from "@/i18n/I18nProvider";
import { translatorFor } from "@/i18n/variant";
import { installCard, readCardBytes } from "@/lib/cards";
import { withCards } from "@/lib/cards/png";
import { waySummary } from "@/lib/ways";
import { SettingsPage } from "@/pages/SettingsPage";
import { ExactValues } from "@/pages/WayPage";
import type { Character, Spending, WayFields, WayListed } from "@/types";

// The screens as this edition draws them: its own source behind `@/data`, on a host of the tests.
// `selfHosted` puts back what the self-hosted edition has, so that each test is seen to tell the two
// apart rather than pass on a screen that never draws the thing at all.
const edition = vi.hoisted(() => ({ selfHosted: false, name: null as "http" | null }));

// Under node there is no canvas to draw a portrait with.
vi.mock("./media", async (real) => ({ ...(await real<object>()), prepare: (await import("./fake/media")).fakePrepare }));

vi.mock("@/data", async (real) => {
  const actual = await real<typeof import("@/data")>();
  const host = await import("./host");
  const { FakeHost, FakeStore } = await import("./fake/store");
  host.useHost(new FakeHost(new FakeStore()));
  const { data: anna } = await import("./index");
  const none = async () => [];
  const selfHosted = {
    ...anna,
    remoteImages: true,
    connections: { models: { list: none }, services: { list: none } },
  };
  return {
    ...actual,
    data: new Proxy(anna, {
      get: (_, key) => (key === "edition" && edition.name ? edition.name : Reflect.get(edition.selfHosted ? selfHosted : anna, key)),
    }),
  };
});

afterEach(() => {
  edition.selfHosted = false;
  edition.name = null;
  vi.unstubAllGlobals();
});

const t = translatorFor("en", "anna");

/** The screen as drawn in a router, in English. A dialog's opener and the root's size are read as
 *  it opens: none, and 16px. */
function drawn(element: ReactElement): string {
  vi.stubGlobal("document", { activeElement: null, documentElement: {} });
  vi.stubGlobal("getComputedStyle", () => ({ fontSize: "16px" }));
  return renderToStaticMarkup(
    createElement(MemoryRouter, null, createElement(I18nProvider, { initialLocale: "en", children: element })),
  ).replace(/&#x27;/g, "'");
}

describe("nothing of my ais where the host provides the model", () => {
  test("the window to join a story asks for no ai and warns of none missing", () => {
    const character = { id: "c1", name: "Lysandre" } as Character;
    const html = drawn(createElement(StartChatModal, { character, onClose: () => {} }));
    expect(html).toContain(t("ways.sheet.title"));
    expect(html).not.toContain(`>${t("cards.startChatModal.aiLabel")}<`);
    // The lists come in an effect, which a drawing on the server never runs: the warning is drawn
    // as it is once they have come, with no ai in them.
    const warning = () => drawn(createElement(NoAiWarning, { loaded: true, ais: [] }));
    expect(warning()).not.toContain(t("cards.startChatModal.noConnectionWarning"));
    edition.selfHosted = true;
    expect(drawn(createElement(StartChatModal, { character, onClose: () => {} })))
      .toContain(`>${t("cards.startChatModal.aiLabel")}<`);
    expect(warning()).toContain(t("cards.startChatModal.noConnectionWarning"));
  });

  test("settings have no my ais, and no way to add one", () => {
    // No password in this edition: the gate is open, as the page has it.
    const settings = () => drawn(createElement(AccessProvider, null, createElement(ConfirmProvider, null, createElement(SettingsPage))));
    const html = settings();
    expect(html).toContain(t("display.settingsTitle"));
    expect(html).not.toContain(t("ai.mine"));
    expect(html).not.toContain(t("ai.add.open"));
    edition.selfHosted = true;
    expect(settings()).toContain(t("ai.mine"));
  });

  test("a way's page says what the way asks, and nothing of an ai to add", () => {
    const card = (ais: [] | null) => drawn(createElement(ReadingCard, {
      way: BUILT_IN.balanced as WayFields, light: BUILT_IN.light as WayFields, ais, hostWindow: null,
    }));
    const html = card(null);
    expect(html).toContain(t("ways.card.askedOnly", { count: (BUILT_IN.balanced as WayFields).history_limit }));
    expect(html).not.toContain(t("ways.card.noAi"));
    expect(html).not.toContain("<select");
    expect(card([])).toContain(t("ways.card.noAi"));
  });

  test("a way that rereads the whole story says it stops at what the ai reads at once, which its page does not know", () => {
    const html = drawn(createElement(ReadingCard, {
      way: BUILT_IN.maximum as WayFields, light: BUILT_IN.light as WayFields, ais: null, hostWindow: null,
    }));
    expect(html).toContain("Rereads the whole story, as much as the AI can read at once.");
  });

  // The built-in way that rereads it all and one changed to, side by side in Settings.
  test.each([
    ["en", "Short replies, rereads the whole story (as much as the AI can read at once), reminders kept to the essentials."],
    ["fr", "Réponses courtes, relit toute l'histoire (autant que l'IA peut en lire à la fois), rappels réduits à l'essentiel."],
    ["de", "Kurze Antworten, liest die ganze Geschichte (so viel die KI auf einmal lesen kann) erneut, Erinnerungen aufs Wesentliche beschränkt."],
    ["es", "Respuestas cortas, relee toda la historia (tanto como la IA pueda leer de una vez), recordatorios reducidos a lo esencial."],
  ] as const)("a way changed to reread the whole story says in settings where it stops too, in %s", async (locale, said) => {
    const listed = await data.ways.list();
    const changed = { ...listed.ways.find((way) => way.id === "light")!, history_limit: 0, overridden: true };
    expect(waySummary(changed, translatorFor(locale, "anna")).text).toBe(said);
    if (locale === "en") expect(drawn(createElement(WaysList, { ways: { ...listed, ways: [changed] }, ais: null }))).toContain(said);
  });

  test("the ways in settings advise no ai to take for them, and say which one takes the most energy", async () => {
    const html = drawn(createElement(WaysList, { ways: await data.ways.list(), ais: null }));
    expect(html).toContain(t("ways.names.maximum"));
    expect(html).toContain("the one that takes the most Energy");
    expect(html.replace(/<[^>]+>/g, "\n")).not.toMatch(NOT_HERE.en);
  });
});

describe("what was spent, in Energy", () => {
  const summary = {
    since: "2026-12-01T09:00:00.000+00:00", currency: "energy", total: 4.5, model_total: null, previous: null, calls: 9,
    sources: { reported: 1, computed_read: 3.5, computed_typed: 0, estimated: 0 },
    outside_replies: { cost: 0, calls: 0, unpriced_calls: 0, free_calls: 0 },
    uses: [["reply", 4.5, 9, 0, 3, 900, 60, 2]],
    series: { step: "day", points: [] },
    models: [
      ["aurore", "Aurore", "Anna", 4.5, 0, null, 4, 4, 1_000, 100, 1, false],
      ["boreal", "Boreal", "Anna", 0, 0, null, 2, 2, 800, 40, 2, false],
    ],
    free: [["brise", "Brise", "service", 3, 2_000, "Anna"]],
    cards: [], cards_rest: null, conversations: [], conversations_rest: null, unpriced: { calls: 3, tokens_in: 900, tokens_out: 60 },
  } as Spending;
  // Each amount is a box of its own within its sentence, which is read whole.
  const list = (cut: "model" | "use") => drawn(createElement(CutList, { summary, cut, onOpen: () => {} }))
    .replace(/<span class="inline-block[^>]*>(.*?)<\/span>/g, "$1");

  test("a model with no price has none to type, where the self-hosted edition offers to", () => {
    const html = list("model");
    expect(html).toContain(t("ai.priceNone"));
    expect(html).not.toContain(t("spending.setPrice"));
    edition.selfHosted = true;
    expect(list("model").split(t("spending.setPrice"))).toHaveLength(3);
  });

  test("the lines speak of models, of Energy and of Anna, and of no price but hers", () => {
    for (const html of [list("model"), list("use")]) {
      const said = html.replace(/<[^>]+>/g, "\n").split("\n").filter(Boolean);
      expect(said.length).toBeGreaterThan(2);
      expect(said.filter((line) => /(?<!\p{L})AIs?(?!\p{L})/u.test(line))).toEqual([]);
      expect(said.filter((line) => NOT_HERE.en.test(besides(line, OF_ENERGY.map((key) => t(key)))))).toEqual([]);
    }
    expect(list("model")).toContain("4.50 Energy + 1 call at an unknown price");
    expect(list("model")).toContain("free on Anna · 3 replies · ≈ 4 pages read");
    expect(list("use")).toContain("and 2 calls to free models");
  });

  test("has a section of its own in settings, where the self-hosted edition says it of its ais", () => {
    const settings = () => drawn(createElement(AccessProvider, null, createElement(ConfirmProvider, null, createElement(SettingsPage))));
    const heading = new RegExp(`<h2[^>]*>${t("spending.title")}</h2>`);
    const line = /<a [^>]*href="\/spending\?per=30"[^>]*>.*?Loading….*?<\/a>/;
    expect(settings()).toMatch(heading);
    expect(settings()).toMatch(line);
    edition.selfHosted = true;
    expect(settings()).not.toMatch(heading);
    expect(settings()).not.toMatch(line);
  });
});

describe("a card imported from a file", () => {
  test("is said to be kept in anna's storage, never by a copy of evermind of the person's own", () => {
    const html = drawn(createElement(ImportModal, { onClose: () => {}, onImported: () => {} }));
    expect(html).toContain("The file is read in your browser, then kept in your Anna storage.");
    expect(html).not.toContain("your own copy");
  });
});

describe("a card written by the page that asked for it", () => {
  test("is not said to go on being written while its window waits for the connection", () => {
    const html = drawn(createElement(AssistProgress, {
      state: null, since: 0, waiting: true, stopping: false, label: (field: string) => field, onStop: () => {},
    }));
    expect(html).toContain("Waiting for the connection…");
    expect(html).not.toContain("being written");
  });
});

describe("no old passage where nothing looks for them", () => {
  test("the reminders of a way speak of the facts and the pages of the world alone", async () => {
    expect((await data.ways.list()).passages_available).toBe(false);
    const html = drawn(createElement(WayChoices, { fields: BUILT_IN.balanced as WayFields, onChange: () => {} }));
    expect(html).toContain(t("ways.reminders.hint"));
    expect(html).not.toContain(translatorFor("en", "http")("ways.reminders.hint"));
  });

  test("the exact values of a way have no row of old passages, rather than one that says why it is missing", () => {
    const way = { ...BUILT_IN.balanced, name: null, built_in: true, overridden: false, conversations: 0 } as WayListed;
    const values = () => drawn(createElement(ExactValues, { way, passages: false, save: async () => {}, said: () => null }));
    const html = values();
    expect(html).toContain(t("ways.exact.loreCap"));
    expect(html).not.toContain(t("ways.exact.passages"));
    // Self-hosted without the module of meaning, the row is there and says why it does nothing.
    edition.name = "http";
    const http = translatorFor("en", "http");
    expect(values()).toContain(http("ways.exact.passages"));
    expect(values()).toContain(http("ways.unavailable"));
  });
});

// A PNG of one pixel, without any card.
const PIXEL = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0),
);

const FAR = "https://example.com/far.png";

const LYSANDRE = {
  name: "Lysandre",
  description: "An archivist of the drowned city.",
  personality: "calm",
  scenario: "The library under the sea.",
  first_mes: "Welcome, {{user}}.",
  mes_example: "",
  creator_notes: `## Presentation\n\nShe keeps the lamp.\n\n![lamp](${FAR})\n`,
  system_prompt: "",
  post_history_instructions: "",
  alternate_greetings: [],
  tags: ["sea"],
  creator: "Ada",
  character_version: "1",
  extensions: {},
};

describe("the page of a card this edition keeps, imported from a png", () => {
  async function imported() {
    const png = withCards(
      PIXEL,
      { spec: "chara_card_v2", spec_version: "2.0", data: LYSANDRE },
      { spec: "chara_card_v3", spec_version: "3.0", data: { ...LYSANDRE, group_only_greetings: [] } },
    );
    const { read, portrait } = await readCardBytes(new Uint8Array(await png.arrayBuffer()), "lysandre.png");
    const made = await installCard(read, portrait);
    return data.characters.get(made.id);
  }

  test("is kept with its card, its fields and its portrait", async () => {
    const character = await imported();
    expect(character).toMatchObject({
      name: "Lysandre", has_card: true, creator: "Ada", character_version: "1", tags: ["sea"],
      description: LYSANDRE.description, scenario: LYSANDRE.scenario, greeting: LYSANDRE.first_mes,
    });
    expect(character.avatar_url).not.toBeNull();
    expect(await data.characters.card(character.id)).toMatchObject({ format: "png" });
  });

  test("shows its presentation, the images of other sites refused and said so", async () => {
    const character = await imported();
    // The layout comes on its own, as on the page.
    await new Promise<void>((done) => whenLayout(() => done(), () => done()));
    const notes = () => drawn(createElement(CharacterNotes, { character, you: "You" }));
    // Neither all the images at once nor this one: a button here would load nothing.
    const showThis = `aria-label="${t("characters.presentation.showFrom", { host: "example.com" })}"`;
    const html = notes();
    expect(html).toContain("She keeps the lamp.");
    expect(html).toContain(t("characters.presentation.noRemoteImages"));
    expect(html).not.toContain(t("characters.presentation.showImages"));
    expect(html).not.toContain(showThis);
    expect(html).not.toContain(`>${t("characters.presentation.show")}<`);
    expect(html).not.toContain(`src="${FAR}"`);
    edition.selfHosted = true;
    const selfHosted = notes();
    expect(selfHosted).toContain(t("characters.presentation.showImages"));
    expect(selfHosted).toContain(showThis);
    expect(selfHosted).toContain(`>${t("characters.presentation.show")}<`);
  });

  test("offers what the model reads of it, and gives its greeting with the player's name", async () => {
    const character = await imported();
    // Drawn only when the model reads something of it; its texts are laid out once it is opened.
    expect(drawn(createElement(WhatTheModelReads, { character, lore: 0, you: "Ada" })))
      .toContain(t("characters.detail.modelReads"));
    expect(drawn(createElement(CharacterGreetings, { character, you: "Ada" }))).toContain("Welcome, Ada.");
  });
});
