/** What the host's models have just read from this page, for the next prompt to be foreseen at what it will take: a model
 *  that is sent again the beginning of a text it has just read takes a tenth for it. Measured on the platform on 2 January
 *  2027: that is so from one session to another, as it hangs on the text alone, by whole blocks from its first token.
 *
 *  Kept in this page and nowhere else: a page just opened knows of nothing sent, and says the whole price, which is the
 *  right side to be wrong on. So is a doubt: a block said to be read again that was not would say an action far under what
 *  it takes, and one too few a little over. */
import { RENEWED_BEFORE_MS } from "@/lib/energy";
import { estimateTokens } from "@/engine/tokens";
import { mono, now } from "./host";

/** For how long after it was sent a prompt is counted on. The platform was seen to keep one six minutes, and no more
 *  after seven: two less than that, which also leave the person the time to press what was said. */
export const KEPT_MS = 4 * 60_000;
/** The tokens it counts by. Some of its servers count by 256: never fewer are then read again than is said here. */
export const BLOCK = 1_024;
/** The prompts kept: a few stories, a card and a pen. */
const MOST = 8;

/** How many tokens a character makes beside a letter of plain English, at the least and at the most, by its kind: tokenizers
 *  do not agree, and one makes a token of each digit where another makes one of three. The host gives one count for a whole
 *  prompt, whose instructions are in English and whose story is in any language: it is shared out between its beginning and
 *  the rest by these. */
const KINDS: readonly (readonly [least: number, most: number])[] = [
  [1, 1], // plain letters, and the spaces between them
  [1, 1.4], // the same in a language that has accents, whose words are cut in more pieces
  [1, 4], // accented letters
  [1, 5], // signs and ends of line
  [1.3, 5], // digits
  [1.2, 2.5], // Greek, Cyrillic
  [1, 5], // what stands between them and Asia, curly quotes among it
  [2, 5], // kana
  [2, 5], // Han characters
  [1.5, 6], // Hangul, wide signs, pictures
];
const [PLAIN, AMONG_ACCENTS, ACCENTED] = [0, 1, 2];
function kindOf(code: number): number {
  if (code < 0x80) return code === 0x20 || ((code | 0x20) >= 0x61 && (code | 0x20) <= 0x7a) ? PLAIN : code >= 0x30 && code <= 0x39 ? 4 : 3;
  return code < 0x250 ? ACCENTED : code < 0x530 ? 5 : code < 0x3040 ? 6 : code < 0x3100 ? 7 : code < 0xa000 ? 8 : 9;
}
/** How many plain characters an accented letter tells to be of its language: more than Spanish or German has for each. */
const AROUND = 60;
/** How many characters of each kind are in a part of a text. */
function kindsIn(text: string, from: number, to: number): number[] {
  const count = KINDS.map(() => 0);
  for (let i = from; i < to; i++) count[kindOf(text.charCodeAt(i))]++;
  count[AMONG_ACCENTS] = Math.min(count[PLAIN], count[ACCENTED] * AROUND);
  count[PLAIN] -= count[AMONG_ACCENTS];
  return count;
}
/** How much denser still the rest may be than it is taken to be. */
const DENSER = 1.1;
/** The most tokens one part of a text may make for each that another does, whatever the tokenizer. One makes as much of a
 *  kind of character in either: so the kinds the first has more of are taken at their most, the others at their least, and
 *  where the one ends and the other begins is where that is the greatest. */
function mostBeside(one: readonly number[], other: readonly number[]): number {
  const found = KINDS.flatMap(([least, most], kind) => (one[kind] + other[kind] > 0 ? [{ least, most, one: one[kind], other: other[kind] }] : []))
    .sort((a, b) => a.other * b.one - b.other * a.one);
  return Math.max(...[...found.keys(), found.length].map((dense) => {
    const weigh = (part: "one" | "other") => found.reduce((sum, kind, i) => sum + kind[part] * (i < dense ? kind.most : kind.least), 0);
    return weigh("one") / weigh("other");
  }));
}
/** The tokens a count may be off by where a text changes, and in what the host puts around it. */
const SLACK = 6;
/** What is taken off the count of a prompt the host has not counted: worked out from its words, by what it counted of the
 *  story before; and by nothing at all yet. */
const UNCOUNTED = 0.95;
const NEVER_COUNTED = 0.85;

/** A prompt as it goes to a model: what both its calls and what foresees them are given. */
export type Prompt = { system: string; messages: readonly { content?: string | null }[] };

