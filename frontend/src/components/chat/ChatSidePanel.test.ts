import { I18nProvider } from "@/i18n/I18nProvider";
import type { Character, Conversation, EnergyAhead } from "@/types";
import { createElement, type ComponentProps } from "react";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { expect, test } from "vitest";
import { ChatSidePanel } from "./ChatSidePanel";
import type { ConversationBackdrop } from "./useConversationBackdrop";

const character = { id: "c1", kind: "character", name: "Vane", scenario: "", card_rules: 2 } as unknown as Character;

/** The conversation's backdrop as the page holds it: nothing here chooses one. */
const backdrop: ConversationBackdrop = {
  setStrength: () => {}, failed: null, forget: () => {}, choose: async () => null,
};

function opened(fields: Partial<Conversation>, props: Partial<ComponentProps<typeof ChatSidePanel>> = {}) {
  const conversation = {
    id: "v1", character_id: "c1", persona_id: null, model_id: null, model_lost: null, title: "", summary: "",
    character, ...fields,
  } as Conversation;
  return renderToString(createElement(MemoryRouter, null, createElement(I18nProvider, {
    initialLocale: "en",
    children: createElement(ChatSidePanel, {
      conversation, backdrop, persona: null, onClose: () => {}, onConversationChange: () => {},
      onOpenDisplay: () => {}, onShowCard: () => {}, ...props,
    }),
  })));
}

/** The button of the panel whose words are these, as drawn. */
const button = (html: string, words: string) => {
  const found = [...html.matchAll(/<button[^>]*>(?:(?!<\/button>).)*<\/button>/gs)].map((m) => m[0])
    .find((b) => b.replace(/<[^>]+>/g, "").includes(words));
  if (!found) throw new Error(`no button ${words}`);
  return { disabled: /\sdisabled=""/.test(found), spinning: found.includes("animate-spin") };
};

test("a condensing found running on opening is shown as if asked from here: both buttons wait", () => {
  const html = opened({ memory_running: true, memory_operation: "consolidate" });
  expect(button(html, "Condense")).toEqual({ disabled: true, spinning: true });
  expect(button(html, "Remember")).toEqual({ disabled: true, spinning: false });
});

test("a Remember found running on opening, or the automatic pass, turns on Remember", () => {
  for (const memory_operation of ["extract", "pass"] as const) {
    const html = opened({ memory_running: true, memory_operation });
    expect(button(html, "Remember")).toEqual({ disabled: true, spinning: true });
    expect(button(html, "Condense")).toEqual({ disabled: true, spinning: false });
  }
});

test("nothing running, nothing waits", () => {
  const html = opened({ memory_running: false, memory_operation: null });
  expect(button(html, "Remember")).toEqual({ disabled: false, spinning: false });
  expect(button(html, "Condense")).toEqual({ disabled: false, spinning: false });
});

test("a failure found on opening is told, with a way to try again", () => {
  const html = opened({ memory_error: { error: "http://localhost:1234/v1", kind: "unreachable" } });
  expect(html).toContain("Evermind cannot reach the AI&#x27;s server at http://localhost:1234/v1.");
  expect(button(html, "Try again")).toEqual({ disabled: false, spinning: false });
});

test("a Remember whose window closed before its answer is told as the memory's, not as a reply's", () => {
  const html = opened({ memory_error: { error: "words", kind: "window_closed", operation: "extract" } });
  expect(html).toContain("The window that was updating the memory was closed before it was done. Nothing was kept; try again.");
  expect(html).not.toContain("writing this reply");
  expect(button(html, "Try again")).toEqual({ disabled: false, spinning: false });
});

test("a failure of a model that reasons is told in its own words, with a way to try again", () => {
  const withheld = opened({
    memory_error: { error: "The model's server withheld the answer.", kind: "model_withheld", reason: "content_filter" },
  });
  expect(withheld).toContain("The model&#x27;s server withheld the answer (&quot;content_filter&quot;).");
  expect(button(withheld, "Try again")).toEqual({ disabled: false, spinning: false });
  const thought = opened({ memory_error: { error: "The model only thought.", kind: "model_only_thought" } });
  expect(thought).toContain("The model spent its whole answer thinking and wrote nothing.");
  const unreadable = opened({ memory_error: { error: "Unreadable consolidation.", kind: "model_unreadable" } });
  expect(unreadable).toContain("The model&#x27;s answer could not be read.");
});

