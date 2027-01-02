/** What a whole reply teaches the page of the model that wrote it, from what the host counted: the
 *  rules of the server's services/learning.py, prompting/tokens.py (`counts_of`) and the measured
 *  parts of services/ai_call.py, which the cases of backend/tests/cases/learning_rules.json hold to
 *  the same answers.
 *
 *  The engine estimates tokens without a tokenizer; the host knows. Its count against the estimate
 *  (the ratio) lets the next prompt fill the window without spilling over, and narrows the margin
 *  kept under it. Only a whole reply teaches. What a refusal for a prompt too long would teach is
 *  here too, held to the server's answers, and used once the host's refusal is known to say it. So
 *  is the share of its prompts that came from a cache: what this page counts on is the very text it sent
 *  lately (`rereads.ts`), and a reply teaches only what that costs (`againLesson`). */
import { isRecord } from "@/engine/llmJson";
import { PY_DIGIT, PY_WS, pyInt, pyRound } from "@/engine/text";
import { estimateTokens } from "@/engine/tokens";
import { REPLY_ROOM, roundHalfEven } from "@/engine/ways";
import type { Price } from "./catalog";
import type { Usage } from "./model";

/** What the page keeps of a model it was served, as the server keeps an AI's row: what its
 *  counts taught (`token_ratio`, `token_ratio_n`, `fit_margin`), what its replies took
 *  (`reply_tokens_avg`: an object here, the server's text read back), whether it reasons, and
 *  whether the host ever counted it (`usage_seen`). */
export type ModelRow = {
  token_ratio?: number | null;
  token_ratio_n?: number | null;
  reply_tokens_avg?: unknown;
  reasons?: number | null;
  fit_margin?: number | null;
  usage_seen?: number | null;
  /** What a refusal named the model reads at once: never read here, as the host's window is not. */
  context_read?: number | null;
  context_read_kind?: string | null;
  context_own?: number | null;
  /** What the updates of the memory written by it took, its thinking in, as its replies' lengths are kept, and the room one
   *  that ran out of its own asks for: the page's alone, which says ahead what the next takes. */
  pass_tokens?: unknown;
  pass_room?: number | null;
  /** What the host takes for a token this model has just read, of the price of one it reads (0 to 1): the page's alone too. */
  again_share?: number | null;
};

export type Earlier = [prompt: number, estimate: number][];
export type Averages = Record<string, unknown>;

export const RATIO_BOUNDS = [0.5, 2.0] as const;
const RATIO_WINDOW = 8;
const TRUNCATED_BELOW = 0.7;
const ROUND_SIZE_SLACK = 0.02;
const PLATEAU = 0.01;
const FIT_MARGIN_STEP = 0.1;
const FIT_MARGIN_MOST = 0.4;
// The windows a server is plausibly set to: powers of two from 2048 to 2^21.
const ROUND_SIZES = Array.from({ length: 11 }, (_, k) => 2 ** (k + 11));
// The kinds of a read size a server may load less than: what it is set to, or its maximum.
const SIZE_SET = ["configured", "max"];
// A plateau is a story that grew meanwhile: by more than this over the oldest of the three.
const GROWN = 1.05;
// A count followed the estimate when it grew by at least this share of the estimate's growth.
const FOLLOWED = 0.5;
// What a model that reasons is given for its thinking until a reply has measured it, then twice
// what it took on average, never under the floor: half the replies of a model think more.
const THINKING_ALLOWANCE = 3072;
const THINKING_HEADROOM = 2;
const THINKING_FLOOR = 1024;

/** Python's whole number: an int that is not a bool. */
const whole = (value: unknown): number | null => (typeof value === "number" && Number.isInteger(value) ? value : null);
/** What Python's `isinstance(value, int)` takes, a bool among them, as its number. */
const anInt = (value: unknown): number | null =>
  typeof value === "boolean" ? Number(value) : whole(value);
/** What is kept there, when it can be read. */
const recordOf = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});

