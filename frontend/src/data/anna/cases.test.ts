import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Kind } from "@/types";
import { DataError } from "../errors";
import type { Cut } from "../types";
import { checkedAssist } from "./assist";
import * as callRules from "./callRules";
import { checkedCard, checkedChange, cardOrder, stillAsRead, type CardRoot } from "./characters";
import { activeAt, branchMeta, checkedPatch, checkedStart, conversationOrder, storyTitles } from "./conversations";
import { isOfItsType } from "./imageCheck";
import { checkWritable } from "./input";
import { byFileName } from "./library";
import * as learning from "./learning";
import { countedBefore } from "./hostModel";
import { checkedFact, factCount, factOrder } from "./memories";
import { CONTEXT_MARGIN, unwritten } from "./model";
import * as pass from "./pass";
import { checkedPersona, personaOrder } from "./personas";
import * as rules from "./spendingRules";
import { ENERGY, type Line } from "./spendLines";
import { checkedWay, overridesField } from "./ways";
import { WholeCharacters } from "./whole";

// What the server's models refuse and how its queries order, recorded from the server by
// backend/tests/test_recorded_cases.py, played here against the page's own checks and sorts.

/** The files of backend/tests/cases/ played here rather than by the engine's cases, which leave
 *  out the same ones (src/engine/cases.test.ts). */
const PLAYED_BY_THE_PAGE = [
  "input_refusals.json", "list_orders.json", "branches.json", "card_saves.json", "memory_rules.json", "learning_rules.json",
  "calls_rules.json", "spending.json",
];

/** The functions of other files played here too: how a model's text is made whole and why an
 *  answer came with nothing written, which this edition does as it reads the host's models, and
 *  whether an image is of the type it says, which an export of it checks as an import does (the
 *  engine's cases leave out the same ones). */
const FUNCTIONS_PLAYED_BY_THE_PAGE = { "service_rules.json": ["whole_characters", "unwritten", "image_is_of_its_type"] };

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
  CardAssistRequest: checkedAssist,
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

/** What one WholeCharacters lets out of each piece, and the half it still holds at the end. */
function wholeCharacters(pieces: string[]) {
  const whole = new WholeCharacters();
  const out = pieces.map((piece) => whole.take(piece));
  return { out, dropped: whole.held };
}

/** Why an answer has nothing written, as the interface reads it, or null. */
function unwrittenOf(text: string, thought: number, stop: string | null) {
  const error = unwritten({ text, thought, stop });
  return error === null ? null : { kind: error.kind, ...(error.reason ? { reason: error.reason } : {}) };
}

/** The ids in the order the page's sort gives them. */
const sortedIds = <T extends { id: string }>(rows: T[], order: (a: T, b: T) => number) => [...rows].sort(order).map((row) => row.id);

/** The figures of a call, whole: a case names only those it is about, and the rest are the server's
 *  defaults. */
const figures = (some: unknown): callRules.CallFigures =>
  ({ usage: {}, usage_final: false, chars_out: 0, thought_chars: 0, sent: false, cut: false, ...(some as object) });

/** The calls of a case as this edition keeps them, each of the day it was in that zone: what a row says
 *  otherwise than `like`; a column neither names is as the server's table leaves it. */
const linesOf = (i: Record<string, unknown>): Line[] =>
  (i.rows as Partial<Line>[]).map((row, n) => {
    const line = {
      id: `call-${n}`, started_at: "", server_at: null, ended_at: null, purpose: "reply", attempt: 0, outcome: "running",
      conversation_id: null, conversation_title: null, card_id: null, card_name: null, card_kind: null, job_id: null, message_id: null,
      variant: null, model_id: "", model_name: null, model_asked: "", model_served: null, tokens_in: 0, tokens_out: 0,
      tokens_reasoning: null, tokens_source: "estimated", price_in: null, price_out: null, price_source: null, cost: null, cost_source: "none",
      currency: ENERGY, cut: false, usage_raw: null, ...(i.like as Partial<Line>), ...row,
      // A server's row names its service; a line here has none to name.
      service_name: undefined,
    } as const;
    // A case that says no zone is of a rule that reads no day.
    return { ...line, day: rules.dayOf(line.started_at, (i.tz ?? "UTC") as string) } as Line;
  });

