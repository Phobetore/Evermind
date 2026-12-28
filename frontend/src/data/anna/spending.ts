/** Spending, as the interface asks for it, in Energy: sums read from what the keys of its days add up to
 *  (metaRules.ts), which a listing a month gives. Calls are read one by one only for what their sums cannot
 *  say: the last hundred replies of a model, the days where the first and the last tenth of a conversation's
 *  end, and the file. What this page has just
 *  ended is waited for a while before anything is read, or the calls made last would be missing from it. */
import type { SpendingDetail } from "@/types";
import type { DataSource } from "../contract";
import { DataError } from "../errors";
import type { Cut } from "../types";
import { isId, textField } from "./characters";
import { lengthWithin } from "./input";
import * as kv from "./kv";
import { cardsThere, detailFromMeta, goingFromMeta, growthFromMeta, leftOnAGuess, linesIn, repliesIn, sinceFromMeta, summaryFromMeta, totalFromMeta, underWay } from "./metaRules";
import { keys } from "./schema";
import { csvOf, dayOf, daysAfter, daysBefore, isDay, isMeasured, MEASURED_OVER, periodOf, type Things } from "./spendingRules";
import type { Line } from "./spendLines";
import * as store from "./spendStore";
import { holding, letGo, written } from "./spentHere";
import * as story from "./story";

type Source = NonNullable<DataSource["spending"]>;

const refused = (message: string) => new DataError(message, { kind: "bad_period", status: 422 });

/** The days a period may name: the server's. */
const [FIRST_DAY, LAST_DAY] = ["2000-01-01", "2100-12-31"];

function dayAsked(day: string | undefined): string | null {
  if (day === undefined) return null;
  if (!isDay(day)) throw refused("That day cannot be read.");
  if (day < FIRST_DAY || day > LAST_DAY) throw refused("That day is out of bounds.");
  return day;
}

function inOrder(first: string | null, last: string | null): void {
  if (first !== null && last !== null && first > last) throw refused("A period cannot end before it starts.");
}

/** The days a question is about: from the start when it says no first one, to today when it says no last. */
function daysAsked({ from, to }: { from?: string; to?: string }): [first: string | null, last: string] {
  const [first, last] = [dayAsked(from), dayAsked(to) ?? store.nowHere().day];
  inOrder(first, last);
  return [first, last];
}

/** The keys of some days (store.listPeriod), what is needed to read them, and since when calls are counted. */
async function keysOf(first: string | null, last: string) {
  const [days, clocks, from] = await Promise.all([store.listPeriod(first, last), store.clocks(), store.countedFrom()]);
  const metas = days.map(({ meta }) => meta);
  return { days, metas, clocks, oldest: from.day, since: sinceFromMeta(metas, from.at, store.nowHere().at, store.zoneHere()) };
}

const textOf = (value: unknown) => (typeof value === "string" ? value : "");

/** Each conversation there is, by its title of today and whose it is. */
const conversationsNow = async (): Promise<Things["conversations"]> =>
  new Map((await story.lines()).map(({ id, title, character_id }) => [id, { title: textOf(title), character_id }]));

/** What is there today: a card whose deletion has begun is not, nor are her conversations. */
async function thereNow(): Promise<{ cards: ReadonlySet<string>; conversations: Things["conversations"] }> {
  const [listed, conversations] = await Promise.all([kv.listKeys("char/"), conversationsNow()]);
  const cards = new Set(listed.filter(({ metadata }) => metadata.deleting !== true).map(({ key }) => key.slice("char/".length)));
  return { cards, conversations: new Map([...conversations].filter(([, { character_id }]) => cards.has(character_id))) };
}

/** How long before a card is first saved the assistant may have written its first draft: most often it is the
 *  same day. An older draft counts under her name in Spending, and is left out of what her own page says, which
 *  would otherwise list all there is for every card. */
const DRAFTED_DAYS = 31;

/** The first day a conversation, or a card, can have a call on: the one before it was made, as a device may
 *  be a day behind; or that of her oldest draft. Null when it is not there to say. */
async function firstDayOf(cut: "conversation" | "card", key: string): Promise<string | null> {
  if (!isId(key)) return null;
  const made = cut === "conversation" ? (await kv.listed(keys.story(key)))?.metadata.created_at
    : (await kv.readListed<{ created_at?: unknown }>(keys.character(key)))?.value.created_at;
  return Number.isNaN(Date.parse(textOf(made))) ? null : daysAfter(dayOf(textOf(made), store.zoneHere()), cut === "card" ? -DRAFTED_DAYS : -1);
}

/** Lines that hold the last hundred whole replies of a model whose cost is known, whenever they were written:
 *  its days are read from the latest back, those `listed` from the month of `first` on, then those of one
 *  month before another, until as many have come. `oldest`: the day of the first call kept. Where a month has
 *  no call, or past two years of them, all there is is listed at once: one call dated by a clock never set
 *  would have every month since looked in. */