/** (prompt, completion) as the host counted them: prompt_tokens, else input_tokens with what
 *  was read from a cache and written to it; completion_tokens, else output_tokens. Null when the
 *  prompt count is missing, not a whole number, or not above 0. */
export function countsOf(usage: unknown): [number, number | null] | null {
  if (!isRecord(usage)) return null;
  let prompt: number | null;
  if (Object.hasOwn(usage, "prompt_tokens")) prompt = whole(usage.prompt_tokens);
  else {
    // Some count what they read from their cache apart from the rest.
    prompt = whole(usage.input_tokens);
    if (prompt !== null) {
      prompt += (whole(usage.cache_read_input_tokens) ?? 0) + (whole(usage.cache_creation_input_tokens) ?? 0);
    }
  }
  if (prompt === null || prompt <= 0) return null;
  let completion = whole(usage.completion_tokens);
  if (completion === null) completion = whole(usage.output_tokens);
  if (completion !== null && completion < 0) completion = null;
  return [prompt, completion];
}

const justUnder = (prompt: number, size: number) => size * (1 - ROUND_SIZE_SLACK) <= prompt && prompt <= size;

/** A count that cannot be of the prompt estimated so, or only of its end. */
export const farUnder = (prompt: number, estimate: number, ratio: number) =>
  prompt < TRUNCATED_BELOW * roundHalfEven(estimate * ratio);

const bounded = (ratio: number) => Math.min(Math.max(ratio, RATIO_BOUNDS[0]), RATIO_BOUNDS[1]);

/** The rate the host counted this story at, when its last two counts moved with the estimate;
 *  null when there is no such proof. */
function rateShown(earlier: Earlier): number | null {
  if (earlier.length < 2) return null;
  const [[p1, e1], [p2, e2]] = earlier.slice(-2);
  if (Math.min(p1, p2, e1, e2) <= 0) return null;
  const moved = e2 > e1 * GROWN || e1 > e2 * GROWN;
  const followed = Math.abs(p2 - p1) > PLATEAU * Math.max(p1, p2) && (p2 > p1) === (e2 > e1);
  const rates = [p1 / e1, p2 / e2];
  const alike = Math.min(...rates) >= TRUNCATED_BELOW * Math.max(...rates);
  return moved && followed && alike ? bounded(rates[1]) : null;
}

/** Three counts within PLATEAU of each other while the story grew by more than 5 %: a host that
 *  drops the beginning of a story that grows. */
function plateau(earlier: Earlier, prompt: number, estimate: number): boolean {
  if (earlier.length < 2) return false;
  const points = [...earlier.slice(-2), [prompt, estimate]];
  const prompts = points.map(([p]) => p);
  return Math.max(...prompts) - Math.min(...prompts) <= PLATEAU * Math.max(...prompts) && estimate > points[0][1] * GROWN;
}

/** The count did not follow the estimate since the last counted reply: the estimate grew by more
 *  than PLATEAU while the count grew by less than half as much, or fell. */
export function stoodStill(earlier: Earlier, prompt: number, estimate: number): boolean {
  if (!earlier.length) return false;
  const [lastPrompt, lastEstimate] = earlier[earlier.length - 1];
  if (Math.min(lastPrompt, lastEstimate) <= 0 || estimate <= lastEstimate * (1 + PLATEAU)) return false;
  const grown = estimate / lastEstimate - 1;
  return prompt / lastPrompt - 1 < FOLLOWED * grown;
}

/** The story was read only from its end: a plateau, or a count far under the estimate sitting
 *  just under a round size, or under what the model is set to read. */
export function truncated(a: { prompt: number; estimate: number; ratio: number; model: ModelRow; earlier: Earlier }): boolean {
  // Judged on its own: a host capped a little under the story counts a little under it.
  if (plateau(a.earlier, a.prompt, a.estimate)) return true;
  const ratio = rateShown(a.earlier) || a.ratio;
  if (!farUnder(a.prompt, a.estimate, ratio)) return false;
  if (ROUND_SIZES.some((size) => justUnder(a.prompt, size))) return true;
  const read = a.model.context_read;
  return Boolean(read && SIZE_SET.includes(a.model.context_read_kind ?? "") && justUnder(a.prompt, read));
}

