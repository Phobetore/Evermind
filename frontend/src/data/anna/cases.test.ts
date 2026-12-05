import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { conversationShownAt } from "@/lib/utils";
import { DataError } from "../errors";
import { checkedCard, checkedChange, cardOrder, stillAsRead, type CardRoot } from "./characters";
import { checkedPatch, checkedStart, conversationOrder } from "./conversations";
import { checkWritable } from "./input";
import { byFileName } from "./library";
import { checkedFact, factOrder } from "./memories";
import { checkedPersona, personaOrder } from "./personas";
import { checkedWay, overridesField } from "./ways";

// What the server's models refuse and how its queries order, recorded from the server by
// backend/tests/test_recorded_cases.py, played here against the page's own checks and sorts.

/** The files of backend/tests/cases/ played here rather than by the engine's cases, which leave
 *  out the same ones (src/engine/cases.test.ts). */
const PLAYED_BY_THE_PAGE = ["input_refusals.json", "list_orders.json", "card_saves.json"];

type RecordedCase = { fn: string; name: string; input: Record<string, unknown>; expected: unknown };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Rows = any[];

/** Each model of the server, as the page checks a request of that kind before it writes it. */
const CHECKS: Record<string, (body: unknown) => unknown> = {
  WayIn: (body) => checkedWay(body as Record<string, unknown>),
  PlayOverrides: (body) => {
    checkWritable(body);
    return overridesField(body);
  },
  ConversationIn: checkedStart,
  ConversationPatch: checkedPatch,
  CharacterIn: checkedCard,
  MemoryIn: checkedFact,
  PersonaIn: (body) => checkedPersona(body, false),
};

/** What the interface reads of a refusal: that it is one (a 422), its kind and its numbers. */
function refusalOf(model: string, body: unknown) {
  try {
    CHECKS[model](body);
  } catch (error) {
    if (!(error instanceof DataError) || error.status !== 422) throw error;
    return { refused: true, ...(error.kind ? { kind: error.kind } : {}), ...(error.params ? { params: error.params } : {}) };
  }
  return { refused: false };
}

/** Whether a save of a card last saved at `stored` is written, as the page decides it before it writes. */
function cardSave(stored: string, request: unknown) {
  const fields = checkedChange(request);
  try {
    stillAsRead({ id: "c", name: "C", updated_at: stored } as CardRoot, fields.unchanged_since);
  } catch (error) {
    if (!(error instanceof DataError)) throw error;
    return { refused: error.kind };
  }
  return { written: true };
}

/** The ids in the order the page's sort gives them. */
const sortedIds = <T extends { id: string }>(rows: T[], order: (a: T, b: T) => number) => [...rows].sort(order).map((row) => row.id);

const ADAPTERS: Record<string, (input: Record<string, unknown>) => unknown> = {
  input_refusal: (i) => refusalOf(i.model as string, i.body),
  cards_order: (i) => sortedIds((i.cards as Rows).map((c) => ({ ...c, name: "C" })), cardOrder),
  conversations_order: (i) => sortedIds(i.conversations as Rows, conversationOrder),
  // The list's own rule, for an edition whose list does not say active_at.
  conversation_shown_at: (i) => conversationShownAt(i.conversation as Rows[number]),
  facts_order: (i) => sortedIds(i.facts as Rows, factOrder),
  personas_order: (i) => sortedIds(i.personas as Rows, personaOrder),
  library_order: (i) => [...(i.filenames as string[])].sort(byFileName),
  card_save: (i) => cardSave(i.stored as string, i.request),
};

const loaded = PLAYED_BY_THE_PAGE.map((name) => ({
  name,
  cases: (JSON.parse(readFileSync(new URL(`../../../../backend/tests/cases/${name}`, import.meta.url), "utf8")) as { cases: RecordedCase[] }).cases,
}));

describe("the server's recorded cases the page plays", () => {
  it("are found, and every function recorded has its adapter here", () => {
    for (const file of loaded) expect(file.cases.length).toBeGreaterThan(5);
    const recorded = new Set(loaded.flatMap((file) => file.cases.map((c) => c.fn)));
    expect([...recorded].sort()).toStrictEqual(Object.keys(ADAPTERS).sort());
    // Every model the page checks is played.
    const models = new Set(loaded[0].cases.map((c) => c.input.model));
    expect([...models].sort()).toStrictEqual(Object.keys(CHECKS).sort());
  });
});

for (const { name, cases } of loaded) {
  describe(name, () => {
    for (const c of cases) {
      it(`${c.fn}: ${c.name}`, () => {
        expect(ADAPTERS[c.fn](c.input)).toStrictEqual(c.expected);
      });
    }
  });
}
