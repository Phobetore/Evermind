/** What the calls of a period add up to: the rules of the server's services/periods.py and
 *  repositories/calls.py, which the cases of backend/tests/cases/spending.json hold to the same
 *  answers. A server adds up its rows between two instants; here each line keeps the day it was made
 *  on, and a period is made of days. */
import { pyRound } from "@/engine/text";
import type {
  Kind, Per100, Spending, SpendingDetail, SpendingDetailOfCard, SpendingDetailOfConversation, SpendingDetailOfModel, SpendingDetailOfUse,
  SpendingModelLine, SpendingRest, SpendingUse, SpentTotal,
} from "@/types";
import type { Cut } from "../types";
import { NOTHING, Sum, sumUp, type Exact } from "./amounts";
import { serverMs } from "./clock";
import { ENERGY, RUNNING_AT_MOST_MS, type Line, type State } from "./spendLines";

/** Up to a month goes by day; beyond, a day would be too thin a bar on a phone. */
const DAYS_BY_DAY = 31;
/** A long list is cut to its dearest; the rest is one line. */
const LISTED = 50;
/** The characters of a model opened, the conversations of a character: the line opened stays small. */
const LISTED_IN_DETAIL = 12;
/** What a hundred replies cost is measured from 20 replies whose price is known, over the last 100. */
const MEASURED_FROM = 20;
export const MEASURED_OVER = 100;
/** The one service of this edition, where a server names the one its AI runs on. */
const SERVICE = "Anna";

const DAY_MS = 86_400_000;
// Days are counted on UTC's calendar, which has no day of 23 or 25 hours.
const utc = (day: string) => Date.parse(`${day}T00:00:00Z`);
/** Whether this is a day of the calendar, written YYYY-MM-DD. Some engines read the 30th of February as a day
 *  of March. */