test("a failed Condense is named as one, a failed pass is not, and a Condense under way spins its retry", () => {
  const condense = opened({ memory_error: { error: "", kind: "model_connection_lost", operation: "consolidate" } });
  expect(condense).toMatch(/Could not condense the facts: The model took too long/);
  const pass = opened({ memory_error: { error: "", kind: "model_connection_lost", operation: "pass" } });
  expect(pass).not.toContain("Could not condense");
  expect(pass).toMatch(/>The model took too long/);
  const running = opened({
    memory_error: { error: "", kind: "model_connection_lost", operation: "consolidate" },
    memory_running: true, memory_operation: "consolidate",
  });
  expect(button(running, "Try again")).toEqual({ disabled: true, spinning: true });
});

test("Condense says it merges the facts of older messages", () => {
  const html = opened({});
  expect(html).toContain('title="Merge the redundant facts of older messages"');
});

// What is asked of the memory by hand takes the person's Energy in the browser edition, which says how much.
const ahead = (remember: number | null, condense: number | null): EnergyAhead => {
  const energy = (likely: number | null) => (likely === null ? null : { likely, most: likely * 2 });
  return { reply: energy(0.13)!, pen: energy(0.14)!, typing: { price: 0, ratio: 1, room: 0, story: 0 }, memory: null, remember: energy(remember), condense: energy(condense) };
};
/** The sentences of what something takes, in the order they are drawn. */
const costs = (html: string) => [...html.matchAll(/<p[^>]*data-cost[^>]*>(.*?)<\/p>/gs)].map((found) => found[1].replace(/<!-- -->/g, ""));

test("the panel says what Remember and Condense take, nothing for the one that would ask nothing, and waits until it can", () => {
  expect(costs(opened({}, { energy: ahead(0.175, 0.15) }))).toEqual(["Estimated cost: Remember 0.18 · Condense 0.15\u00a0Energy"]);
  expect(costs(opened({}, { energy: ahead(0.175, null) }))).toEqual(["Estimated cost: Remember 0.18 · Condense 0\u00a0Energy"]);
  const waiting = opened({}, { energy: null, counting: true });
  expect(costs(waiting)).toEqual(["Estimated cost: working it out…"]);
  for (const words of ["Remember", "Condense"]) expect(button(waiting, words)).toEqual({ disabled: true, spinning: false });
});

test("worked out again, the panel says so in the room of what it last said, of each button", () => {
  const html = opened({ memory_error: { error: "words", kind: "model_error" } }, { energy: null, energyBefore: ahead(0.175, 0.15), counting: true });
  expect(costs(html).map((said) => said.replace(/<[^>]*>/g, ""))).toEqual(["Estimated cost: working it out…", "Estimated cost: working it out…"]);
  expect([...html.matchAll(/data-room="([^"]*)"/g)].map(([, words]) => words))
    .toEqual(["Estimated cost: Remember 0.18 · Condense 0.15\u00a0Energy", "Estimated cost: 0.18\u00a0Energy"]);
  for (const words of ["Remember", "Condense", "Try again"]) expect(button(html, words)).toEqual({ disabled: true, spinning: false });
});

test("what failed by itself is offered again with what it takes beside it, as the facts may stand between it and the rest", () => {
  const html = opened({ memory_error: { error: "words", kind: "model_error" } }, { energy: ahead(0.175, 0.15) });
  expect(costs(html)[1]).toBe("Estimated cost: 0.18\u00a0Energy");
  const condense = opened({ memory_error: { error: "words", kind: "model_error", operation: "consolidate" } }, { energy: ahead(0.175, 0.15) });
  expect(costs(condense)[1]).toBe("Estimated cost: 0.15\u00a0Energy");
});

test("an edition that says nothing of Energy draws none of it", () => {
  const html = opened({ memory_error: { error: "words", kind: "model_error" } });
  expect(costs(html)).toEqual([]);
  expect(html).not.toContain("Energy");
});
