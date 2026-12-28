/** What this edition keeps of each call to a model: one line, as the server keeps one row of its
 *  table `calls`, by the same names. What a line says is settled by callRules.ts, what lines add up
 *  to by spendingRules.ts, and where they are kept by spendStore.ts. */
import { sliceCodePoints } from "@/engine/text";
import type { Kind, SpendingUse } from "@/types";
import type { Outcome } from "./callRules";
import { sizeOf } from "./kv";

/** The unit of every amount here, where a server has its currency: never a code of one. */
export const ENERGY = "energy";

export type Purpose = "reply" | "regenerate" | "continue" | "pen" | "memory" | "consolidation" | "card";

export type Line = {
  /** The run's own id for a turn; drawn before the call for any other. */
  id: string;
  /** UTC to the millisecond, ending in "+00:00" as a server's rows do, never in "Z": they sort alike. */
  started_at: string;
  /** The host's time as the call began, or null when it could not be told. It alone says how old a
   *  line still running is: a device's clock can be hours off. Never exported. */
  server_at: string | null;
  ended_at: string | null;
  /** YYYY-MM-DD: the day it was on this device as the call began. */
  day: string;
  purpose: Purpose; attempt: number; outcome: Outcome;
  conversation_id: string | null; conversation_title: string | null;
  card_id: string | null; card_name: string | null; card_kind: Kind | null;
  /** The card being written by the assistant; null anywhere else. */
  job_id: string | null;
  message_id: string | null; variant: number | null;
  /** The model served once the host has said it, the one asked for until then; and the name the
   *  host's list gave it. */
  model_id: string; model_name: string | null;
  model_asked: string; model_served: string | null;
  tokens_in: number; tokens_out: number; tokens_reasoning: number | null;
  tokens_source: "server" | "estimated" | "mixed";
  /** Energy a million tokens. Nobody types a price here: it is the one of the host's list, or none. */
  price_in: number | null; price_out: number | null; price_source: "read" | null;
  cost: number | null; cost_source: "reported" | "computed" | "none";
  currency: typeof ENERGY;
  /** It ran into its ceiling: a whole answer is then one cut short. */
  cut: boolean;
  /** What the host said of the call, as it came, when it fits in USAGE_RAW_MAX. Never exported. */
  usage_raw: Record<string, unknown> | null;
};

/** The calls one page made on one day, under a key that page alone creates: no write of the store is
 *  refused because a key is already there, so that two pages creating the same one would lose the
 *  lines of the first. `taken`: the lines ended here whose beginning was found nowhere; a line still
 *  running under another key with one of those ids counts nowhere. */
export type DayRoot = { day: string; w: string; lines: Record<string, Line>; taken: string[] };

/** What a host says of a call takes a few hundred bytes. */
export const USAGE_RAW_MAX = 512;
/** The most characters a line copies of a name: a title can be pages long, and a list shows one line. */
export const NAME_MAX = 120;
/** The most a line may weigh: past it, what the host said goes first, then the ends of the names. */
export const LINE_MAX = 4_096;
/** The most a key may come to weigh, each of its lines still running counted at LINE_MAX. The whole of it
 *  goes up twice a call, on a phone's link: an ordinary day fits in one key, and a heavy one goes on in
 *  others. It is a quarter of what the storage takes: the end of a line is never refused for its size. */
export const DAY_MOST = 65_536;
/** No call lasts an hour: a session says nothing for two minutes at most, a plain call for five. */
export const RUNNING_AT_MOST_MS = 3_600_000;

const NAMES = ["conversation_title", "card_name", "model_name"] as const;
/** The models a host names are cut too, as nothing says how long it names them, but never further: they
 *  tell one model from another. */
const COPIED = [...NAMES, "model_id", "model_asked", "model_served"] as const;

function cutTo(line: Line, fields: readonly (typeof COPIED)[number][], most: number): Line {
  return { ...line, ...Object.fromEntries(fields.map((field) => [field, line[field] === null ? null : sliceCodePoints(line[field], most)])) };
}

/** A line as it is kept, LINE_MAX bytes at most whatever its names hold: 120 characters take up to 720
 *  bytes of JSON. */
export function fitted(line: Line): Line {
  let kept = cutTo(line, COPIED, NAME_MAX);
  if (sizeOf(kept.usage_raw) > USAGE_RAW_MAX || sizeOf(kept) > LINE_MAX) kept = { ...kept, usage_raw: null };
  for (let most = NAME_MAX / 2; sizeOf(kept) > LINE_MAX && most >= 1; most /= 2) kept = cutTo(kept, NAMES, most);
  return kept;
}

/** What a key's sums name by its place in these lists, not by the word: a listing of a year carries
 *  thousands of them. The keys already written hold those places: a list only grows, and by its end. */
export const USES = ["reply", "regenerate", "continue", "pen", "memory", "card"] as const satisfies readonly SpendingUse[];
/** How a call counts: for money; for nothing, its price come to exactly that, never an amount; with no
 *  price, though it read something; or turned away, having read nothing. */
export const STATES = ["paid", "free", "unpriced", "refused"] as const;
export type State = (typeof STATES)[number];
/** What the sums of a key say of the writing of a card not saved yet: its kind, where it has one. The
 *  first is any other call. */
export const DRAFTS = ["no draft", null, "character", "scenario"] as const satisfies readonly (Kind | "no draft" | null)[];

/** Where a thing stands in `DayMeta.ids`; -1 for none. */
type Place = number;

/** Calls alike in all that a sum tells apart: how they count, their use, their model, their card, their
 *  conversation, whether they wrote a card not saved yet and whether they are whole replies whose cost is
 *  known, which a hundred replies are measured on; then what they add up to. The amounts: what
 *  they cost, and of it what the host said and what rests on counts that are estimated; after them, when
 *  any of the three has one, the rest its number leaves out (amounts.ts). */
export type GroupOfCalls = [
  state: number, use: number, model: Place, card: Place, conversation: Place, draft: number, measured: number,
  calls: number, retried: number, tokens_in: number, tokens_out: number, tokens_reasoning: number,
  cost: number, reported: number, estimated: number, last: string, rests?: [cost: number, reported: number, estimated: number],
];

/** Where in a group is what is read of it alone. */
export const IN_GROUP = { model: 2, card: 3, conversation: 4, measured: 6, calls: 7, last: 15 } as const;

/** A call still running: what reading it as stopped takes, once it is old. */
export type RunningCall = [
  id: string, started_at: string, server_at: string | null, tokens_in: number, price_in: number | null,
  use: number, model: Place, card: Place, conversation: Place, draft: number, retried: number,
];

/** The same, in a call still running. */
export const IN_RUNNING = { started_at: 1, server_at: 2, model: 6, card: 7, conversation: 8 } as const;

/** What the lines of a key add up to, written with them as the key's metadata, which a listing gives
 *  back without a value being read: a period is read by a listing a month. */
export type DayMeta = {
  v: 1;
  day: string;
  /** When the first and the last of its calls that ended began. */
  first: string | null; last: string | null;
  /** What the calls here name: models, cards, conversations, and the drafts of `jobs`. */
  ids: string[];
  /** What the latest call here copied of each: a model's name; a card's and its kind; a conversation's
   *  title and its character's name. */
  names: [id: Place, name: string | null, more: string | null][];
  g: GroupOfCalls[];
  running: RunningCall[];
  /** When the first of all its calls began, those still running with the others. */
  oldest: string | null;
  taken: string[];
  /** The assistant's jobs whose drafts no saved card has claimed. */
  jobs: Place[];
};