async function lastReplies(model: string, listed: readonly store.DayKey[], first: string | null, oldest: string | null): Promise<Line[]> {
  const found: Line[] = [];
  const seen = new Set<string>();
  for (let [days, from, back] = [listed, first, 0]; ; back++) {
    const left = days.filter(({ key, meta }) => !seen.has(key) && repliesIn(meta, model) > 0).sort((a, b) => (a.meta.day > b.meta.day ? -1 : 1));
    // The latest keys that hold those missing, and the rest of the last one's day.
    let [missing, most] = [MEASURED_OVER - found.length, 0];
    while (most < left.length && (missing > 0 || left[most].meta.day === left[most - 1].meta.day)) missing -= repliesIn(left[most++].meta, model);
    const read = await store.readDays(left.slice(0, most));
    found.push(...read.flatMap(({ lines }) => Object.values(lines)).filter((line) => line.model_id === model && isMeasured(line)));
    for (const { key } of days) seen.add(key);
    const month = from && `${from.slice(0, 7)}-01`;
    if (found.length >= MEASURED_OVER || month === null || oldest === null || month <= oldest) return found;
    const before = daysAfter(month, -1);
    [days, from] = days.length && back < store.MONTHS_APART ? [await store.listPeriod(before, before), before] : [await store.listPeriod(null, ""), null];
  }
}

async function detailAsked(cut: Cut, key: string, first: string | null, last: string): Promise<SpendingDetail | null> {
  const start = first ?? (cut === "card" || cut === "conversation" ? await firstDayOf(cut, key) : null);
  // A model's last replies may be later than the period.
  const today = store.nowHere().day;
  const [{ days, metas, clocks, oldest, since }, { cards, conversations }] = await Promise.all([
    keysOf(start, cut === "model" && last < today ? today : last), thereNow(),
  ]);
  const alive = { characters: cardsThere(metas, cards), conversations };
  const period = periodOf(first, last, since);
  const opened = (besides = {}) => detailFromMeta(metas, alive, cut, key, period, clocks, undefined, besides);
  const found = opened();
  if (!found) return null;
  if (cut === "model") return opened({ replies: await lastReplies(key, days, start, oldest) });
  if (cut !== "conversation") return found;
  const on = async (day: string) => linesIn(await store.readDays(days.filter(({ meta }) => meta.day === day && meta.ids.includes(key))), clocks);
  return { ...found, growth: await growthFromMeta(metas, key, period, clocks, on) } as SpendingDetail;
}

export const spending: Source = {
  async summary(q, asking) {
    const [first, last] = daysAsked(q);
    return kv.asked(async () => {
      await written();
      const [{ metas, clocks, since }, { cards, conversations }] = await Promise.all([
        keysOf(first && daysBefore([first, last])[0], last), thereNow(),
      ]);
      return summaryFromMeta(metas, { characters: cardsThere(metas, cards), conversations }, periodOf(first, last, since), q.model ?? null, clocks);
    }, asking);
  },

  async detail({ cut, key, ...q }, asking) {
    const [first, last] = daysAsked(q);
    return kv.asked(async () => {
      await written();
      const found = await detailAsked(cut, key, first, last);
      if (!found) throw new DataError("Nothing of that line was found.", { kind: "not_found", resource: "spending", status: 404 });
      return found;
    }, asking);
  },

  async total({ model, card, conversation, days }) {
    if ([model, card, conversation].filter((named) => named !== undefined).length > 1) {
      throw refused("Name one AI, one character or one conversation, or none.");
    }
    const read = async (hearing?: Promise<unknown>) => {
      const { day: today } = store.nowHere();
      const first = days === 30 ? daysAfter(today, -29) : conversation !== undefined ? await firstDayOf("conversation", conversation)
        : card !== undefined ? await firstDayOf("card", card) : null;
      await hearing;
      // It may be tomorrow already where another device is.
      const [listed, clocks] = await Promise.all([store.listPeriod(first, daysAfter(today, 1)), store.clocks()]);
      const metas = listed.map(({ meta }) => meta);
      return { listed, metas, clocks, total: totalFromMeta(metas, { model, card, conversation, days, today }, clocks) };
    };
    if (conversation !== undefined && days === "all") {
      return holding(conversation, async () => {
        // What another page writes there from then on is how this one hears that it had a call for it: without
        // them, the total is said, and not held.
        const heard = Promise.all([keys.turn(conversation), keys.memory(conversation)].map((key) => kv.readListed(key)));
        const { listed, metas, clocks, total } = await read(heard.catch(() => letGo(conversation)));
        return { total, running: underWay(metas, conversation, clocks), guessed: leftOnAGuess(listed, conversation, clocks) };
      });
    }
    await written();
    return (await read()).total;
  },

  async exportCsv({ from, to }, sheet) {
    const [first, last] = [dayAsked(from), dayAsked(to)];
    inOrder(first, last);
    await written();
    const [listed, clocks] = await Promise.all([store.listPeriod(first, last ?? LAST_DAY), store.clocks()]);
    const days = listed.filter(({ meta }) => (first === null || meta.day >= first) && (last === null || meta.day <= last));
    const lines = linesIn(await store.readDays(days), clocks);
    const text = csvOf(lines, first, last, sheet ? { zone: store.zoneHere(), comma: sheet.decimal === "comma" } : null);
    return { blob: new Blob([text], { type: "text/csv; charset=utf-8" }), filename: `evermind-spending-${store.nowHere().day}.csv` };
  },

  async clear({ before, dryRun }) {
    const day = dayAsked(before);
    await written();
    if (dryRun) {
      const [listed, clocks] = await Promise.all([store.listPeriod(null, ""), store.clocks()]);
      return goingFromMeta(listed.map(({ meta }) => meta), day, clocks);
    }
    const deleted = await store.clear(day).finally(() => letGo());
    const { at } = await store.countedFrom().catch(() => ({ at: null }));
    return { deleted, since: sinceFromMeta([], at, store.nowHere().at, store.zoneHere()).at };
  },

  async forget(cut, key) {
    lengthWithin(textField(key), 1, 64);
    return { forgotten: await store.forget(cut, key, { conversations: cut === "card" ? await conversationsNow() : new Map() }) };
  },
};