/** `model`: the one it was asked of, then the one that served it, once the host says which. `turn`: whether it was a turn of a
 *  session, of which alone the host takes less for what its model has just read. `read`: whether that one has read it, which a
 *  call refused, or dropped from its line, never is. `counted`: its tokens, as the host said them. `kinds`: its characters by
 *  kind, once they were asked for. */
type Sent = { model: string; text: string; turn: boolean; at: Moment; read: boolean; counted: number | null; kinds?: number[] };

/** What was sent last, oldest first. */
const sent: Sent[] = [];

// A system prompt that ends is followed by the words of a turn: where the two meet is part of the text.
const textOf = ({ system, messages }: Prompt) => [system, ...messages.map(({ content }) => content || "")].join("\u0000");

/** A moment by the two clocks of this device, and how long ago one was: asleep, a device can stop one of them, and a clock
 *  that is set moves the other. */
export type Moment = { now: number; mono: number };
export const moment = (): Moment => ({ now: now(), mono: mono() });
export const since = (at: Moment): number => Math.max(Math.abs(now() - at.now), mono() - at.mono);

/** What the host says of a prompt its model has read: how many tokens it was, and which model that is. */
export type Read = (said?: { counted?: number | null; by?: string | null }) => void;

/** A prompt leaves for a model, as a turn of a session or by a plain call. Gives back what says that it was read, as its first
 *  word or its count does: until then it is counted on for nothing. */
export function leaves(model: string, prompt: Prompt, as: "turn" | "plain"): Read {
  const its: Sent = { model, text: textOf(prompt), turn: as === "turn", at: moment(), read: false, counted: null };
  return ({ counted, by } = {}) => {
    if (!its.read) {
      its.read = true;
      sent.push(its);
      if (sent.length > MOST) sent.shift();
    }
    its.counted = counted || its.counted;
    its.model = by || its.model;
  };
}

/** How far two texts are the same from their beginning. */
function alike(a: string, b: string): number {
  const most = Math.min(a.length, b.length);
  let n = 0;
  while (n < most && a.charCodeAt(n) === b.charCodeAt(n)) n++;
  return n;
}

/** How far this prompt is the same as another, in characters: for what tells where one of them would change. */
export const sameUpTo = (one: Prompt, other: Prompt): number => alike(textOf(one), textOf(other));

/** What of a prompt its model reads again, in the host's tokens, and for how many ms that is so. */
export type Again = { tokens: number; holds: number };
const NOTHING: Again = { tokens: 0, holds: Infinity };

/** What a model (`model`: the one that will serve it) will read again of the prompt of a turn, were it sent now; never past
 *  `upTo` of its characters.
 *  `ratio`: what the host counts of this story for each token the engine estimates. */
export function readAgain(model: string, prompt: Prompt, ratio: number, upTo = Infinity): Again {
  const text = textOf(prompt);
  let best = NOTHING;
  for (const one of sent) {
    const holds = KEPT_MS - since(one.at);
    if (!one.turn || one.model !== model || holds <= RENEWED_BEFORE_MS) continue;
    const shared = Math.min(alike(one.text, text), upTo);
    const whole = one.counted ?? estimateTokens(one.text) * ratio * (ratio === 1 ? NEVER_COUNTED : UNCOUNTED);
    const beside = mostBeside(kindsIn(one.text, shared, one.text.length), kindsIn(one.text, 0, shared));
    const sure = whole / (1 + DENSER * beside) - SLACK;
    const tokens = Math.max(0, Math.floor(sure / BLOCK)) * BLOCK;
    if (tokens > best.tokens || (tokens > 0 && tokens === best.tokens && holds > best.holds)) best = { tokens, holds };
  }
  return best;
}

/** What the host will count of a prompt at most, by the one that tells it best of those this page sent to the same model: a
 *  prompt most of which is the story is counted for more than its length says beside one that began with a card in English.
 *  `estimated`: what it is taken for where the host has counted none. */
export function countAhead(model: string, prompt: Prompt, estimated: number): number {
  const counted = sent.filter((one) => one.model === model && one.counted);
  if (!counted.length) return estimated;
  const text = textOf(prompt);
  const its = kindsIn(text, 0, text.length);
  return Math.min(...counted.map((one) => one.counted! * mostBeside(its, (one.kinds ??= kindsIn(one.text, 0, one.text.length)))));
}
