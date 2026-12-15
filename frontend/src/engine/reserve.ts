// What a reply is sent as its ceiling and what a prompt keeps for it, step for step `ceiling(...)` of
// backend/app/services/ai_call.py, so that the page can say what an AI would read under a way
// without asking the server; and what the pen is sent, its `pen_ceiling(...)`.

export interface ReserveModel {
  reply_cap_mode: "auto" | "unsent" | "fixed";
  reply_cap_tokens: number | null;
  /** 1 for a model that reasons. */
  reasons: number | null;
  /** The most the model writes, as its service says. */
  output_read: number | null;
}

// A connection with no ceiling has always kept 1024 for the reply, whatever length was asked.
const UNSENT_RESERVE = 1024;
// Anthropic refuses a request with no ceiling, so its provider always sends at least this.
const ANTHROPIC_FLOOR = 4096;
// A way that leaves the reply's room to the AI: the most the prompt keeps for it.
const OPEN_ROOM = 4096;
// What the pen, one short paragraph, is sent as its ceiling at most: four times the longest healthy
// pen measured, and room enough for its stop to see a loop before the ceiling ends it.
const PEN_ROOM = 500;

const atMost = (value: number, out: number | null) => (out === null ? value : Math.min(value, out));

/** What a request carries as its max tokens (null: none, the server's own limit applies) and
 *  what the prompt keeps for the reply. */
export interface Ceiling {
  sent: number | null;
  reserve: number;
}

/** What `auto` sends and keeps, before the window's half. */
function autoCeiling(
  model: ReserveModel,
  anthropic: boolean,
  family: string,
  room: number | null,
  window: number | null,
  allowance: number,
): Ceiling {
  const out = model.output_read;
  if (room === null) {
    // Anthropic must be sent a ceiling and refuses a prompt and a ceiling that do not fit the
    // window together: what is sent is all kept.
    if (anthropic) return both(atMost(ANTHROPIC_FLOOR, out));
    // No room asked: nothing is sent, and the prompt keeps what a long reply could take, never
    // more than a quarter of what the AI reads.
    const bounds = [OPEN_ROOM, ...(out === null ? [] : [out]), ...(window === null ? [] : [Math.floor(window / 4)])];
    return { sent: null, reserve: Math.min(...bounds) };
  }
  if (model.reasons === 1) {
    // Its thinking comes out of the same ceiling: leave room for it, or send none.
    if (anthropic) return both(atMost(Math.max(room + allowance, ANTHROPIC_FLOOR), out));
    return { sent: null, reserve: atMost(room + allowance, out) };
  }
  if (anthropic) return both(atMost(Math.max(room, ANTHROPIC_FLOOR), out));
  // Its models that reason refuse max_tokens, and its list does not say which do: send none.
  if (family === "openai") return { sent: null, reserve: atMost(room, out) };
  return both(atMost(room, out));
}

const both = (tokens: number): Ceiling => ({ sent: tokens, reserve: tokens });

/** `ceiling(...)` of the server: what a reply of this AI is sent as its ceiling and what the
 *  prompt keeps for it, for a way's room (null: left to the AI), over `window` tokens it is
 *  counted to read (null: none counted, and nothing is halved), with `allowance` for its
 *  thinking. */
export function replyCeiling(
  model: ReserveModel,
  family: string,
  anthropic: boolean,
  room: number | null,
  window: number | null,
  allowance: number,
): Ceiling {
  if (model.reply_cap_mode === "fixed") return both(model.reply_cap_tokens as number);
  if (model.reply_cap_mode === "unsent") return { sent: null, reserve: UNSENT_RESERVE };
  const got = autoCeiling(model, anthropic, family, room, window, allowance);
  if (window === null) return got;
  // A reply that takes the whole window leaves the engine only its floor for the story.
  const half = Math.floor(window / 2);
  return { sent: got.sent === null ? null : Math.min(got.sent, half), reserve: Math.min(got.reserve, half) };
}

/** The ceiling the pen is sent: its own room at most, under the one a reply of this call is sent
 *  (`max_tokens`, null for none). A model that reasons keeps the reply's, its thinking would take
 *  the pen's room. One that is sent none is sent none, and only the pen's stop protects it;
 *  Anthropic is sent one always. */
export function penCeiling(call: { max_tokens: number | null; reasons?: number | null; provider?: string }): number | null {
  if (call.reasons === 1) return call.max_tokens;
  if (call.max_tokens === null) return call.provider === "anthropic" ? PEN_ROOM : null;
  return Math.min(call.max_tokens, PEN_ROOM);
}

/** What the prompt budget keeps for the reply of this AI: the reserve of `replyCeiling`. */
export function replyReserve(
  model: ReserveModel,
  family: string,
  anthropic: boolean,
  room: number | null,
  window: number,
  allowance: number,
): number {
  return replyCeiling(model, family, anthropic, room, window, allowance).reserve;
}
