/** What each action will take of the person's Energy, said before it is asked for: the prompt its call will be made of,
 *  built by the same functions, the words a model most often writes for it, and the price the host's list gives. And
 *  what a story's next turn would read, which all of it is worked out beside. Nothing here asks a model for anything. */
import { LORE_SCAN_MESSAGES } from "@/engine/chat";
import { outlookWithoutAi } from "@/engine/outlook";
import { estimateTokens } from "@/engine/tokens";
import { loreBudget, wayFor } from "@/engine/ways";
import { HEAVY, loreTaken, TYPED } from "@/lib/energy";
import { estimateOfEntry, lengthGuessed, REPLY_GUESS, replyTokensOf, type Reader } from "@/lib/estimate";
import type { Energy, EnergyAhead, LoreAhead, Message, Outlook } from "@/types";
import type { DataSource } from "../contract";
import { cardAsk } from "./assist";
import { askedNow, forecastPrice, limitsNow, priceNow, quotaOf, type Price } from "./catalog";
import { energyOf, energyOfPrompt, FORECAST_WRITES } from "./foreseen";
import { ratioIn, readLearned, wroteLately } from "./hostModel";
import { marginFor, measuredReplies, ratioOf, thinkingTaken, type ModelRow } from "./learning";
import { hostReply, type Limits } from "./model";
import * as pass from "./pass";
import { learnedFor, names, penAsk, readInputs, wayOffered, type TurnInputs } from "./prompt";
import { PASSAGES_AVAILABLE } from "./ways";

/** What a pass reads beside the turns, as the host counts it: its instructions, and the summary and the facts of a story that
 *  has a few. */
const PASS_READS = 1_100;
/** What a reply of a medium length took on the platform, 60 to 100 tokens of them, for a model whose own were never counted:
 *  a pass reads them, and nobody is promised their length. */
const REPLY_MEASURED = 80;
/** Replies between two automatic updates, and so the exchanges each reads: the newest messages, half of them replies,
 *  are left for the next. */
const EXCHANGES_A_PASS = pass.MAINTENANCE_EVERY - pass.HOLD_BACK / 2;

/** How many of a story's newest replies its next is foreseen by, when they were longer than its model's most often are: a
 *  story that has a long one now and then has another, which their average alone would say far under what it takes. */
const REPLIES_LOOKED_AT = 4;

/** What is known of the model an action will be served by, and of the story it is asked in: what the host counts of it for
 *  each token the engine estimates (`ratio`), and its newest replies (`lately`). */
type Known = { learned: ModelRow | null; limits: Limits; price: Price; ratio: number; lately: ReturnType<typeof wroteLately> };

/** The host's model as the estimates read an AI, in the one rule every screen of either edition shows a figure by. */
function readerOf({ learned, limits, price, ratio }: Known): Reader {
  const model = learned ?? {};
  const { thinking, ...replyTokens } = measuredReplies(model);
  return {
    window: limits.window, margin: marginFor(model, limits.window), ratio,
    reserve: (room) => hostReply(room, learned, limits).connection.max_tokens,
    replyTokens, reasons: model.reasons === 1 ? true : null, thinkingMeasured: thinking !== null, thinkingTokens: thinking,
    // The host says nothing of a cache.
    cached: { short: null, medium: null, long: null }, silent: { short: true, medium: true, long: true },
    pricing: { input: price.price_in, cache: null, output: price.price_out, free: false, varies: false }, paid: null,
  };
}

/** What the next reply of a story writes at a length, its thinking in: as long as its model's most often are, and never less
 *  than the newest of this very story, whose length its way and its persons set. Past that, a thinking longer than all of
 *  the replies counted before it is not in their average yet: it is added to the words of one. */
function replyWrites(reader: Reader, length: keyof typeof REPLY_GUESS, { ratio, lately }: Known): number {
  const own = reader.replyTokens[length];
  const thinking = reader.thinkingTokens ?? 0;
  const shown = lately.length ? Math.max(...lately.map((reply) => estimateTokens(reply.shown) * ratio)) : Math.min(own ?? 0, REPLY_GUESS[length]);
  const most = own !== null && own < thinking ? thinking + shown : replyTokensOf(reader, length);
  return Math.max(most, ...lately.map((reply) => reply.wrote));
}

/** What the outlook says a reply would read, counted as the host counts this story. */
type Counted = Pick<Outlook["current"], "used_tokens" | "budget" | "parts">;