const thingsOf = (things: Record<string, Record<string, unknown>>) => {
  const of = (kind: string) => new Map(Object.entries(things[kind] ?? {}));
  return { characters: of("characters"), conversations: of("conversations"), models: of("models") } as rules.Things;
};

/** An amount is the server's in its own currency. */
const inDollars = <T extends { currency: string }>(answer: T) => ({ ...answer, currency: answer.currency === ENERGY ? "USD" : answer.currency });

function spendingPeriod(first: string | null, last: string, since: rules.Since) {
  const { covers, days, previous, step, buckets } = rules.periodOf(first, last, since);
  return { covers, days, previous, step, buckets };
}

function spendingSummary(i: Record<string, unknown>) {
  const lines = linesOf(i);
  const noted = (i.settings as { spending_since?: string }).spending_since ?? null;
  const since = rules.sinceOf(lines, noted, i.now as string, i.tz as string);
  const period = rules.periodOf(i.first as string | null, i.last as string, since);
  return inDollars(rules.summaryOf(lines, thingsOf(i.things as Parameters<typeof thingsOf>[0]), period, i.model as string | null, i.listed as number));
}

function spendingDetail(i: Record<string, unknown>) {
  const lines = linesOf(i);
  const period = rules.periodOf(i.first as string | null, i.last as string, rules.sinceOf(lines, null, i.now as string, i.tz as string));
  return rules.detailOf(lines, thingsOf(i.things as Parameters<typeof thingsOf>[0]), i.cut as Cut, i.key as string, period, i.listed as number);
}

function spendingClear(i: Record<string, unknown>) {
  const { gone, kept } = rules.clearOf(linesOf(i), i.before as string | null);
  // Once it is done, calls are counted from now, or from the oldest one left.
  const now = i.now as string;
  return i.dry_run ? gone : { deleted: gone.calls, since: rules.sinceOf(kept, now, now, i.tz as string).at, left: kept.map(({ id }) => id) };
}

function spendingForget(i: Record<string, unknown>) {
  const things = thingsOf(i.things as Parameters<typeof thingsOf>[0]);
  const { changed, lines } = rules.forgetOf(linesOf(i), things, i.cut as "conversation" | "card", i.key as string);
  return { forgotten: changed, names: lines.map((line) => [line.id, line.conversation_title, line.card_name, line.model_name]) };
}

function spendingClaim(i: Record<string, unknown>) {
  const { changed, lines } = rules.claimOf(linesOf(i), i.job_ids as string[], i.card_id as string, i.name as string, i.kind as Kind);
  return { claimed: changed, cards: lines.map((line) => [line.id, line.card_id, line.card_name, line.card_kind]) };
}

/** A server takes every call left running for over as it starts; a page, those too old to be under way:
 *  the ones of a case all are, by either clock. */
function afterStart(i: Record<string, unknown>) {
  const now = Date.parse(i.now as string);
  return linesOf(i).map((line) => rules.staleOf(line, now, now)).map((l) => [
    l.id, l.started_at, l.ended_at, l.outcome, l.tokens_in, l.tokens_out, l.tokens_source, l.price_in, l.price_out, l.price_source, l.cost,
    l.cost_source,
  ]);
}

