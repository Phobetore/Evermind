/** Spending read from what the keys of its days add up to (DayMeta), which a listing gives with no value
 *  read. The sums are those of spendingRules.ts, made of the same tallies: a period read from the keys
 *  is the one all their lines would make. */
import type { Spending, SpendingDetailOfCard, SpendingDetailOfModel, SpendingDetailOfUse, SpentTotal } from "@/types";
import type { Exact } from "./amounts";
import {
  detailOfTallies, isLeft, isReply, sinceOf, staleOf, summaryOfTallies, tallyOf, totalOfTallies,
  type Period, type Since, type Tally, type Things, type TotalAsked,
} from "./spendingRules";
import { DRAFTS, ENERGY, STATES, USES, type DayMeta, type DayRoot, type GroupOfCalls, type Line, type RunningCall } from "./spendLines";

/** The host's time and this device's, in milliseconds, told once for one reading of Spending. The host's
 *  is null when it could not be: no line it dated is then called old. */
export type Clocks = { server: number | null; device: number };

/** The calls ended under one of these keys with their beginning found nowhere. A copy of one that is
 *  still running under another key was written late, after that end: it counts nowhere. */
export const endedOf = (keys: readonly Pick<DayMeta, "taken">[]): ReadonlySet<string> => new Set(keys.flatMap(({ taken }) => taken));

type Named = Pick<Tally, "model_id" | "model_name" | "card_id" | "card_name" | "card_kind" | "conversation_id" | "conversation_title" | "conversation_card">;

/** The ids and the names copied behind the places of a group, or of a running call. */
function namesIn({ ids, names }: DayMeta): (model: number, card: number, conversation: number, draft: number) => Named {
  const copied = new Map(names.map(([id, ...said]) => [id, said]));
  const of = (place: number) => copied.get(place) ?? [null, null];
  return (model, card, conversation, draft) => ({
    model_id: ids[model], model_name: of(model)[0],
    card_id: ids[card] ?? null, card_name: of(card)[0],
    card_kind: (draft ? DRAFTS[draft] : of(card)[1]) as Named["card_kind"],
    conversation_id: ids[conversation] ?? null, conversation_title: of(conversation)[0], conversation_card: of(conversation)[1],
  });
}

function tallyOfGroup(day: string, named: ReturnType<typeof namesIn>, group: GroupOfCalls): Tally {
  const [state, use, model, card, conversation, draft, calls, retried, tokens_in, tokens_out, tokens_reasoning, cost, reported, estimated, last, rests = [0, 0, 0]] = group;
  const exact = (sum: number, n: 0 | 1 | 2): Exact => [sum, rests[n]];
  return {
    day, use: USES[use], state: STATES[state], ...named(model, card, conversation, draft), draft: draft > 0,
    calls, retried, tokens_in, tokens_out, tokens_reasoning, cost: exact(cost, 0), reported: exact(reported, 1), estimated: exact(estimated, 2), last,
  };
}

/** A running call as the line it was written from, in all that reading it as stopped takes. */
function lineOfRunning(day: string, named: ReturnType<typeof namesIn>, call: RunningCall): Line {
  const [id, started_at, server_at, tokens_in, price_in, use, model, card, conversation, draft, retried] = call;
  const { conversation_card, ...names } = named(model, card, conversation, draft);
  return {
    ...names, card_name: names.card_name ?? conversation_card,
    id, started_at, server_at, ended_at: null, day, purpose: USES[use], attempt: retried, outcome: "running",
    job_id: draft ? "" : null, message_id: null, variant: null, model_asked: names.model_id, model_served: null,
    tokens_in, tokens_out: 0, tokens_reasoning: null, tokens_source: "estimated",
    price_in, price_out: null, price_source: price_in === null ? null : "read", cost: null, cost_source: "none",
    currency: ENERGY, cut: false, usage_raw: null,
  };
}

/** Every call these keys count: those they added up, and each one left running that is old by now. */
export function talliesIn(metas: readonly DayMeta[], clocks: Clocks): Tally[] {
  const ended = endedOf(metas);
  return metas.flatMap((meta) => {
    const named = namesIn(meta);
    const old = meta.running
      .filter(([id]) => !ended.has(id))
      .map((call) => staleOf(lineOfRunning(meta.day, named, call), clocks.server, clocks.device))
      .filter((line) => line.outcome !== "running");
    return [...meta.g.map((group) => tallyOfGroup(meta.day, named, group)), ...old.map(tallyOf)];
  });
}

/** Every line of these keys as a reader counts it: what the calls have to be read one by one for. */
export function linesIn(roots: readonly DayRoot[], clocks: Clocks): Line[] {
  const ended = endedOf(roots);
  return roots.flatMap(({ lines }) => Object.values(lines))
    .filter((line) => line.outcome !== "running" || !ended.has(line.id))
    .map((line) => staleOf(line, clocks.server, clocks.device));
}

/** The names the latest call of each thing copied, by its id. */
function latestNamed(metas: readonly DayMeta[], idOf: (named: Named) => string | null): Map<string, Named> {
  const latest = new Map<string, { at: string; names: Named }>();
  for (const meta of metas) {
    const named = namesIn(meta);
    for (const [at, names] of [
      ...meta.g.map((g) => [g[14], named(g[2], g[3], g[4], 0)] as const), ...meta.running.map((r) => [r[1], named(r[6], r[7], r[8], 0)] as const),
    ]) {
      const id = idOf(names);
      const known = id === null ? undefined : latest.get(id);
      if (id !== null && (!known || at > known.at)) latest.set(id, { at, names });
    }
  }
  return new Map([...latest].map(([id, { names }]) => [id, names]));
}

