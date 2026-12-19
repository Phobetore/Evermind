/** What the calls of a period add up to: the rules of the server's services/periods.py and
 *  repositories/calls.py, which the cases of backend/tests/cases/spending.json hold to the same
 *  answers. A server adds up its rows between two instants; here each line keeps the day it was made
 *  on, and a period is made of days. */
import { pyRound } from "@/engine/text";
import type { Kind, Spending, SpendingRest, SpendingUse, SpentTotal } from "@/types";
import { ENERGY, type Line } from "./spendLines";

/** Up to a month goes by day; beyond, a day would be too thin a bar on a phone. */
const DAYS_BY_DAY = 31;
/** A long list is cut to its dearest; the rest is one line. */
const LISTED = 50;
/** The one service of this edition, where a server names the one its AI runs on. */
const SERVICE = "Anna";

const DAY_MS = 86_400_000;
// Days are counted on UTC's calendar, which has no day of 23 or 25 hours.
const utc = (day: string) => Date.parse(`${day}T00:00:00Z`);
const daysAfter = (day: string, days: number) => new Date(utc(day) + days * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (from: string, to: string) => (utc(to) - utc(from)) / DAY_MS;

const calendars = new Map<string, Intl.DateTimeFormat>();

/** A zone's calendar. A device can name its zone by a word no calendar takes, "Etc/Unknown" or
 *  nothing at all: the one its clock is set to then stands for it. */
function calendarOf(zone: string): Intl.DateTimeFormat {
  const kept = calendars.get(zone);
  if (kept) return kept;
  const made = (timeZone?: string) =>
    new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  let calendar: Intl.DateTimeFormat;
  try {
    calendar = made(zone);
  } catch {
    calendar = made();
  }
  calendars.set(zone, calendar);
  return calendar;
}

/** The day it is in a zone at an instant, as YYYY-MM-DD. */
export function dayOf(instant: string, zone: string): string {
  const said = Object.fromEntries(calendarOf(zone).formatToParts(new Date(instant)).map(({ type, value }) => [type, value]));
  return `${said.year}-${said.month}-${said.day}`;
}

/** Since when calls are counted: the instant, and the day it was on this device. */
export type Since = { at: string; day: string };

/** When counting began as it was noted, or an older call still kept, even one still running; never
 *  later than now, for a clock set back. */
export function sinceOf(lines: readonly Line[], noted: string | null, now: string, zone: string): Since {
  const at = lines.reduce((oldest, line) => (line.started_at < oldest ? line.started_at : oldest), noted !== null && noted < now ? noted : now);
  return { at, day: dayOf(at, zone) };
}

/** Whole days, both ends counted. */
export type Days = [first: string, last: string];

export type Period = {
  covers: Days;
  days: number;
  /** As many days just before; null from the start. */
  previous: Days | null;
  step: "day" | "week";
  /** The day each bar is named by, and those it holds. */
  buckets: [start: string, ...Days][];
  since: Since;
};

/** From `first` to `last`. `first` null: from the day counting began, with no period before it to
 *  compare with. Weeks start on Monday, the first one on the Monday on or before `first`; the first
 *  and the last are cut to the period, so that the bars add up to its total. */
export function periodOf(first: string | null, last: string, since: Since): Period {
  const asked = first ?? since.day;
  const from = asked < last ? asked : last;
  const days = daysBetween(from, last) + 1;
  const step = days <= DAYS_BY_DAY ? "day" : "week";
  const width = step === "day" ? 1 : 7;
  // Sunday is JavaScript's day 0, and the last of these weeks.
  const start = step === "day" ? from : daysAfter(from, -((new Date(utc(from)).getUTCDay() + 6) % 7));
  const buckets: Period["buckets"] = [];
  for (let day = start; day <= last; day = daysAfter(day, width)) {
    const end = daysAfter(day, width - 1);
    buckets.push([day, day < from ? from : day, end < last ? end : last]);
  }
  return { covers: [from, last], days, previous: first === null ? null : [daysAfter(from, -days), daysAfter(from, -1)], step, buckets, since };
}

/** What is there today, by id: a thing shows its name of today; one deleted, the name copied on its
 *  calls. */
export type Things = {
  characters: ReadonlyMap<string, { name: string; kind: Kind }>;
  conversations: ReadonlyMap<string, { title: string; character_id: string }>;
  models: ReadonlyMap<string, { name: string; service_name: string }>;
};

const spentOn = (line: Line): number => line.cost ?? 0;
/** A price that came to exactly nothing: never an amount. */
const isFree = (line: Line) => line.cost_source !== "none" && spentOn(line) === 0;
/** Read something, and no price for it. A refusal read nothing. */
const isUnpriced = (line: Line) => line.cost_source === "none" && line.outcome !== "refused";
const isReply = (line: Line) => line.purpose === "reply" || line.purpose === "regenerate" || line.purpose === "continue";
/** A memory pass and a condensation are both memory. */
const useOf = (line: Line): SpendingUse => (line.purpose === "consolidation" ? "memory" : line.purpose);

/** An amount to the millionth, as the server rounds it: one half way goes to the even digit. */
const rounded = (amount: number) => pyRound(amount, 6);

/** What some calls add up to. */
type Sum = {
  cost: number; calls: number; replies: number; retried: number; free: number;
  unpriced: number; unpriced_in: number; unpriced_out: number; tokens_in: number; tokens_out: number;
  /** The latest of them, whose copied names are the ones shown; null when there is none. */
  latest: Line | null;
};

function sumOf(lines: readonly Line[]): Sum {
  const sum: Sum = {
    cost: 0, calls: lines.length, replies: 0, retried: 0, free: 0, unpriced: 0, unpriced_in: 0, unpriced_out: 0, tokens_in: 0, tokens_out: 0,
    latest: null,
  };
  for (const line of lines) {
    sum.cost += spentOn(line);
    sum.tokens_in += line.tokens_in;
    sum.tokens_out += line.tokens_out;
    if (isReply(line)) sum.replies++;
    if (line.attempt >= 1) sum.retried++;
    if (isFree(line)) sum.free++;
    if (isUnpriced(line)) {
      sum.unpriced++;
      sum.unpriced_in += line.tokens_in;
      sum.unpriced_out += line.tokens_out;
    }
    if (sum.latest === null || line.started_at > sum.latest.started_at) sum.latest = line;
  }
  return sum;
}

const spentBy = (lines: readonly Line[], counts: (line: Line) => boolean): number => rounded(sumOf(lines.filter(counts)).cost);

/** The calls of one thing: its id, what they add up to, the latest of them, and what ranks it by its
 *  amount. The same amounts added in another order, or day by day, come to sums whose last bits
 *  differ: SQLite makes up for what each addition loses, and a plain sum does not. Ranked by the sum
 *  itself, two lines that cost the same could change places from one reading to the next. The
 *  billionth is above those bits for any line of up to thousands of Energy, and far under what is
 *  shown; the amount itself is left as it is. */
type Group<K> = Sum & { id: K; latest: Line; rank: number };

function groupsOf<K>(lines: readonly Line[], idOf: (line: Line) => K): Group<K>[] {
  const own = new Map<K, Line[]>();
  for (const line of lines) {
    const id = idOf(line);
    const kept = own.get(id);
    if (kept) kept.push(line);
    else own.set(id, [line]);
  }
  return [...own].map(([id, its]) => {
    const sum = sumOf(its);
    return { ...sum, id, rank: pyRound(sum.cost, 9) } as Group<K>;
  });
}

/** SQLite's order of two ids: none first, then by their bytes, which is the order of their
 *  characters. JavaScript's own, by UTF-16 units, puts an emoji before the last letters of Unicode's
 *  first plane. */
function byId(a: string | null, b: string | null): number {
  if (a === null || b === null) return Number(a !== null) - Number(b !== null);
  for (let i = 0; i < a.length && i < b.length; i++) {
    const apart = a.codePointAt(i)! - b.codePointAt(i)!;
    if (apart) return apart;
  }
  return a.length - b.length;
}

const latestFirst = (a: Group<unknown>, b: Group<unknown>) =>
  a.latest.started_at < b.latest.started_at ? 1 : a.latest.started_at > b.latest.started_at ? -1 : 0;

/** By what was spent, then by how often, then the latest first: the same order each time. */
const ranked = <K extends string | null>(groups: Group<K>[]): Group<K>[] =>
  groups.sort((a, b) => b.rank - a.rank || b.calls - a.calls || latestFirst(a, b) || byId(a.id, b.id));

/** A ranked list cut to its dearest, and the rest in one line. */
function cutAt<K>(groups: Group<K>[], listed: number): [Group<K>[], SpendingRest | null] {
  const rest = groups.slice(listed);
  const all = (of: (group: Group<K>) => number) => rest.reduce((sum, group) => sum + of(group), 0);
  return [groups.slice(0, listed), rest.length
    ? [rest.length, rounded(all((g) => g.cost)), all((g) => g.calls), all((g) => g.unpriced)]
    : null];
}

function usesOf(lines: readonly Line[]): Spending["uses"] {
  return groupsOf(lines, useOf)
    .sort((a, b) => b.rank - a.rank || b.calls - a.calls || byId(a.id, b.id))
    .map((g) => [g.id, rounded(g.cost), g.calls, g.retried, g.unpriced, g.unpriced_in, g.unpriced_out, g.free]);
}

function cardsOf(lines: readonly Line[], things: Things, listed: number): [Spending["cards"], SpendingRest | null] {
  // A draft of a card not saved yet has no card: all of them are one line, "New card".
  const ofCards = lines.filter((line) => line.card_id !== null || (line.purpose === "card" && line.job_id !== null));
  const [dearest, rest] = cutAt(ranked(groupsOf(ofCards, (line) => line.card_id)), listed);
  return [dearest.map((g) => {
    const card = g.id === null ? undefined : things.characters.get(g.id);
    return [
      g.id, g.id === null ? null : card?.name ?? g.latest.card_name, card?.kind ?? g.latest.card_kind, rounded(g.cost), g.calls,
      g.unpriced, g.unpriced_in, g.unpriced_out, g.free === g.calls, g.id !== null && card === undefined,
    ];
  }), rest];
}

function conversationsOf(lines: readonly Line[], things: Things, listed: number): [Spending["conversations"], SpendingRest | null] {
  const own = lines.filter((line) => line.conversation_id !== null);
  const [dearest, rest] = cutAt(ranked(groupsOf(own, (line) => line.conversation_id!)), listed);
  return [dearest.map((g) => {
    const conversation = things.conversations.get(g.id);
    const card = conversation && things.characters.get(conversation.character_id);
    return [
      g.id, conversation?.title ?? g.latest.conversation_title, card?.name ?? g.latest.card_name, rounded(g.cost), g.calls,
      g.unpriced, g.unpriced_in, g.unpriced_out, g.free === g.calls, conversation === undefined,
    ];
  }), rest];
}

/** The bars of a period: the replies, and the rest. */
function barsOf(lines: readonly Line[], { step, buckets }: Period): Spending["series"]["points"] {
  const bars = buckets.map(([start]): [string, number, number] => [start, 0, 0]);
  for (const line of lines) {
    const bar = bars[Math.floor(daysBetween(buckets[0][0], line.day) / (step === "day" ? 1 : 7))];
    bar[isReply(line) ? 1 : 2] += spentOn(line);
  }
  return bars.map(([start, replies, other]) => [start, rounded(replies), rounded(other)]);
}

const within = ([first, last]: Days) => (line: Line) => line.day >= first && line.day <= last;
/** A call under way is not counted until it ends. */
const isOver = (line: Line) => line.outcome !== "running";

/** The sums of a period. The filter of one model narrows the uses, the characters and the
 *  conversations, and gives its own total; the total, the period before, the bars, the models and the
 *  free ones always count everything. */
export function summaryOf(lines: readonly Line[], things: Things, period: Period, model: string | null, listed = LISTED): Spending {
  const over = lines.filter(isOver);
  const counted = over.filter(within(period.covers));
  const all = sumOf(counted);
  const outside = sumOf(counted.filter((line) => !isReply(line)));
  // None for days that end before counting began: nothing of them was ever counted, and "nothing"
  // would not be true.
  const before = period.previous !== null && period.covers[0] > period.since.day ? sumOf(over.filter(within(period.previous))) : null;
  const own = model === null ? counted : counted.filter((line) => line.model_id === model);
  const named = (g: Group<string>) => {
    const today = things.models.get(g.id);
    return { name: today?.name ?? g.latest.model_name, service: today?.service_name ?? SERVICE, deleted: today === undefined };
  };
  const modelsOf = (some: Line[]) => groupsOf(some, (line) => line.model_id);
  const [cards, cards_rest] = cardsOf(own, things, listed);
  const [conversations, conversations_rest] = conversationsOf(own, things, listed);
  return {
    since: period.since.at, currency: ENERGY,
    total: rounded(all.cost),
    model_total: model === null ? null : rounded(sumOf(own).cost),
    previous: before && { cost: rounded(before.cost), unpriced_calls: before.unpriced },
    calls: all.calls,
    sources: {
      reported: spentBy(counted, (line) => line.cost_source === "reported"),
      computed_read: spentBy(counted, (line) => line.cost_source === "computed"),
      // Nobody types a price here.
      computed_typed: 0,
      estimated: spentBy(counted, (line) => line.cost_source === "computed" && line.tokens_source !== "server"),
    },
    outside_replies: { cost: rounded(outside.cost), calls: outside.calls, unpriced_calls: outside.unpriced, free_calls: outside.free },
    uses: usesOf(own),
    series: { step: period.step, points: barsOf(counted, period) },
    models: modelsOf(counted.filter((line) => !isFree(line)))
      .sort((a, b) => b.rank - a.rank || latestFirst(a, b) || byId(a.id, b.id))
      .map((g) => {
        const { name, service, deleted } = named(g);
        // No key of one's own here, and nobody else who bills a part of a call.
        return [g.id, name, service, rounded(g.cost), 0, null, g.calls, g.replies, g.tokens_in, g.tokens_out, g.unpriced, deleted];
      }),
    free: modelsOf(counted.filter(isFree))
      .sort((a, b) => b.tokens_in - a.tokens_in || latestFirst(a, b) || byId(a.id, b.id))
      .map((g) => {
        const { name, service } = named(g);
        return [g.id, name, "service", g.replies, g.tokens_in, service];
      }),
    cards, cards_rest, conversations, conversations_rest,
    unpriced: { calls: all.unpriced, tokens_in: all.unpriced_in, tokens_out: all.unpriced_out },
  };
}

/** Which calls a total is of: one model's, one character's or one conversation's, every call when none
 *  is named; and since when: ever, or the 30 days a page means, `today` and the 29 before. */
export type TotalAsked = { model?: string; card?: string; conversation?: string; days: 30 | "all"; today: string };

/** What one model, one character or one conversation cost, for the line on its own page. `free`: it was
 *  called, and never for money. */
export function totalOf(lines: readonly Line[], { model, card, conversation, days, today }: TotalAsked): SpentTotal {
  const first = days === 30 ? daysAfter(today, -29) : "";
  const sum = sumOf(lines.filter((line) => isOver(line) && line.day >= first
    && (model === undefined || line.model_id === model)
    && (card === undefined || line.card_id === card)
    && (conversation === undefined || line.conversation_id === conversation)));
  return { total: rounded(sum.cost), currency: ENERGY, calls: sum.calls, unpriced_calls: sum.unpriced, free: sum.calls > 0 && sum.free === sum.calls };
}
