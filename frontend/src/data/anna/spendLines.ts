/** What this edition keeps of each call to a model: one line, as the server keeps one row of its
 *  table `calls`, by the same names. What a line says is settled by callRules.ts, what lines add up
 *  to by spendingRules.ts. */
import type { Kind } from "@/types";
import type { Outcome } from "./callRules";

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
/** The most a line may weigh: past it, what the host said goes first, then the ends of the names. */
export const LINE_MAX = 4_096;
/** A key takes one more line only while it keeps this much room, so that the end of a line it holds
 *  is never refused for its size. */
export const DAY_ROOM = 2 * LINE_MAX;
/** No call lasts an hour: a session says nothing for two minutes at most, a plain call for five. */
export const RUNNING_AT_MOST_MS = 3_600_000;
