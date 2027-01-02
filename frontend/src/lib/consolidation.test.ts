import { describe, expect, test } from "vitest";
import en from "@/i18n/locales/en.json";
import type { Memory, Message } from "@/types";
import { describeConsolidation, describeExtraction, factsSent, inListOrder } from "./consolidation";

/** A translator that shows which key and which values it was asked for, so that a
 *  test says what the person would be told without depending on the wording. */
const t = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key} ${JSON.stringify(vars)}` : key;

const lookup = (key: string) =>
  key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], en);

const fact: Memory = {
  id: "m1",
  conversation_id: "c1",
  content: "A fact.",
  source_position: 2,
  is_pinned: false,
  source: "auto",
  created_at: "2026-01-01T00:00:00Z",
};

describe("what a consolidation says it did", () => {
  test("how many facts it left, when it merged", () => {
    expect(describeConsolidation({ before: 11, after: 3, memories: [] }, t)).toBe(
      'chat.panel.facts.consolidated {"before":11,"after":3}',
    );
  });

  test("chat.panel.facts.consolidated is a sentence of the interface", () => {
    expect(typeof lookup("chat.panel.facts.consolidated")).toBe("string");
  });
});

describe("what an extraction says it did", () => {
  test("that the automatic memory goes on again, when the press had nothing else to do", () => {
    const none = { facts_added: [], summary: "So far.", memories: [] };
    expect(describeExtraction({ ...none, restarted: true }, t, "So far.")).toContain("anna.memory.restarted");
    expect(describeExtraction(none, t, "So far.")).toContain("chat.panel.facts.noneNew");
    expect(typeof lookup("anna.memory.restarted")).toBe("string");
  });

  test("how many facts it added", () => {
    expect(
      describeExtraction({ facts_added: [fact, fact], summary: "Then.", memories: [] }, t, ""),
    ).toBe('chat.panel.facts.addedCount {"count":2}');
  });

  test("how many facts it added and how many it corrected", () => {
    expect(
      describeExtraction(
        { facts_added: [fact, fact], facts_corrected: [fact], summary: "Then.", memories: [] },
        t,
        "",
      ),
    ).toBe('chat.panel.facts.addedAndCorrected {"added":2,"corrected":1}');
  });

  test("how many facts it corrected, when it added none", () => {
    expect(
      describeExtraction({ facts_added: [], facts_corrected: [fact], summary: "Then.", memories: [] }, t, "Then."),
    ).toBe('chat.panel.facts.correctedCount {"count":1}');
  });

  test("only the facts it added, when it corrected none or a source does not say", () => {
    expect(
      describeExtraction({ facts_added: [fact], facts_corrected: [], summary: "Then.", memories: [] }, t, ""),
    ).toBe('chat.panel.facts.addedCount {"count":1}');
  });

  test("that there was nothing new, when it looked and found none", () => {
    expect(describeExtraction({ facts_added: [], summary: "Same.", memories: [] }, t, "Same.")).toBe(
      "chat.panel.facts.noneNew",
    );
  });

  test("that only the summary changed, when no fact was added", () => {
    expect(describeExtraction({ facts_added: [], summary: "Newer.", memories: [] }, t, "Older.")).toBe(
      "chat.panel.facts.summaryOnly",
    );
  });

  test.each([
    "chat.panel.facts.addedCount",
    "chat.panel.facts.addedAndCorrected",
    "chat.panel.facts.correctedCount",
    "chat.panel.facts.noneNew",
    "chat.panel.facts.summaryOnly",
  ])(
    "%s is a sentence of the interface",
    (key) => {
      expect(typeof lookup(key)).toBe("string");
    },
  );
});

describe("the facts sent with the last reply", () => {
  const reply = (position: number, meta: Record<string, unknown>) =>
    ({ id: `r${position}`, role: "assistant", position, meta }) as unknown as Message;
  const question = (position: number) => ({ id: `q${position}`, role: "user", position, meta: {} }) as unknown as Message;

  test("are those the newest reply names, by their ids", () => {
    expect(factsSent([
      reply(2, { context: { fact_ids: ["a"] } }),
      question(3),
      reply(4, { context: { fact_ids: ["b", "c"] } }),
      question(5),
    ])).toEqual(["b", "c"]);
  });

  test("are none when the newest reply sent none", () => {
    expect(factsSent([reply(2, { context: { fact_ids: [] } })])).toEqual([]);
  });

  test("are not known from a reply that does not name them, even when an older one did", () => {
    expect(factsSent([reply(2, { context: { fact_ids: ["a"] } }), reply(4, { context: {} })])).toBeNull();
    expect(factsSent([reply(2, {})])).toBeNull();
    expect(factsSent([reply(2, { context: { fact_ids: "a" } })])).toBeNull();
    expect(factsSent([reply(2, { context: { fact_ids: ["a", 3] } })])).toBeNull();
    expect(factsSent([question(1)])).toBeNull();
    expect(factsSent([])).toBeNull();
  });
});

test("facts are listed as the server lists them: pinned first, then by turn, then oldest first", () => {
  const at = (id: string, is_pinned: boolean, source_position: number, created_at: string) =>
    ({ ...fact, id, is_pinned, source_position, created_at });
  const listed = inListOrder([
    at("late", false, 4, "2026-11-30T10:00:00"),
    // Pinned, from a turn after every other: first all the same.
    at("added", true, 6, "2026-11-30T12:00:00"),
    at("early", false, 2, "2026-11-30T11:00:00"),
    at("pinned", true, 0, "2026-11-30T09:00:00"),
    at("twin", false, 2, "2026-11-30T11:30:00"),
  ]);
  expect(listed.map((m) => m.id)).toEqual(["pinned", "added", "early", "twin", "late"]);
});