const ADAPTERS: Record<string, (input: Record<string, unknown>) => unknown> = {
  input_refusal: (i) => refusalOf(i.model as string, i.body),
  cards_order: (i) => sortedIds((i.cards as Rows).map((c) => ({ ...c, name: "C" })), cardOrder),
  conversations_order: (i) => sortedIds((i.conversations as Rows).map((c) => ({ ...c, active_at: activeAt(c) })), conversationOrder),
  conversation_shown_at: (i) => activeAt(i.conversation as Rows[number]),
  story_titles: (i) => storyTitles(i.conversations as Rows, i.source as string).sort(),
  branch_meta: (i) => branchMeta(
    i.meta as Record<string, unknown>, new Map(Object.entries(i.copies as Record<string, string>)), i.ends_on_theirs as boolean,
  ),
  facts_order: (i) => sortedIds(i.facts as Rows, factOrder),
  fact_count: (i) => factCount(i.facts as Rows),
  personas_order: (i) => sortedIds(i.personas as Rows, personaOrder),
  library_order: (i) => [...(i.filenames as string[])].sort(byFileName),
  card_save: (i) => cardSave(i.stored as string, i.request),
  whole_characters: (i) => wholeCharacters(i.pieces as string[]),
  unwritten: (i) => unwrittenOf(i.text as string, i.thought as number, i.stop as string | null),
  image_is_of_its_type: (i) => isOfItsType(Uint8Array.from(Buffer.from(i.bytes as string, "hex")), i.type as string),
  memory_constants: () => ({
    MAINTENANCE_EVERY: pass.MAINTENANCE_EVERY, HOLD_BACK: pass.HOLD_BACK, MIN_ANSWER_TOKENS: pass.MIN_ANSWER_TOKENS,
    MORE_ROOM_TOKENS: pass.MORE_ROOM_TOKENS, CONTEXT_MARGIN,
  }),
  pass_due: (i) => pass.passDue(i.messages as Rows, i.memory_position as number | null, i.auto_memory),
  pass_window: (i) => pass.passWindow(i.messages as Rows, i.writing_id as string | null, i.hold_back as number),
  left_after_reply: (i) => pass.leftAfterReply(i.left as number),
  pass_ceiling: (i) => pass.passCeiling(i.own as number | null),
  second_ask: (i) => pass.secondAsk(
    i.own as number, i.learned as number, i.left as number | null, i.stop as string | null, i.thought as number,
    i.wrote as boolean, i.reads as boolean,
  ),
  unreadable_kind: (i) => pass.unreadableKind(i.text as string, i.thought as number, i.stop as string | null),
  memory_failure: (i) => pass.memoryFailure(i.slots as pass.Slots, i.succeeded as pass.Operation | null),
  reply_lesson: (i) => learning.replyLesson(
    i.call as { token_ratio: number | null; context_size: number }, i.model as learning.ModelRow, i.current as learning.ModelRow,
    i.counts as [number, number | null] | null,
    {
      estimate: i.estimate as number, length: i.length as string | null, visible: i.visible as string, earlier: i.earlier as learning.Earlier,
      cache: i.cache as Parameters<typeof learning.replyLesson>[4]["cache"],
    },
  ),
  counted_before: (i) => countedBefore(i.messages as Rows, i.call as { model_id: string; model: string }, i.leaving as string | null),
  counts_of: (i) => learning.countsOf(i.usage),
  truncated: (i) => learning.truncated(i as Parameters<typeof learning.truncated>[0]),
  stood_still: (i) => learning.stoodStill(i.earlier as learning.Earlier, i.prompt as number, i.estimate as number),
  next_ratio: (i) => learning.nextRatio(i.model as learning.ModelRow, i.sample as number),
  is_too_long: (i) => learning.isTooLong(i as Parameters<typeof learning.isTooLong>[0]),
  too_long_figures: (i) => learning.tooLongFigures(i.message as string, i.sent as number | null, i.said as Record<string, unknown> | null),
  reply_takes_the_room: (i) => learning.replyTakesTheRoom(i.message as string, i.sent as number | null, i.said as Record<string, unknown> | null),
  lesson: (i) => learning.lesson(
    i.call as { context_size: number; max_tokens: number | null }, i.current as learning.ModelRow,
    { message: i.message as string, estimate: i.estimate as number, said: i.said as Record<string, unknown> | null },
  ),
  margin_for: (i) => learning.marginFor(i.model as learning.ModelRow, i.window as number),
  thinking_allowance: (i) => learning.thinkingAllowance(i.model as learning.ModelRow),
  reply_averages: (i) => learning.replyAverages(i.model as learning.ModelRow),
  call_outcome: (i) => callRules.outcomeOf(
    i.error as callRules.CallError, figures({ sent: i.sent }), { stopped: i.stopped as boolean, wrote: i.wrote as boolean },
  ),
  call_tokens: (i) => callRules.tokensOf(
    figures(i.figures), { outcome: i.outcome as callRules.Outcome, prompt_estimate: i.prompt_estimate as number },
  ),
  call_pricing: (i) => callRules.pricingOf(i.model as callRules.PricedModel),
  call_money: (i) => callRules.moneyOf(i.tokens as callRules.Tokens, i.pricing as callRules.Pricing),
  call_cost: (i) => callRules.costOf(
    figures(i.figures), i.tokens as callRules.Tokens, i.pricing as callRules.Pricing,
    { outcome: i.outcome as callRules.Outcome, local: i.local as boolean },
  ),
  call_cut: (i) => callRules.cutOf(i.stop as string | null),
  spending_period: (i) => spendingPeriod(
    i.first as string | null, i.last as string, { at: i.since as string, day: rules.dayOf(i.since as string, i.tz as string) },
  ),
  spending_summary: spendingSummary,
  spending_total: (i) => inDollars(rules.totalOf(linesOf(i), {
    model: (i.model ?? undefined) as string | undefined, card: (i.card ?? undefined) as string | undefined,
    conversation: (i.conversation ?? undefined) as string | undefined, days: i.days === "30" ? 30 : "all",
    today: rules.dayOf(i.now as string, i.tz as string),
  })),
  spending_detail: spendingDetail,
  spending_export: (i) => rules.csvOf(linesOf(i), i.first as string | null, i.last as string | null,
    i.sheet ? { zone: i.tz as string, comma: i.decimal === "comma" } : null),
  spending_clear: spendingClear,
  spending_forget: spendingForget,
  spending_claim: spendingClaim,
  calls_after_start: afterStart,
};