/** A reply under the story's way, from what the outlook says it would read. */
function replyAhead(entry: Outlook["current"], counted: Counted, known: Known): Energy {
  const reader = readerOf(known);
  const length = entry.way.reply_length;
  const replyTokens = { ...reader.replyTokens, [length]: replyWrites(reader, length, known) };
  const estimate = estimateOfEntry({ ...reader, replyTokens }, entry.way, { ...entry, ...counted });
  const likely = estimate.kind === "amount" ? (estimate.fuller ?? estimate.per100) / 100 : 0;
  const { most } = energyOf(counted.used_tokens, 0, hostReply(entry.way.reply_room, known.learned, known.limits).sent, known.price);
  const unmeasured = thinkingTaken(known.learned ?? {}) === Infinity;
  return { likely: unmeasured ? most : Math.min(likely, most), most };
}

/** The least budget the engine gives a prompt, whatever the reply keeps. */
const LEAST_BUDGET = 512;

/** What tells which entries of the card's lorebook the message typed would call: what the engine reads to tell it, in the
 *  room it gives them. */
function loreAhead(inputs: TurnInputs, { way }: Outlook["current"], { learned, limits }: Known): LoreAhead | undefined {
  const { character, character: { lore_entries: entries } } = inputs;
  if (!entries.length) return undefined;
  const { connection } = hostReply(way.reply_room, learned, limits);
  const budget = Math.max(LEAST_BUDGET, Math.trunc((connection.context_size - connection.max_tokens - connection.margin) / (connection.token_ratio || 1)));
  const rules = character.card_rules === 2 ? 2 : 1;
  const own = { entries, rules, budget: rules === 2 ? Math.floor(budget / 4) : loreBudget(way, budget), ...names(inputs) };
  const recent = inputs.messages.slice(-LORE_SCAN_MESSAGES);
  return { ...own, recent, held: loreTaken(own, recent) };
}

/** What a message typed for that reply would add to it. */
const typingAhead = ({ used_tokens, budget, parts }: Counted, { price, ratio }: Known, lore: LoreAhead | undefined): EnergyAhead["typing"] => ({
  price: price.price_in / 1_000_000, ratio, room: Math.max(0, budget - used_tokens), story: parts.history, ...(lore ? { lore } : {}),
});

/** The story once one more reply is in it: what the look that follows that reply counts, and leaves unread. */
function withOneMore({ messages, story }: Pick<TurnInputs, "messages" | "story">): Message[] {
  const roles = messages.at(-1)?.role === "user" ? ["assistant"] as const : ["user", "assistant"] as const;
  return [...messages, ...roles.map((role, i): Message => ({
    id: "", conversation_id: story.id, role, content: "", variants: [""], active_index: 0, position: story.last_position + 1 + i, meta: {}, created_at: "",
  }))];
}

/** Everything a person may ask of a conversation next, and the update of its memory that its next reply will set off. `asked`:
 *  what is known of the model asked for, which may not be the one last served: either known to reason, or to need more room,
 *  gives the pass room for it. */
function ahead(id: string, inputs: TurnInputs, entry: Outlook["current"], known: Known, asked: ModelRow | null): EnergyAhead {
  const way = wayFor(inputs.conversation, inputs.settings);
  const { memory } = inputs;
  const to: pass.Asked = { model: askedNow(), limits: known.limits, rows: [known.learned, asked], ratio: known.ratio };
  /** Null when it would ask nothing. */
  const update = (messages: Message[], byHand: boolean): Energy | null => {
    const built = memory && pass.extractionWithin(inputs, memory, messages, way, to);
    return built && pass.passEnergy(built.payload, pass.writesOf(to.rows), way, to, known.price, byHand);
  };
  const merging = memory && pass.condensationOf(inputs, memory);
  const next = withOneMore(inputs);
  const pen = penAsk(inputs, known.learned, known.limits);
  const comes = memory !== null && pass.setsOff(id, inputs.messages, next, memory, inputs.auto_memory);
  const setOff = comes ? update(pass.passWindow(next, null, pass.HOLD_BACK), false) : null;
  // What the page is told is what it says: a pass leaves only after it.
  pass.sayToCome(id, comes);
  // The outlook counts as its model's replies did on average, where this story may be counted otherwise.
  const scale = known.ratio / ratioOf(known.learned);
  const { card, reminders, history } = entry.parts;
  const counted = {
    used_tokens: entry.used_tokens * scale, budget: entry.budget * scale,
    parts: { card: card * scale, reminders: reminders * scale, history: history * scale },
  };
  return {
    reply: replyAhead(entry, counted, known),
    typing: typingAhead(counted, known, loreAhead(inputs, entry, known)),
    // One that heavy waits for the person: no reply sets it off.
    memory: setOff !== null && setOff.likely > HEAVY ? null : setOff,
    pen: energyOfPrompt(pen.payload, FORECAST_WRITES.pen, pen.room, known.price, known.ratio, known.learned),
    remember: update(inputs.messages, true),
    condense: merging && pass.passEnergy(merging.payload, FORECAST_WRITES.condense, way, to, known.price, true),
  };
}