/** A moving average over the last RATIO_WINDOW samples, moved towards `sample`. */
function moved(average: number | null | undefined, n: number, sample: number): [number, number] {
  if (!n || average === null || average === undefined) return [sample, 1];
  return [average + (sample - average) / Math.min(n + 1, RATIO_WINDOW), n + 1];
}

/** The ratio moved towards `sample` (bounded), and how many replies it holds. */
export function nextRatio(model: ModelRow, sample: number): [number, number] {
  return moved(model.token_ratio, model.token_ratio_n || 0, bounded(sample));
}

/** What the model's whole replies measured: by length, and its thinking, each {avg, n}; under
 *  `read`, by length too, what a cache could hold of the prompts (`prompt`) and how much of that
 *  came from one (`cached`), each the same, or that the host was silent of it. The server keeps
 *  them as text, the page as an object: either is read. */
export function replyAverages(model: ModelRow): Averages {
  const stored = model.reply_tokens_avg;
  if (isRecord(stored)) return { ...stored };
  if (typeof stored !== "string" || !stored) return {};
  try {
    const parsed: unknown = JSON.parse(stored);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** One of the averages above, when it can be read: null until a reply has measured it, and when it
 *  is no finite number, which no later reply would move. */
function averageOf(kept: unknown): { avg: number; n: number } | null {
  const { avg, n: replies } = recordOf(kept);
  const n = whole(replies);
  return n !== null && n >= 1 && typeof avg === "number" && Number.isFinite(avg) ? { avg, n } : null;
}

/** An average moved towards `sample`, or begun with it when none can be read. */
function entry(kept: unknown, sample: number): { avg: number; n: number } {
  const before = averageOf(kept);
  const [avg, n] = moved(before?.avg, before?.n ?? 0, sample);
  return { avg, n };
}

/** The share (0 to 1) of what a cache could hold of the prompts of that length that came from it,
 *  of the tokens and not of the replies; null until a reply has said so. */
function cachedShare(averages: Averages, length: string): number | null {
  const read = recordOf(recordOf(averages.read)[length]);
  const prompt = averageOf(read.prompt);
  const cached = averageOf(read.cached);
  if (prompt === null || cached === null) return null;
  // Of a prompt of nothing it is no number, so no share either.
  const share = pyRound(cached.avg / prompt.avg, 4);
  return share >= 0 && share <= 1 ? share : null;
}

/** Keeps in `averages` what a reply of that length showed of the cache, `cached` of the `held`
 *  tokens it could hold; whether it showed anything new. One `anew` finds next to nothing there,
 *  and stands only while nothing else is known, for the next one to take its place; unless it found
 *  as much as the others did: it then teaches as they do. A host that says nothing of its cache is
 *  not one that has none: that it answered is kept. */
function learnCache(averages: Averages, length: string, held: number | null, cached: number | null, anew: boolean): boolean {
  const reads = { ...recordOf(averages.read) };
  const known = recordOf(reads[length]);
  const share = cachedShare(averages, length);
  if (cached === null || held === null) {
    if (share !== null) return false;
    reads[length] = { silent: true };
  } else {
    const found = Math.min(cached, held);
    const first = anew && (share === null || Boolean(known.anew));
    if (anew && !first && (!held || pyRound(found / held, 4) < (share as number))) return false;
    const before = first || known.anew ? {} : known;
    reads[length] = { prompt: entry(before.prompt, held), cached: entry(before.cached, found), ...(first ? { anew: true } : {}) };
  }
  averages.read = reads;
  return true;
}

const LENGTHS = ["short", "medium", "long"] as const;

/** What the model's whole replies took by length, its thinking counted in, and what its thinking took of them: each
 *  rounded as the server says them of an AI, null until one has measured it. */
export function measuredReplies(model: ModelRow): Record<(typeof LENGTHS)[number] | "thinking", number | null> {
  const averages = replyAverages(model);
  const [short, medium, long, thinking] = [...LENGTHS, "thinking"].map((each) => {
    const kept = averageOf(averages[each]);
    return kept && roundHalfEven(kept.avg);
  });
  return { short, medium, long, thinking };
}

/** What a model known to reason takes for its thinking, as measured, or as guessed until it is; nothing of another. Of one
 *  that last thought its whole room away, only the least it takes is known (`least`): as much as it may be sent, then. */
export function thinkingTaken(model: ModelRow): number {
  if (model.reasons !== 1) return 0;
  if (recordOf(replyAverages(model).thinking).least === true) return Infinity;
  return measuredReplies(model).thinking ?? THINKING_ALLOWANCE;
}

/** What an update of the memory teaches of its model: how much it `wrote`, its thinking in, or that it filled its room (`filled`) before it
 *  was done, of which the next takes as much at least. */
export function passLesson(model: ModelRow, { wrote, filled }: { wrote: number; filled: boolean }): Pick<ModelRow, "pass_tokens"> {
  if (filled) return { pass_tokens: { avg: wrote, n: 1, last: wrote, least: true } };
  const before = recordOf(model.pass_tokens);
  return { pass_tokens: { ...entry(before.least === true ? null : before, wrote), last: wrote } };
}

/** What an update of the memory most often writes with this model, never less than the last one did; as much as it may be
 *  sent once one filled its room. Null until one has been counted. */
export function passWrites(model: ModelRow): number | null {
  const kept = averageOf(model.pass_tokens);
  const { last, least } = recordOf(model.pass_tokens);
  if (kept === null) return null;
  return least === true ? Infinity : Math.max(kept.avg, typeof last === "number" ? last : 0);
}

/** How far past a whole price what a token read again costs may be worked out, as the host rounds what it takes. */
const ROUNDED = 0.05;

/** What a whole reply teaches of a token its model has just read: what it costs beside one it reads for the first time, by what
 *  the host counted of both and took for it all. A prompt whose beginning was to be read again (`expected` tokens of it) and
 *  was not costs the whole price, and so does one of a host that says nothing of a cache: nothing is counted on for the
 *  next, until one shows that it is. Nothing of a model that thought, whose thinking may be at a price of its own. */
export function againLesson(usage: Usage, price: Price | null, expected: number): Pick<ModelRow, "again_share"> {
  const { input, output, reasoning, cached, credits } = usage;
  if (!cached) return expected > 0 ? { again_share: 1 } : {};
  if (credits === null || price === null || input === null || output === null || reasoning) return {};
  const share = (credits * 1_000_000 - (input - cached) * price.price_in - output * price.price_out) / (cached * price.price_in);
  return share > -ROUNDED && share < 1 + ROUNDED ? { again_share: Math.min(1, Math.max(0, share)) } : {};
}

/** What a model that reasons is given on top of the reply for its thinking. */
export function thinkingAllowance(model: ModelRow): number {
  const thinking = averageOf(replyAverages(model).thinking);
  return thinking === null ? THINKING_ALLOWANCE : Math.max(THINKING_FLOOR, roundHalfEven(THINKING_HEADROOM * thinking.avg));
}

/** What a reply that thought through all its room, `room` tokens, and wrote nothing teaches of its model: that its thinking
 *  takes as much at least, so that the next is given twice that. Without it, a model that thinks for longer than its
 *  replies showed, or than is guessed of one never measured, is sent the same room at every try, and each is paid for. The
 *  server sends such a model no ceiling, and has nothing to learn there. It is given no more where it has as much already;
 *  what whole replies take then brings it back. `least`: it took that much, and nothing says how much more it would have:
 *  kept until a whole reply tells, whatever it is given. */
export function thoughtThrough(model: ModelRow, room: number): Pick<ModelRow, "reply_tokens_avg"> {
  const averages = replyAverages(model);
  const given = THINKING_HEADROOM * room <= thinkingAllowance(model);
  const kept = averageOf(averages.thinking);
  // Measured by no reply (`n`), a room smaller than what is guessed of its thinking does not take the place of that guess.
  const measured = given ? kept ?? { avg: room, n: 0 } : { avg: room, n: 1 };
  return { reply_tokens_avg: { ...averages, thinking: { ...measured, least: true } } };
}

/** What the host counts of a prompt for each token the engine estimates, as the model's replies showed on average. */
export const ratioOf = (model: ModelRow | null): number => (model?.token_ratio_n ? model.token_ratio : null) || 1;

/** What the prompt leaves unused under the window: wider until the model's own count has been
 *  measured, and wider again by what a refusal taught (a share of the window). */
export function marginFor(model: ModelRow, window: number): number {
  const share = model.token_ratio_n ? 0.03 : 0.06;
  return Math.max(200, Math.trunc(window * share)) + Math.trunc((model.fit_margin || 0) * window);
}

/** What a whole reply teaches the model as it is kept now (`current`), from what the host counted
 *  (`counts`): the fields to write, and the cut, `{read, window}`, when the count shows a story
 *  read only from its end. `call`: the ratio the prompt was built on and the window it counted;
 *  `model`: the model as the turn read it; `length`: the way's reply length, null for a reply
 *  that has none of its own (cut at its ceiling, or a continuation). `cache`: how much of the
 *  prompt came from the host's cache (`cached`, null when it does not say), how much of it (0 to 1)
 *  reads the same from one reply to the next (`still`), and whether it begins as none the host just
 *  read did (`anew`); nothing is learned of it when it is not given, as for a host that never
 *  speaks of one. */
export function replyLesson(
  call: { token_ratio: number | null; context_size: number },
  model: ModelRow,
  current: ModelRow,
  counts: [number, number | null] | null,
  a: {
    estimate: number; length: string | null; visible: string; earlier: Earlier;
    cache?: { cached: number | null; still: number; anew: boolean } | null;
  },
): { sets: Partial<ModelRow> & { reply_tokens_avg?: Averages }; cut: { read: number; window: number } | null } {
  const [prompt, completion] = counts ?? [null, null];
  const averages = replyAverages(current);
  const sets: Partial<ModelRow> & { reply_tokens_avg?: Averages } = {};
  let cut: { read: number; window: number } | null = null;
  const ratio = call.token_ratio || 1.0;
  if (prompt !== null && truncated({ prompt, estimate: a.estimate, ratio, model, earlier: a.earlier })) {
    cut = { read: prompt, window: call.context_size };
  } else if (
    // A count far under the estimate teaches no ratio even unproved, judged at the rate this
    // story's counts showed, else at no more than 1.0; nor one that stood still while the story
    // grew: learned, either would send more of a story the host does not read.
    prompt !== null && a.estimate > 0 && !stoodStill(a.earlier, prompt, a.estimate)
    && !farUnder(prompt, a.estimate, rateShown(a.earlier) || Math.min(ratio, 1.0))
  ) {
    const [learned, n] = nextRatio(current, prompt / a.estimate);
    // What was measured replaces what a refusal had to guess.
    Object.assign(sets, { token_ratio: learned, token_ratio_n: n, fit_margin: null });
  }
  // The length its way asked for, when it is one.
  const length = a.length !== null && Object.hasOwn(REPLY_ROOM, a.length) ? a.length : null;
  let changed = completion !== null;
  if (completion !== null) {
    if (length !== null) averages[length] = entry(averages[length], completion);
    if (current.reasons === 1) {
      // Its count holds its thinking: what the visible reply does not take.
      averages.thinking = entry(averages.thinking, Math.max(0, completion - estimateTokens(a.visible)));
    }
  }
  if (a.cache && length !== null) {
    // Of what a cache could hold, not of all that was sent.
    const held = prompt === null ? null : prompt * a.cache.still;
    if (learnCache(averages, length, held, a.cache.cached, a.cache.anew)) changed = true;
  }
  if (changed) sets.reply_tokens_avg = averages;
  sets.usage_seen = counts === null ? 0 : 1;
  return { sets, cut };
}

// What a refusal for a prompt too long says, in the forms servers word it. Python's `\d` and `\s`
// are Unicode's, and its `\b` and `\w` take every letter and number: written so here too.
const D = `[${PY_DIGIT}]`;
const S = `[${PY_WS}]`;
const WORD = String.raw`[\p{L}\p{N}_]`;
const NOT_WORD = String.raw`[^\p{L}\p{N}_]`;
/** A word's edge before a word that starts here, and after one that ends here. */
const START = `(?<!${WORD})`;
const END = `(?!${WORD})`;
const NUMBER = `(${D}[${PY_DIGIT},]*)`;
const re = (source: string, flags = "iu") => new RegExp(source, flags);

// The statuses a server refuses a prompt too long with.
const TOO_LONG_STATUSES = [400, 413, 422];
const TOO_LONG_CODE = "context_length_exceeded";
const TOO_LONG_TYPE = "exceed_context_size_error";
const TOO_LONG = re(`${START}context (?:length|window|size|limit)${END}|${START}prompt is too long${END}|${START}too large for model${END}`);
// Not a prompt too long, whatever else they say: a reply's ceiling above what the model writes or
// reads, or a rate of tokens a minute.
const CEILING_REFUSED = re(
  `${START}max_(?:completion_|new_)?tokens${NOT_WORD}*(?:or${NOT_WORD}+max_completion_tokens${NOT_WORD}*)?`
  + `(?:is too large|cannot be greater|[:=]${S}*${D}[${PY_DIGIT},]*${S}*(?:>|cannot))|${START}invalid max_tokens${END}`,
);
const RATE_LIMITED = re(`${START}rate limit|${START}per minute${END}|\\(TPM\\)`);
const LIMIT = `maximum context length is ${NUMBER} tokens`;
// Each form read as (limit, prompt); a null group is a figure it does not give. The first that
// matches is the refusal's.
const FORMS: [RegExp, number, number | null][] = ([
  [`${LIMIT}.*?requested ${NUMBER} tokens in the messages`, 1, 2],
  [`${LIMIT}.*?resulted in ${NUMBER} tokens`, 1, 2],
  [`${LIMIT}.*?(?:contains|has) ${NUMBER} input tokens`, 1, 2],
  [`${NUMBER} tokens${S}*>${S}*${NUMBER}`, 2, 1],
  [`context limit:${S}*${NUMBER}${S}*\\+${S}*${D}[${PY_DIGIT},]*${S}*>${S}*${NUMBER}`, 2, 1],
  [`\\(${NUMBER} tokens\\) (?:exceeds|is larger than) the .{0,20}?context size \\(${NUMBER} tokens\\)`, 2, 1],
  [`prompt contains ${NUMBER} tokens.*?too large for model with ${NUMBER} maximum`, 2, 1],
  [`prompt is too long:${S}*${NUMBER}${S}*,${S}*model maximum context length:${S}*${NUMBER}`, 2, 1],
  [`input length \\(${NUMBER}\\) exceeds .{0,20}?maximum context length \\(${NUMBER}\\)`, 2, 1],
  [`context (?:size|limit|length) \\(${NUMBER} tokens\\)`, 1, null],
  [`context length of only ${NUMBER} tokens`, 1, null],
] as const).map(([source, limit, prompt]) => [re(source, "isu"), limit, prompt]);
const LIMIT_THEN_ASKED = re(`${LIMIT}.*?requested (?:[a-z]+ )?${NUMBER} tokens`, "isu");
const LIMIT_ALONE = re(LIMIT);
const PROMPT_PART = re(`\\(${S}*${NUMBER} (?:in the messages|of text input)`, "igu");
const REPLY_PART = re(`${NUMBER} in the (?:completion|output)${END}|context limit:${S}*${D}[${PY_DIGIT},]*${S}*\\+${S}*${NUMBER}${S}*>`);
// The least the engine gives the story, whatever the reply keeps.
const LEAST_BUDGET = 512;

const figure = (text: string) => pyInt(text.replaceAll(",", ""));

/** (limit, prompt) read from a refusal: from the error body's own figures when it keeps them,
 *  else from its words. What OpenAI's form requested holds the reply's room: the prompt is the
 *  messages' part when given, else what is left once `sent`, the max tokens the request carried,
 *  is taken away. */
export function tooLongFigures(message: string, sent: number | null = null, said: Record<string, unknown> | null = null): [number | null, number | null] {
  const body = said ?? {};
  const ctx = anInt(body.n_ctx);
  const promptTokens = anInt(body.n_prompt_tokens);
  if (ctx !== null && promptTokens !== null) return [body.n_ctx as number, body.n_prompt_tokens as number];
  for (const [pattern, limit, prompt] of FORMS) {
    const found = pattern.exec(message);
    if (found) return [figure(found[limit]), prompt === null ? null : figure(found[prompt])];
  }
  const asked = LIMIT_THEN_ASKED.exec(message);
  if (asked) {
    PROMPT_PART.lastIndex = asked.index + asked[0].length;
    const part = PROMPT_PART.exec(message);
    if (part) return [figure(asked[1]), figure(part[1])];
    return [figure(asked[1]), figure(asked[2]) - (sent || 0)];
  }
  const alone = LIMIT_ALONE.exec(message);
  if (alone) return [figure(alone[1]), null];
  return [null, null];
}

function replyPart(message: string): number | null {
  const found = REPLY_PART.exec(message);
  return found ? figure(found[1] ?? found[2]) : null;
}

/** A refusal for a prompt longer than the model reads: its body's code or type says so, or its
 *  words do. Never a ceiling above what the model writes, nor a rate of tokens a minute. */
export function isTooLong(error: { status: number | null; message: string; said: Record<string, unknown> | null }): boolean {
  if (error.status === null || !TOO_LONG_STATUSES.includes(error.status)) return false;
  const message = error.message || "";
  const said = error.said ?? {};
  if (CEILING_REFUSED.test(message) || RATE_LIMITED.test(message) || said.code === "rate_limit_exceeded") return false;
  return said.code === TOO_LONG_CODE || said.type === TOO_LONG_TYPE || TOO_LONG.test(message);
}

/** A refusal whose figures say the prompt alone is under the limit, and the reply's room leaves
 *  less than the engine's least budget for any story: no shorter story would be answered. */
export function replyTakesTheRoom(message: string, sent: number | null = null, said: Record<string, unknown> | null = null): boolean {
  const [limit, prompt] = tooLongFigures(message, sent, said);
  const room = replyPart(message) ?? sent;
  return limit !== null && prompt !== null && room !== null && prompt < limit && limit - room < LEAST_BUDGET;
}

/** What a refusal for a prompt too long teaches, against the model as it is kept now: the size it
 *  names, when it differs from the one counted, and its count against the estimate when it gives
 *  both; else a wider margin, a share of the window more each time, up to FIT_MARGIN_MOST. */
export function lesson(
  call: { context_size: number; max_tokens?: number | null },
  current: ModelRow,
  a: { message: string; estimate: number; said?: Record<string, unknown> | null },
): Partial<ModelRow> {
  const [limit, prompt] = tooLongFigures(a.message, call.max_tokens ?? null, a.said ?? null);
  const sets: Partial<ModelRow> = {};
  if (limit !== null && limit !== call.context_size) {
    Object.assign(sets, { context_read: limit, context_read_kind: "observed" });
    if (current.context_own !== null && current.context_own !== undefined && current.context_own > limit) sets.context_own = null;
  }
  if (limit !== null && prompt !== null && prompt > 0 && a.estimate > 0) {
    // A count of the whole prompt, as a reply's is: it moves the average, not replaces it.
    const [ratio, n] = nextRatio(current, prompt / a.estimate);
    Object.assign(sets, { token_ratio: ratio, token_ratio_n: n, fit_margin: null });
  }
  if (!Object.keys(sets).length) sets.fit_margin = Math.min(FIT_MARGIN_MOST, (current.fit_margin || 0) + FIT_MARGIN_STEP);
  return sets;
}