export function isDay(text: string): boolean {
  const at = /^\d{4}-\d\d-\d\d$/.test(text) ? utc(text) : NaN;
  return !Number.isNaN(at) && new Date(at).toISOString().slice(0, 10) === text;
}
export const daysAfter = (day: string, days: number) => new Date(utc(day) + days * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (from: string, to: string) => (utc(to) - utc(from)) / DAY_MS;

/** A zone, and how far its clocks are from UTC through each day of UTC, in milliseconds; null for a
 *  day they change in. */
type Zone = { calendar: Intl.DateTimeFormat; apart: Map<number, number | null> };

const zones = new Map<string, Zone>();

/** A device can name its zone by a word no calendar takes, "Etc/Unknown" or nothing at all: the one its
 *  clock is set to then stands for it. */
function zoneOf(name: string): Zone {
  const kept = zones.get(name);
  if (kept) return kept;
  const made = (timeZone?: string) => new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  let calendar: Intl.DateTimeFormat;
  try {
    calendar = made(name);
  } catch {
    calendar = made();
  }
  const zone: Zone = { calendar, apart: new Map() };
  zones.set(name, zone);
  return zone;
}

/** How far a zone's clocks are from UTC at an instant, by its calendar. */
function apartAt({ calendar }: Zone, at: number): number {
  const said = Object.fromEntries(calendar.formatToParts(at).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(said.year, said.month - 1, said.day, said.hour, said.minute, said.second) - Math.floor(at / 1_000) * 1_000;
}

/** The same, found once for a whole day: a calendar takes some microseconds to say a time, and the file
 *  of a year of calls has a hundred thousand of them. Clocks as far from UTC at both ends of a day were
 *  so all through it: no zone changed them twice within two days in this century. */
function apart(zone: Zone, at: number): number {
  const day = Math.floor(at / DAY_MS);
  let kept = zone.apart.get(day);
  if (kept === undefined) {
    const begins = apartAt(zone, day * DAY_MS);
    kept = begins === apartAt(zone, (day + 1) * DAY_MS) ? begins : null;
    zone.apart.set(day, kept);
  }
  return kept ?? apartAt(zone, at);
}

/** 0 to 59 as a clock shows them. */
const TWO_DIGITS = Array.from({ length: 60 }, (_, n) => String(n).padStart(2, "0"));
const dayTexts = new Map<number, string>();

/** A day by its number since 1970, as YYYY-MM-DD, written once. */
function dayText(day: number): string {
  const kept = dayTexts.get(day) ?? new Date(day * DAY_MS).toISOString().slice(0, 10);
  dayTexts.set(day, kept);
  return kept;
}

/** The time it is in a zone at an instant, to the second, as YYYY-MM-DD HH:MM:SS, which a spreadsheet
 *  reads as a time in every language. */
function timeOf(instant: string, zone: string): string {
  const at = Date.parse(instant);
  const seconds = Math.floor((at + apart(zoneOf(zone), at)) / 1_000);
  const day = Math.floor(seconds / 86_400);
  const time = seconds - day * 86_400;
  return `${dayText(day)} ${TWO_DIGITS[Math.floor(time / 3_600)]}:${TWO_DIGITS[Math.floor(time / 60) % 60]}:${TWO_DIGITS[time % 60]}`;
}

/** The day it is in a zone at an instant, as YYYY-MM-DD. */
export const dayOf = (instant: string, zone: string): string => timeOf(instant, zone).slice(0, 10);

/** Since when calls are counted: the instant, and the day it was on this device. */
export type Since = { at: string; day: string };

/** When counting began as it was noted, or an older call still kept, even one still running; never
 *  later than now, for a clock set back. */
export function sinceOf(lines: readonly Pick<Line, "started_at">[], noted: string | null, now: string, zone: string): Since {
  const at = lines.reduce((oldest, line) => (line.started_at < oldest ? line.started_at : oldest), noted !== null && noted < now ? noted : now);
  return { at, day: dayOf(at, zone) };
}

/** Whole days, both ends counted. */
export type Days = [first: string, last: string];

/** As many days just before. */
export function daysBefore([first, last]: Days): Days {
  return [daysAfter(first, -daysBetween(first, last) - 1), daysAfter(first, -1)];
}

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
  return { covers: [from, last], days, previous: first === null ? null : daysBefore([from, last]), step, buckets, since };
}

/** What is there today, by id: a thing shows its name of today; one deleted, the name copied on its
 *  calls. */
export type Things = {
  characters: ReadonlyMap<string, { name: string; kind: Kind }>;
  conversations: ReadonlyMap<string, { title: string; character_id: string }>;
  /** `model`: what its service knows it by now, where that can be changed under the same id; null
   *  where the id is that name itself, as it is here. */
  models: ReadonlyMap<string, { name: string; service_name: string; model: string | null }>;
};

/** Some calls alike in all that a sum tells apart: one call, or those of a key added up together when
 *  it was written. Every sum is made of them, so that a period read from the keys' own sums is the one
 *  its lines would make. */
export type Tally = {
  day: string;
  use: SpendingUse; state: State;
  model_id: string; card_id: string | null; conversation_id: string | null;
  /** The writing of a card not saved yet. */
  draft: boolean;
  /** Whole replies whose cost is known. */
  measured: boolean;
  calls: number; retried: number; tokens_in: number; tokens_out: number; tokens_reasoning: number;
  /** What they cost, and of it what the host said and what was worked out from counts that are
   *  themselves estimated. */
  cost: Exact; reported: Exact; estimated: Exact;
  /** When the latest of them began, and the names copied then. */
  last: string;
  model_name: string | null; card_name: string | null; card_kind: Kind | null;
  conversation_title: string | null; conversation_card: string | null;
};

const spentOn = (line: Line): number => line.cost ?? 0;
const REPLIES: readonly SpendingUse[] = ["reply", "regenerate", "continue"];
const isReply = ({ use }: { use: SpendingUse }) => REPLIES.includes(use);
/** A memory pass and a condensation are both memory. */
const usedFor = (line: Line): SpendingUse => (line.purpose === "consolidation" ? "memory" : line.purpose);

function stateOf(line: Line): State {
  if (line.cost_source === "none") return line.outcome === "refused" ? "refused" : "unpriced";
  return spentOn(line) === 0 ? "free" : "paid";
}

/** One call, as the sums count it. */
export function tallyOf(line: Line): Tally {
  const cost: Exact = [spentOn(line), 0];
  return {
    day: line.day,
    use: usedFor(line), state: stateOf(line),
    model_id: line.model_id, card_id: line.card_id, conversation_id: line.conversation_id,
    draft: line.card_id === null && line.purpose === "card" && line.job_id !== null, measured: isMeasured(line),
    calls: 1, retried: line.attempt >= 1 ? 1 : 0, tokens_in: line.tokens_in, tokens_out: line.tokens_out,
    tokens_reasoning: line.tokens_reasoning ?? 0,
    cost, reported: line.cost_source === "reported" ? cost : NOTHING,
    estimated: line.cost_source === "computed" && line.tokens_source !== "server" ? cost : NOTHING,
    last: line.started_at,
    model_name: line.model_name, card_name: line.card_name, card_kind: line.card_kind,
    conversation_title: line.conversation_title, conversation_card: line.card_name,
  };
}

/** An amount to the millionth, as the server rounds it: one half way goes to the even digit. */
const rounded = (amount: number) => pyRound(amount, 6);

/** What some calls add up to. */
type Added = {
  cost: number; calls: number; replies: number; retried: number; free: number;
  unpriced: number; unpriced_in: number; unpriced_out: number; tokens_in: number; tokens_out: number; tokens_reasoning: number;
  /** The latest of them, whose copied names are the ones shown; null when there is none. */
  latest: Tally | null;
};

function sumOf(tallies: readonly Tally[]): Added {
  const cost = new Sum();
  const sum: Added = {
    cost: 0, calls: 0, replies: 0, retried: 0, free: 0, unpriced: 0, unpriced_in: 0, unpriced_out: 0,
    tokens_in: 0, tokens_out: 0, tokens_reasoning: 0, latest: null,
  };
  for (const tally of tallies) {
    cost.addExact(tally.cost);
    sum.calls += tally.calls;
    sum.retried += tally.retried;
    sum.tokens_in += tally.tokens_in;
    sum.tokens_out += tally.tokens_out;
    sum.tokens_reasoning += tally.tokens_reasoning;
    if (isReply(tally)) sum.replies += tally.calls;
    if (tally.state === "free") sum.free += tally.calls;
    if (tally.state === "unpriced") {
      sum.unpriced += tally.calls;
      sum.unpriced_in += tally.tokens_in;
      sum.unpriced_out += tally.tokens_out;
    }
    if (sum.latest === null || tally.last > sum.latest.last) sum.latest = tally;
  }
  return { ...sum, cost: cost.total };
}

/** The calls of one thing: its id, what they add up to, and the latest of them. */
type Group<K> = Added & { id: K; latest: Tally };

function groupsOf<K>(tallies: readonly Tally[], idOf: (tally: Tally) => K): Group<K>[] {
  const own = new Map<K, Tally[]>();
  for (const tally of tallies) {
    const id = idOf(tally);
    const kept = own.get(id);
    if (kept) kept.push(tally);
    else own.set(id, [tally]);
  }
  return [...own].map(([id, its]) => ({ ...sumOf(its), id }) as Group<K>);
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

const inTime = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byStart = (a: Line, b: Line) => inTime(a.started_at, b.started_at);
const latestFirst = (a: Group<unknown>, b: Group<unknown>) => inTime(b.latest.last, a.latest.last);

/** By what was spent, to the last bit, then by how often, then the latest first: the same order each
 *  time. */
const ranked = <K extends string | null>(groups: Group<K>[]): Group<K>[] =>
  groups.sort((a, b) => b.cost - a.cost || b.calls - a.calls || latestFirst(a, b) || byId(a.id, b.id));

/** Models by what was spent on each, then the latest first. */
const dearestFirst = (groups: Group<string>[]): Group<string>[] =>
  groups.sort((a, b) => b.cost - a.cost || latestFirst(a, b) || byId(a.id, b.id));

/** The name of a model, its service, and whether it is gone, by its latest call. */
function modelOf(latest: Tally, things: Things): { name: string | null; service: string; deleted: boolean } {
  const today = things.models.get(latest.model_id);
  return { name: today?.name ?? latest.model_name, service: today?.service_name ?? SERVICE, deleted: today === undefined };
}

/** A ranked list cut to its dearest, and the rest in one line. */
function cutAt<K>(groups: Group<K>[], listed: number): [Group<K>[], SpendingRest | null] {
  const rest = groups.slice(listed);
  const all = (of: (group: Group<K>) => number) => sumUp(rest.map(of));
  return [groups.slice(0, listed), rest.length
    ? [rest.length, rounded(all((g) => g.cost)), all((g) => g.calls), all((g) => g.unpriced)]
    : null];
}

function usesOf(tallies: readonly Tally[]): Spending["uses"] {
  return groupsOf(tallies, (tally) => tally.use)
    .sort((a, b) => b.cost - a.cost || b.calls - a.calls || byId(a.id, b.id))
    .map((g) => [g.id, rounded(g.cost), g.calls, g.retried, g.unpriced, g.unpriced_in, g.unpriced_out, g.free]);
}

function cardsOf(tallies: readonly Tally[], things: Things, listed: number): [Spending["cards"], SpendingRest | null] {
  // A draft of a card not saved yet has no card: all of them are one line, "New card".
  const ofCards = tallies.filter((tally) => tally.card_id !== null || tally.draft);
  const [dearest, rest] = cutAt(ranked(groupsOf(ofCards, (tally) => tally.card_id)), listed);
  return [dearest.map((g) => {
    const card = g.id === null ? undefined : things.characters.get(g.id);
    return [
      g.id, g.id === null ? null : card?.name ?? g.latest.card_name, card?.kind ?? g.latest.card_kind, rounded(g.cost), g.calls,
      g.unpriced, g.unpriced_in, g.unpriced_out, g.free === g.calls, g.id !== null && card === undefined,
    ];
  }), rest];
}

function conversationsOf(tallies: readonly Tally[], things: Things, listed: number): [Spending["conversations"], SpendingRest | null] {
  const own = tallies.filter((tally) => tally.conversation_id !== null);
  const [dearest, rest] = cutAt(ranked(groupsOf(own, (tally) => tally.conversation_id!)), listed);
  return [dearest.map((g) => {
    const conversation = things.conversations.get(g.id);
    const card = conversation && things.characters.get(conversation.character_id);
    return [
      g.id, conversation?.title ?? g.latest.conversation_title, card?.name ?? g.latest.conversation_card, rounded(g.cost), g.calls,
      g.unpriced, g.unpriced_in, g.unpriced_out, g.free === g.calls, conversation === undefined,
    ];
  }), rest];
}

const addedUp = (amounts: Exact[]): number => rounded(sumUp(amounts.flat()));
const less = ([amount, rest]: Exact): Exact => [-amount, -rest];

/** Where the money of some calls comes from: the host said it, or it was worked out at the price of its
 *  list. Nobody types a price here. */
const sourcesOf = (tallies: readonly Tally[]): Spending["sources"] => ({
  reported: addedUp(tallies.map((tally) => tally.reported)),
  computed_read: addedUp(tallies.flatMap((tally) => [tally.cost, less(tally.reported)])),
  computed_typed: 0,
  estimated: addedUp(tallies.map((tally) => tally.estimated)),
});

/** The bars of a period: the replies, the rest, and how many calls of both had no price. */
function barsOf(tallies: readonly Tally[], { step, buckets }: Period): Spending["series"]["points"] {
  const bars = buckets.map(() => ({ replies: new Sum(), other: new Sum(), unpriced: 0 }));
  for (const tally of tallies) {
    const bar = bars[Math.floor(daysBetween(buckets[0][0], tally.day) / (step === "day" ? 1 : 7))];
    (isReply(tally) ? bar.replies : bar.other).addExact(tally.cost);
    if (tally.state === "unpriced") bar.unpriced += tally.calls;
  }
  return bars.map(({ replies, other, unpriced }, n) => [buckets[n][0], rounded(replies.total), rounded(other.total), unpriced]);
}

const within = ([first, last]: Days) => ({ day }: { day: string }) => day >= first && day <= last;
/** A call under way is not counted until it ends. */
const isOver = (line: Line) => line.outcome !== "running";
const talliesOf = (lines: readonly Line[]): Tally[] => lines.filter(isOver).map(tallyOf);

/** The sums of a period. The filter of one model narrows the uses, the characters and the
 *  conversations, and gives its own total; the total, the period before, the bars, the models and the
 *  free ones always count everything. */
export const summaryOf = (lines: readonly Line[], things: Things, period: Period, model: string | null, listed = LISTED): Spending =>
  summaryOfTallies(talliesOf(lines), things, period, model, listed);

export function summaryOfTallies(over: readonly Tally[], things: Things, period: Period, model: string | null, listed = LISTED): Spending {
  const counted = over.filter(within(period.covers));
  const all = sumOf(counted);
  const outside = sumOf(counted.filter((tally) => !isReply(tally)));
  // None for days that end before counting began: nothing of them was ever counted, and "nothing"
  // would not be true.
  const before = period.previous !== null && period.covers[0] > period.since.day ? sumOf(over.filter(within(period.previous))) : null;
  const own = model === null ? counted : counted.filter((tally) => tally.model_id === model);
  const modelsOf = (some: Tally[]) => groupsOf(some, (tally) => tally.model_id);
  const [cards, cards_rest] = cardsOf(own, things, listed);
  const [conversations, conversations_rest] = conversationsOf(own, things, listed);
  return {
    since: period.since.at, currency: ENERGY,
    total: rounded(all.cost),
    model_total: model === null ? null : rounded(sumOf(own).cost),
    previous: before && { cost: rounded(before.cost), unpriced_calls: before.unpriced },
    calls: all.calls,
    sources: sourcesOf(counted),
    outside_replies: { cost: rounded(outside.cost), calls: outside.calls, unpriced_calls: outside.unpriced, free_calls: outside.free },
    uses: usesOf(own),
    series: { step: period.step, points: barsOf(counted, period) },
    models: dearestFirst(modelsOf(counted.filter((tally) => tally.state !== "free"))).map((g) => {
      const { name, service, deleted } = modelOf(g.latest, things);
      // No key of one's own here, and nobody else who bills a part of a call.
      return [g.id, name, service, rounded(g.cost), 0, null, g.calls, g.replies, g.tokens_in, g.tokens_out, g.unpriced, deleted];
    }),
    free: modelsOf(counted.filter((tally) => tally.state === "free"))
      .sort((a, b) => b.tokens_in - a.tokens_in || latestFirst(a, b) || byId(a.id, b.id))
      .map((g) => {
        const { name, service } = modelOf(g.latest, things);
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
export const totalOf = (lines: readonly Line[], asked: TotalAsked): SpentTotal => totalOfTallies(talliesOf(lines), asked);

export function totalOfTallies(over: readonly Tally[], { model, card, conversation, days, today }: TotalAsked): SpentTotal {
  const first = days === 30 ? daysAfter(today, -29) : "";
  const sum = sumOf(over.filter((tally) => tally.day >= first
    && (model === undefined || tally.model_id === model)
    && (card === undefined || tally.card_id === card)
    && (conversation === undefined || tally.conversation_id === conversation)));
  return { total: rounded(sum.cost), currency: ENERGY, calls: sum.calls, unpriced_calls: sum.unpriced, free: sum.calls > 0 && sum.free === sum.calls };
}

/** A total with one of its calls more, which has just ended: a page that said it goes on saying it true with
 *  none of them read again. */
export function addLine(total: SpentTotal, line: Line): SpentTotal {
  const state = stateOf(line);
  return {
    ...total, total: rounded(total.total + spentOn(line)), calls: total.calls + 1,
    unpriced_calls: total.unpriced_calls + (state === "unpriced" ? 1 : 0), free: state === "free" && (total.free || total.calls === 0),
  };
}

/** The uses of a detail, which says what had no price by its count alone. */
const usesInDetail = (tallies: readonly Tally[]): SpendingDetailOfModel["uses"] =>
  usesOf(tallies).map(([use, cost, calls, retried, unpriced, , , free]) => [use, cost, calls, retried, unpriced, free]);

/** The models that served some calls, the dearest first. */
const modelsIn = (tallies: readonly Tally[], things: Things): SpendingModelLine[] =>
  dearestFirst(groupsOf(tallies, (tally) => tally.model_id))
    .map((g) => [g.id, modelOf(g.latest, things).name, rounded(g.cost), g.calls, g.unpriced, g.free === g.calls]);

/** A whole reply whose cost is known. */
export const isMeasured = (line: Line) => isReply({ use: usedFor(line) }) && line.outcome === "whole" && line.cost_source !== "none";
/** What some calls cost, each counted once. */
const costOfAll = (lines: readonly Line[]) => sumUp(lines.map(spentOn));

/** What a model's last 100 whole replies cost, made a hundred, from 20 of them, whenever they were
 *  written; null for a model that is gone. One written under an id the model no longer goes by was
 *  another model's. */
function per100Of(lines: readonly Line[], key: string, things: Things): Per100 | null {
  const today = things.models.get(key);
  if (today === undefined) return null;
  const replies = lines
    .filter((line) => line.model_id === key && isMeasured(line) && (today.model === null || line.model_asked === today.model))
    .sort((a, b) => byStart(b, a)).slice(0, MEASURED_OVER);
  if (replies.length < MEASURED_FROM) return null;
  return { cost: rounded((costOfAll(replies) * 100) / replies.length), n: replies.length, typed: false };
}

function detailOfModel(replies: readonly Line[], own: Tally[], things: Things, key: string, listed: number): SpendingDetailOfModel {
  const sum = sumOf(own);
  const [cards, cards_rest] = cardsOf(own, things, listed);
  const { name, service, deleted } = modelOf(sum.latest!, things);
  return {
    name, service_name: service, deleted,
    // Nobody types a price here, has a key of one's own, or is told what a cache gave.
    priceable: false, cost_upstream: 0, upstream: null, at_most: false,
    per100: per100Of(replies, key, things),
    cost: rounded(sum.cost), calls: sum.calls, unpriced_calls: sum.unpriced,
    tokens: { in: sum.tokens_in, out: sum.tokens_out, cached: 0, reasoning: sum.tokens_reasoning },
    sources: sourcesOf(own),
    uses: usesInDetail(own),
    cards: cards.map(([id, card, kind, cost, calls, unpriced, , , free, gone]) => [id, card, kind, cost, calls, unpriced, free, gone]),
    cards_rest,
  };
}

function detailOfCard(own: Tally[], things: Things, key: string, listed: number): SpendingDetailOfCard {
  const sum = sumOf(own);
  const card = things.characters.get(key);
  const [conversations, conversations_rest] = conversationsOf(own, things, listed);
  return {
    name: key === "" ? null : card?.name ?? sum.latest!.card_name, kind: card?.kind ?? sum.latest!.card_kind,
    deleted: key !== "" && card === undefined,
    cost: rounded(sum.cost), calls: sum.calls, unpriced_calls: sum.unpriced,
    models: modelsIn(own, things),
    conversations: conversations.map(([id, title, , cost, calls, unpriced, , , free, gone]) => [id, title, cost, calls, unpriced, free, gone]),
    conversations_rest,
  };
}

export type Growth = SpendingDetailOfConversation["growth"];

/** A reply of a story that its growth is told by: whole, and paid for. */
const isPaidReply = (call: Pick<Tally, "measured" | "state">) => call.measured && call.state === "paid";
/** How many replies are in the first tenth of a story, and in the last, from 10 of them. A tenth that does
 *  not come out even takes one more at the start and none at the end, as SQLite cuts them. */
const tenthsOf = (replies: number): [first: number, last: number] | null =>
  replies < 10 ? null : [Math.ceil(replies / 10), Math.floor(replies / 10)];

/** What a reply cost in the first tenth of a story and in the last. */
function growthOf(own: readonly Line[]): Growth {
  const replies = own.filter((line) => isPaidReply(tallyOf(line))).sort(byStart);
  const tenths = tenthsOf(replies.length);
  if (!tenths) return null;
  const mean = (some: Line[]) => rounded(costOfAll(some) / some.length);
  return { first: mean(replies.slice(0, tenths[0])), last: mean(replies.slice(-tenths[1])) };
}

/** The same from the sums of the days of a conversation: a day wholly in a tenth counts by them, and only the
 *  one where a tenth ends is read, so two at most. `read`: the lines of a day. The replies of a day come
 *  before those of the next. */
export async function growthOfDays(
  over: readonly Tally[], conversation: string, period: Period, read: (day: string) => Promise<readonly Line[]>,
): Promise<Growth> {
  const isOfIt = (call: Tally) => call.conversation_id === conversation && isPaidReply(call);
  const days = new Map<string, { day: string; calls: number; costs: number[] }>();
  for (const tally of over.filter((call) => within(period.covers)(call) && isOfIt(call))) {
    const its = days.get(tally.day) ?? { day: tally.day, calls: 0, costs: [] };
    days.set(tally.day, { ...its, calls: its.calls + tally.calls, costs: [...its.costs, ...tally.cost] });
  }
  const inOrder = [...days.values()].sort((a, b) => inTime(a.day, b.day));
  const tenths = tenthsOf(inOrder.reduce((all, { calls }) => all + calls, 0));
  if (!tenths) return null;
  const opened = new Map<string, number[]>();
  const costsOf = async (day: string): Promise<number[]> => {
    const costs = opened.get(day) ?? (await read(day)).filter((line) => isOfIt(tallyOf(line))).sort(byStart).map(spentOn);
    opened.set(day, costs);
    return costs;
  };
  const mean = async (most: number, from: typeof inOrder, some: (costs: number[], left: number) => number[]) => {
    const costs: number[] = [];
    let left = most;
    for (const day of from) {
      if (left === 0) break;
      costs.push(...(day.calls <= left ? day.costs : some(await costsOf(day.day), left)));
      left -= Math.min(left, day.calls);
    }
    return rounded(sumUp(costs) / most);
  };
  return {
    first: await mean(tenths[0], inOrder, (costs, left) => costs.slice(0, left)),
    last: await mean(tenths[1], [...inOrder].reverse(), (costs, left) => costs.slice(-left)),
  };
}

function detailOfConversation(own: Tally[], things: Things, key: string, growth: Growth): SpendingDetailOfConversation {
  const sum = sumOf(own);
  const conversation = things.conversations.get(key);
  return {
    title: conversation?.title ?? sum.latest!.conversation_title,
    card_name: (conversation && things.characters.get(conversation.character_id)?.name) ?? sum.latest!.conversation_card,
    deleted: conversation === undefined,
    cost: rounded(sum.cost), calls: sum.calls, unpriced_calls: sum.unpriced,
    models: modelsIn(own, things), uses: usesInDetail(own), growth,
  };
}

function detailOfUse(own: Tally[], things: Things): SpendingDetailOfUse {
  const [[use, cost, calls, retried, unpriced_calls, unpriced_tokens_in, unpriced_tokens_out]] = usesOf(own);
  return { use, cost, calls, retried, unpriced_calls, unpriced_tokens_in, unpriced_tokens_out, models: modelsIn(own, things) };
}

/** One line of the page opened, which the calls of the period do not have to be read one by one for; null
 *  when it has none there. `key` is the id of what it is a line of; for a card, "" is the line of the drafts of
 *  cards not saved yet. And what no sum says: `replies`, for a model, lines that hold its last hundred whole
 *  replies, whenever they were written; `growth`, for a conversation. */
export function detailOfTallies(
  over: readonly Tally[], things: Things, cut: Cut, key: string, period: Period, listed = LISTED_IN_DETAIL,
  { replies = [], growth = null }: { replies?: readonly Line[]; growth?: Growth } = {},
): SpendingDetail | null {
  const isOf: Record<Cut, (tally: Tally) => boolean> = {
    model: (tally) => tally.model_id === key, use: (tally) => tally.use === key, conversation: (tally) => tally.conversation_id === key,
    card: (tally) => (key === "" ? tally.draft : tally.card_id === key),
  };
  const own = over.filter((tally) => within(period.covers)(tally) && isOf[cut](tally));
  if (own.length === 0) return null;
  switch (cut) {
    case "model": return detailOfModel(replies, own, things, key, listed);
    case "card": return detailOfCard(own, things, key, listed);
    case "conversation": return detailOfConversation(own, things, key, growth);
    case "use": return detailOfUse(own, things);
  }
}

/** The same, from every line. */
export function detailOf(
  lines: readonly Line[], things: Things, cut: Cut, key: string, period: Period, listed = LISTED_IN_DETAIL,
): SpendingDetail | null {
  const its = cut === "conversation" ? lines.filter((line) => within(period.covers)(line) && line.conversation_id === key) : [];
  return detailOfTallies(talliesOf(lines), things, cut, key, period, listed, { replies: lines, growth: growthOf(its) });
}

/** The columns of the file: those of the server's, in its order, so that a program that reads one
 *  reads the other. This edition has no word for some, left empty. */
const COLUMNS = [
  "id", "started_at", "ended_at", "purpose", "attempt", "outcome", "status", "conversation_id", "conversation_title", "card_id",
  "card_name", "card_kind", "job_id", "message_id", "variant", "model_id", "model_name", "service_id", "service_name", "family",
  "local", "loopback", "model_asked", "model_served", "upstream", "generation_id", "tokens_in", "tokens_out", "tokens_cached",
  "tokens_cache_write", "tokens_reasoning", "tokens_source", "price_in", "price_out", "price_cache_read", "price_cache_write",
  "price_source", "cost", "cost_upstream", "cost_source", "currency", "reconciled_at",
] as const;
const INSTANTS: readonly string[] = ["started_at", "ended_at"];
const AMOUNTS: readonly string[] = ["price_in", "price_out", "cost"];
/** Whether a spreadsheet would run a cell as a formula: one led by one of these signs, or by any
 *  control character, which a sheet may drop before it reads the cell. */
const wouldRun = (cell: string) => /^[=+\-@]/.test(cell) || cell.charCodeAt(0) < 0x20 || cell.charCodeAt(0) === 0x7f;

/** The file as a spreadsheet on the device opens it: the byte order mark first, so that it reads
 *  UTF-8 as such; the device's decimal mark, and the separator a sheet of that mark expects (a comma
 *  beside a point, a semicolon beside a comma); the times of the device's zone. */
export type Sheet = { zone: string; comma: boolean };

/** An amount, never negative, as Python writes a float in decimals: the shortest digits that read back
 *  as the same number, with no exponent, which a sheet may not read as an amount; a whole one keeps
 *  its ".0", up to the size past which Python has none. */
function inDecimals(amount: number): string {
  const [digits, exponent] = String(amount).split("e");
  if (exponent === undefined) return digits.includes(".") || amount >= 1e16 ? digits : `${digits}.0`;
  const [whole, fraction = ""] = digits.split(".");
  const places = Number(exponent);
  return places < 0 ? `0.${"0".repeat(-places - 1)}${whole}${fraction}` : whole + fraction.padEnd(places, "0");
}

function cellOf(line: Line, column: (typeof COLUMNS)[number], sheet: Sheet | null): string {
  switch (column) {
    // A whole call that ran into its ceiling is a reply cut short, not a whole one.
    case "outcome": return line.outcome === "whole" && line.cut ? "cut" : line.outcome;
    case "service_name": return SERVICE;
    // No model here is at home.
    case "local": case "loopback": return "0";
  }
  const value = (line as Partial<Record<string, unknown>>)[column] ?? null;
  if (value === null) return "";
  if (sheet && INSTANTS.includes(column)) return timeOf(value as string, sheet.zone);
  if (AMOUNTS.includes(column)) {
    const said = inDecimals(value as number);
    return sheet?.comma ? said.replace(".", ",") : said;
  }
  return typeof value === "string" && wouldRun(value) ? `'${value}` : String(value);
}

/** A row of the file. A cell that holds the separator, a quote or the end of a line is in quotes. */
const rowOf = (cells: readonly string[], separator: string) =>
  `${cells.map((cell) => (cell.includes(separator) || /["\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell)).join(separator)}\r\n`;

/** Every call that ended, from one day to another (null: no end on that side), the oldest first, as a
 *  CSV file. Without `sheet`, the form a program reads: instants in UTC as they are kept, decimal
 *  points, commas between. */
export function csvOf(lines: readonly Line[], first: string | null, last: string | null, sheet: Sheet | null = null): string {
  const separator = sheet?.comma ? ";" : ",";
  const rows = lines
    .filter((line) => isOver(line) && (first === null || line.day >= first) && (last === null || line.day <= last))
    .sort((a, b) => byStart(a, b) || byId(a.id, b.id));
  return (sheet ? "\ufeff" : "") + rowOf(COLUMNS, separator)
    + rows.map((line) => rowOf(COLUMNS.map((column) => cellOf(line, column, sheet)), separator)).join("");
}

/** What a clear takes of some calls, those made before the day `before` or all of them, and those it
 *  leaves: a call under way stays, its end is still to come. */
export function clearOf(
  lines: readonly Line[], before: string | null,
): { gone: { calls: number; first: string | null; last: string | null }; kept: Line[] } {
  const goes = (line: Line) => isOver(line) && (before === null || line.day < before);
  const gone = lines.filter(goes).sort(byStart);
  return {
    gone: { calls: gone.length, first: gone[0]?.started_at ?? null, last: gone.at(-1)?.started_at ?? null },
    kept: lines.filter((line) => !goes(line)),
  };
}

/** The lines, those that `which` names saying `said`, and how many they are. */
const rewritten = (lines: readonly Line[], which: (line: Line) => boolean, said: Partial<Line>): { changed: number; lines: Line[] } =>
  ({ changed: lines.filter(which).length, lines: lines.map((line) => (which(line) ? { ...line, ...said } : line)) });

/** The money stays, the name copied goes. A character's goes with the titles of the conversations that
 *  are hers today. A call under way forgets it too. */
export const forgetOf = (lines: readonly Line[], things: Pick<Things, "conversations">, cut: "conversation" | "card", key: string) =>
  cut === "conversation"
    ? rewritten(lines, (line) => line.conversation_id === key, { conversation_title: null })
    : rewritten(lines, (line) => line.card_id === key || (line.conversation_id !== null && things.conversations.get(line.conversation_id)?.character_id === key),
      { card_name: null, conversation_title: null });

/** The drafts of a card not saved yet, now that it is: what writing it cost counts under its name. A
 *  line that already names a card keeps it. */
export const claimOf = (lines: readonly Line[], job_ids: readonly string[], card_id: string, name: string, kind: Kind) =>
  rewritten(lines, (line) => line.card_id === null && line.job_id !== null && job_ids.includes(line.job_id), { card_id, card_name: name, card_kind: kind });

/** Whether a call still running has been so for longer than any lasts: its page closed before its end.
 *
 *  Both clocks in milliseconds. Its age is told by the host's time when it began, and by the device's
 *  clock, which may have been set since, only when that was not told. While the host's time now is not
 *  known, null, it is not called old on a guess. */
export function isLeft({ started_at, server_at }: Pick<Line, "started_at" | "server_at">, serverNow: number | null, deviceNow: number): boolean {
  const began = serverMs(server_at);
  const age = began === null ? deviceNow - Date.parse(started_at) : serverNow === null ? 0 : serverNow - began;
  return age >= RUNNING_AT_MOST_MS;
}

/** A line left running, read as a server writes at its start one left by a process that was killed:
 *  stopped, its prompt as it was estimated then and at the price copied then, and nothing known of what
 *  came. When it ended is not known: its start stands for it. Whatever adds the lines up, opens, exports
 *  or clears them reads them so; what is written back is the line as it was kept. */
export function staleOf(line: Line, serverNow: number | null, deviceNow: number): Line {
  if (line.outcome !== "running" || !isLeft(line, serverNow, deviceNow)) return line;
  const cost = line.price_source === null || line.price_in === null ? null : (line.tokens_in * line.price_in) / 1e6;
  return {
    ...line, outcome: "stopped", ended_at: line.started_at, tokens_out: 0, tokens_source: "estimated",
    cost, cost_source: cost === null ? "none" : "computed",
  };
}