/** What a story's next turn would read under its way and under every other, worked out here as the
 *  server works it out for a conversation with no AI (`outlookWithoutAi`): the host brings the
 *  model, so there is no other AI to count; what its replies taught is counted as the turn counts
 *  it. Its story as a turn reads it (`readInputs`). With it, what each action would take: of what was read
 *  for it, and of the host's list, asked for beside it by a page that has none. */
export const outlook = (id: string, options?: { only?: "current" }): Promise<Outlook> => outlookOf(id, options?.only === "current", true);

/** The conversation's own entry of it, as soon as its story is read: a list that does not come holds up nobody whose reply has
 *  just ended, and who may write the next. */
export const glanceAt = async (id: string): Promise<Outlook["current"]> => (await outlookOf(id, true, false)).current;

async function outlookOf(id: string, onlyCurrent: boolean, waits: boolean): Promise<Outlook> {
  const guessed = askedNow();
  const guess = readLearned(guessed);
  const [inputs] = await Promise.all([readInputs(id), forecastPrice(guessed, waits)]);
  // That list may have come meanwhile, and name another.
  const model = askedNow();
  const row = model === guessed ? guess : readLearned(model);
  const { served, learned } = await learnedFor(inputs.messages, model, row);
  const limits = limitsNow(model);
  const read: Outlook = outlookWithoutAi(inputs, inputs.conversation, {
    onlyCurrent, passages: PASSAGES_AVAILABLE, window: limits.window,
    given: (room) => hostReply(room, learned, limits),
  });
  const call = { model_id: model, model: served };
  const known: Known = {
    learned, limits, price: priceNow(served), ratio: ratioIn(inputs.messages, call, learned), lately: wroteLately(inputs.messages, call, REPLIES_LOOKED_AT),
  };
  const energy = ahead(id, inputs, read.current, known, await row);
  return { ...read, current: { ...read.current, energy } };
}

/** What a card asked for now would take, from the brief as it is typed and what is written of the card. */
async function card({ prompt, kind, existing }: Parameters<NonNullable<DataSource["energy"]>["card"]>[0]): Promise<Energy> {
  const price = await forecastPrice(askedNow());
  const { payload, learned, maxTokens } = await cardAsk({ prompt, kind, existing });
  return energyOfPrompt(payload, FORECAST_WRITES.card, maxTokens, price, ratioOf(learned), learned);
}

/** What an automatic update takes under the way offered: for whoever sets the memory, in no story. Of replies and updates as
 *  long as those of the model were, or as they were on the platform until it has some. */
async function update(): Promise<Energy> {
  const price = await forecastPrice(askedNow());
  const model = askedNow();
  const [way, learned] = await Promise.all([wayOffered(), readLearned(model)]);
  const limits = limitsNow(model);
  const reader = readerOf({ learned, limits, price, ratio: ratioOf(learned), lately: [] });
  const length = way.reply_length;
  const reply = lengthGuessed(reader) ? (REPLY_MEASURED * REPLY_GUESS[length]) / REPLY_GUESS.medium
    // What a pass reads of it is its words, without the thinking before them.
    : Math.max(REPLY_MEASURED, replyTokensOf(reader, length) - (reader.thinkingTokens ?? 0));
  const { first } = pass.roomsFor({ system: "", messages: [] }, way, { model, limits, rows: [learned] });
  return energyOf(PASS_READS + EXCHANGES_A_PASS * (TYPED + reply), pass.writesOf([learned]) + thinkingTaken(learned ?? {}), first, price);
}

export const energy: NonNullable<DataSource["energy"]> = {
  card,
  update,
  left: async (options) => (await quotaOf(options))?.remainingCU ?? null,
  onUpdate: pass.onUpdate,
};
