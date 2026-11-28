import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, test, vi } from "vitest";
import { StartChatModal } from "@/components/cards/StartChatModal";
import { ModelSilent } from "@/components/chat/ModelSilent";
import { AccessProvider } from "@/components/layout/Access";
import { ReadingCard } from "@/components/ways/ReadingCard";
import { BUILT_IN } from "@/engine";
import { I18nProvider } from "@/i18n/I18nProvider";
import { translatorFor } from "@/i18n/variant";
import { SettingsPage } from "@/pages/SettingsPage";
import type { Character, WayFields } from "@/types";

// The screens as this edition draws them: its own source behind `@/data`, on a host of the tests.
// `selfHosted` puts back what the self-hosted edition has, so that each test is seen to tell the two
// apart rather than pass on a screen that never draws the thing at all.
const edition = vi.hoisted(() => ({ selfHosted: false }));

vi.mock("@/data", async (real) => {
  const actual = await real<typeof import("@/data")>();
  const host = await import("./host");
  const { FakeHost, FakeStore } = await import("./fake/store");
  host.useHost(new FakeHost(new FakeStore()));
  const { data: anna } = await import("./index");
  const none = async () => [];
  const selfHosted = {
    ...anna,
    connections: { models: { list: none }, services: { list: none } },
  };
  return { ...actual, data: new Proxy(anna, { get: (_, key) => Reflect.get(edition.selfHosted ? selfHosted : anna, key) }) };
});

afterEach(() => {
  edition.selfHosted = false;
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
  test("a model that does not answer leads nowhere: no link to my ais, only trying again", () => {
    const html = drawn(createElement(ModelSilent, { onRetry: () => {} }));
    expect(html).toContain(t("chat.modelSilent.hint"));
    expect(html).toContain(t("chat.modelSilent.retry"));
    expect(html).not.toContain("href");
    expect(html).not.toContain(t("chat.modelSilent.settingsLink"));
    edition.selfHosted = true;
    expect(drawn(createElement(ModelSilent, { onRetry: () => {} }))).toContain(t("chat.modelSilent.settingsLink"));
  });

  test("the window to join a story asks for no ai and warns of none missing", () => {
    const character = { id: "c1", name: "Lysandre" } as Character;
    const html = drawn(createElement(StartChatModal, { character, onClose: () => {} }));
    expect(html).toContain(t("ways.sheet.title"));
    expect(html).not.toContain(`>${t("cards.startChatModal.aiLabel")}<`);
    expect(html).not.toContain(t("cards.startChatModal.noConnectionWarning"));
    edition.selfHosted = true;
    expect(drawn(createElement(StartChatModal, { character, onClose: () => {} })))
      .toContain(`>${t("cards.startChatModal.aiLabel")}<`);
  });

  test("settings have no my ais, and no way to add one", () => {
    // No password in this edition: the gate is open, as the page has it.
    const settings = () => drawn(createElement(AccessProvider, null, createElement(SettingsPage)));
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
});