/** The models that served the calls of these keys, as what is there today: none is ever deleted here,
 *  where nobody has a list of their own. Each has the name its latest call copied, or its own id when
 *  the host's list gave it none. */
export const modelsServed = (metas: readonly DayMeta[]): Things["models"] =>
  new Map([...latestNamed(metas, ({ model_id }) => model_id)].map(([id, { model_name }]) => [id, { name: model_name ?? id, service_name: "Anna", model: null }]));

/** The cards these keys name that are `there` today, each by what its latest call copied: a listing of the
 *  cards does not say how they are called, and none is read for it. */
export const cardsThere = (metas: readonly DayMeta[], there: ReadonlySet<string>): Things["characters"] =>
  new Map([...latestNamed(metas, ({ card_id }) => card_id)].filter(([id]) => there.has(id))
    .map(([id, { card_name, card_kind }]) => [id, { name: card_name ?? "", kind: card_kind ?? "character" }]));

/** When counting began, as it was noted, or an older call still kept; its day is never after the day of a
 *  call, which may have been made where it was still the day before. */
export function sinceFromMeta(metas: readonly DayMeta[], noted: string | null, now: string, zone: string): Since {
  const since = sinceOf(metas.flatMap(({ oldest }) => (oldest === null ? [] : [{ started_at: oldest }])), noted, now, zone);
  return { ...since, day: metas.reduce((least, { day, oldest }) => (oldest !== null && day < least ? day : least), since.day) };
}

/** Whether these keys have a call of a model, or of a conversation. */
export const isNamed = ({ ids, g, running }: DayMeta, what: "model" | "conversation", id: string): boolean =>
  g.some((group) => ids[group[what === "model" ? 2 : 4]] === id) || running.some((call) => ids[call[what === "model" ? 6 : 8]] === id);

/** The most whole replies of a model whose cost is known that a key can hold: those cut short and those that
 *  failed are added up with them. */
export const repliesIn = ({ ids, g }: DayMeta, model: string): number => g.reduce((all, group) =>
  (ids[group[2]] === model && isReply({ use: USES[group[1]] }) && ["paid", "free"].includes(STATES[group[0]]) ? all + group[6] : all), 0);

/** The calls of a conversation these keys have under way, and those left so for too long, which a total counts as
 *  stopped. */
export function underWay(metas: readonly DayMeta[], conversation: string, clocks: Clocks): { running: string[]; left: string[] } {
  const ended = endedOf(metas);
  const its = metas.flatMap(({ ids, running }) => running.filter((call) => ids[call[8]] === conversation && !ended.has(call[0])));
  const [running, left] = [false, true].map((old) =>
    its.filter(([, started_at, server_at]) => isLeft({ started_at, server_at }, clocks.server, clocks.device) === old).map(([id]) => id));
  return { running, left };
}

/** What a clear would take: the calls made before the day `before`, or all of them, as clearOf counts them. */
export function goingFromMeta(metas: readonly DayMeta[], before: string | null, clocks: Clocks): { calls: number; first: string | null; last: string | null } {
  const ended = endedOf(metas);
  const going = metas.filter(({ day }) => before === null || day < before);
  const left = going.flatMap(({ running }) => running)
    .filter(([id, started_at, server_at]) => !ended.has(id) && isLeft({ started_at, server_at }, clocks.server, clocks.device));
  const began = [...going.flatMap(({ first, last }) => [first, last]), ...left.map(([, started_at]) => started_at)].filter((at) => at !== null).sort();
  return { calls: going.reduce((all, { g }) => g.reduce((some, group) => some + group[6], all), left.length), first: began[0] ?? null, last: began.at(-1) ?? null };
}

/** What exists today besides the models, which the keys themselves say. */
export type Alive = Omit<Things, "models">;

/** `metas`: the keys of every month the period and the one before it touch. */
export const summaryFromMeta = (
  metas: readonly DayMeta[], alive: Alive, period: Period, model: string | null, clocks: Clocks, listed?: number,
): Spending => summaryOfTallies(talliesIn(metas, clocks), { ...alive, models: modelsServed(metas) }, period, model, listed);

export const totalFromMeta = (metas: readonly DayMeta[], asked: TotalAsked, clocks: Clocks): SpentTotal =>
  totalOfTallies(talliesIn(metas, clocks), asked);

/** A model, a character or a use opened. A conversation is opened from its lines (detailOf). `replies`: for
 *  a model, lines that hold its last hundred whole replies. */
export const detailFromMeta = (
  metas: readonly DayMeta[], alive: Alive, cut: "model" | "card" | "use", key: string, period: Period, clocks: Clocks,
  listed?: number, replies?: readonly Line[],
): SpendingDetailOfModel | SpendingDetailOfCard | SpendingDetailOfUse | null =>
  detailOfTallies(talliesIn(metas, clocks), { ...alive, models: modelsServed(metas) }, cut, key, period, listed, replies);
