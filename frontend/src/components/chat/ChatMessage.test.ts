import { ConfirmProvider } from "@/components/ui/Confirm";
import { I18nProvider } from "@/i18n/I18nProvider";
import { translate } from "@/i18n/translate";
import type { Character, Message } from "@/types";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { expect, test } from "vitest";
import { ChatMessage } from "./ChatMessage";

const character = { id: "c1", kind: "character", name: "Vane", avatar_url: null, avatar_thumb_url: null } as unknown as Character;

const START = "*Elle pose la lettre sur la table.* Vous voulez savoir ce qui s'est passé cette nuit-là ? Asseyez-vous d'abord.";
// Words that repeat themselves up to a ceiling, as a model that loops writes them.
const LOOPING = `${START} ${"Elle nous a appelés. Elle nous a aidés. ".repeat(50).trim()}`;

/** A reply as the page draws it: the last one unless `isLast` says otherwise, nothing being written. */
function drawn(content: string, meta: Record<string, unknown>, isLast = true) {
  const message: Message = {
    id: "m1", conversation_id: "v1", role: "assistant", content, variants: [content], active_index: 0, position: 2,
    meta, created_at: "",
  };
  const nothing = async () => true;
  return renderToString(createElement(MemoryRouter, null, createElement(I18nProvider, {
    initialLocale: "en",
    children: createElement(ConfirmProvider, null, createElement(ChatMessage, {
      message, character, persona: null, isLast, after: isLast ? 0 : 1, busy: false,
      onSwipe: () => {}, onRegenerate: () => {}, onContinue: () => {}, onEdit: nothing, onDeleteFrom: nothing,
      onBranch: nothing,
    })),
  })));
}

const say = (key: string) => translate("en", key);
/** The words of the buttons under the reply's line. */
const helps = (html: string) => [...(html.match(/data-cut-actions[^>]*>(.*?)<\/div>/s)?.[1] ?? "").matchAll(/<button[^>]*>(.*?)<\/button>/gs)]
  .map((found) => found[1].replace(/<[^>]+>/g, "").trim());
/** Whether the row of the reply's buttons offers to continue it. */
const continued = (html: string) => html.includes(`title="${say("chat.message.continueTitle")}"`);
const STOPPED = { repeated: { "0": { model_id: "a", sent: START } } };
const AT_CEILING = { ceiling: { "0": 1024 }, cut: { "0": { mode: "fixed", length: "medium", thought: false } } };

test("a reply stopped for repeating itself says so, and offers to write it again, never to continue it", () => {
  const html = drawn(`${START} Elle nous a appelés.`, STOPPED);
  expect(html).toContain(say("chat.message.cutRepeat"));
  expect(helps(html)).toEqual([say("chat.message.retry")]);
  expect(continued(html)).toBe(false);
});

test("a reply cut at its ceiling whose words repeat says so, never that it was stopped, and is offered the same, not Continue", () => {
  const html = drawn(LOOPING, AT_CEILING);
  expect(html).toMatch(new RegExp(`data-ceiling[^>]*>${say("chat.message.repeats")}<`));
  expect(html).not.toContain(say("chat.message.cutRepeat"));
  expect(helps(html)).toEqual([say("chat.message.retry")]);
  expect(continued(html)).toBe(false);
});

test("an older reply cut at its ceiling whose words repeat keeps the ceiling's mark, never the stopped one", () => {
  const html = drawn(LOOPING, AT_CEILING, false);
  expect(html).toMatch(new RegExp(`data-ceiling-mark[^>]*>${say("chat.message.cutAtCeilingShort")}<`));
  expect(html).not.toContain("data-repeat-mark");
  expect(html).not.toContain(say("chat.message.cutRepeatShort"));
});

test("a reply cut at its ceiling whose words do not repeat is still offered Continue", () => {
  const html = drawn(START, AT_CEILING);
  expect(html).not.toContain(say("chat.message.cutRepeat"));
  expect(helps(html)).toContain(say("chat.message.extend"));
  expect(continued(html)).toBe(true);
});

test("a whole reply whose words repeat has no line, and no Continue", () => {
  const html = drawn(LOOPING, {});
  expect(html).not.toContain("data-cut-actions");
  expect(continued(html)).toBe(false);
  expect(continued(drawn(START, {}))).toBe(true);
});

test("an older reply stopped for repeating itself keeps a short mark, without its line", () => {
  const html = drawn(`${START} Elle nous a appelés.`, STOPPED, false);
  expect(html).toMatch(new RegExp(`data-repeat-mark[^>]*>${say("chat.message.cutRepeatShort")}<`));
  expect(html).not.toContain(say("chat.message.cutRepeat"));
  expect(html).not.toContain("data-ceiling-mark");
});

test("a reply stopped for repeating itself in the middle of an action shows it closed", () => {
  const html = drawn("*Elle nous a appelés", STOPPED);
  expect(html).not.toMatch(/>\*Elle/);
  expect(html).toContain("<em>Elle nous a appelés</em>");
});