const casesOf = (name: string) =>
  (JSON.parse(readFileSync(new URL(`../../../../backend/tests/cases/${name}`, import.meta.url), "utf8")) as { cases: RecordedCase[] }).cases;

const loaded = [
  ...PLAYED_BY_THE_PAGE.map((name) => ({ name, cases: casesOf(name) })),
  ...Object.entries(FUNCTIONS_PLAYED_BY_THE_PAGE).map(([name, fns]) => ({
    name,
    cases: casesOf(name).filter((c) => fns.includes(c.fn)),
  })),
];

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

/** Frozen in depth, as the store hands what it keeps to a change. */
function frozen<T>(value: T): T {
  if (typeof value === "object" && value !== null) Object.values(Object.freeze(value)).forEach(frozen);
  return value;
}

describe("what a reply teaches, on averages kept as the page keeps them", () => {
  // The cases hold them as the text the server writes; the page keeps the object it reads.
  const kept = casesOf("learning_rules.json").filter((c) => c.fn === "reply_lesson"
    && typeof (c.input.current as learning.ModelRow).reply_tokens_avg === "string");

  it("is the same, and nothing given is changed", () => {
    let played = 0;
    for (const c of kept) {
      const current = c.input.current as learning.ModelRow;
      const averages = learning.replyAverages(current);
      // One that cannot be read is no object to keep.
      if (!Object.keys(averages).length) continue;
      const input = frozen({ ...c.input, current: { ...current, reply_tokens_avg: averages } });
      expect(ADAPTERS.reply_lesson(input), c.name).toStrictEqual(c.expected);
      played += 1;
    }
    expect(played).toBeGreaterThan(15);
  });
});

describe("a total that goes on with each call that ends", () => {
  it("is at each step the one that all of them so far would make, on the calls of every case, in either order", () => {
    const asked = { days: "all", today: "" } as const;
    let played = 0;
    for (const { input } of casesOf("spending.json").filter((c) => c.fn === "spending_total")) {
      const lines = linesOf(input).filter((line) => line.outcome !== "running");
      for (const some of [lines, [...lines].reverse()]) {
        let told = rules.totalOf([], asked);
        for (const [n, line] of some.entries()) {
          told = rules.addLine(told, line);
          const { total, ...counts } = rules.totalOf(some.slice(0, n + 1), asked);
          expect(told).toMatchObject(counts);
          // Rounded at each step, where the other is once.
          expect(Math.abs(told.total - total)).toBeLessThanOrEqual((n + 1) * 1e-6);
          played++;
        }
      }
    }
    expect(played).toBeGreaterThan(40);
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
