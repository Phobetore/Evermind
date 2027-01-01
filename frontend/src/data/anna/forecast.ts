/** What each action will take of the person's Energy, said before it is asked for: the prompt its call will be made of,
 *  built by the same functions, the words a model most often writes for it, and the price the host's list gives. And
 *  what a story's next turn would read, which all of it is worked out beside. Nothing here asks a model for anything. */
import { outlookWithoutAi } from "@/engine/outlook";
import { wayFor } from "@/engine/ways";
import { HEAVY, TYPED } from "@/lib/energy";
import { estimateOfEntry, REPLY_GUESS, type Reader } from "@/lib/estimate";
import type { Energy, EnergyAhead, Message, Outlook } from "@/types";
import type { DataSource } from "../contract";
import { cardAsk } from "./assist";
import { askedNow, forecastPrice, limitsNow, priceNow, quotaOf, type Price } from "./catalog";
import { energyOf, energyOfPrompt, FORECAST_WRITES } from "./foreseen";
import { readLearned } from "./hostModel";
import { marginFor, measuredReplies, thinkingTaken, type ModelRow } from "./learning";
import { hostReply, type Limits } from "./model";
import * as pass from "./pass";
import { learnedFor, penAsk, readInputs, wayOffered, type TurnInputs } from "./prompt";
import { PASSAGES_AVAILABLE } from "./ways";

/** What a pass reads beside the turns: its instructions, the summary and the facts of a story that has some. */
const PASS_READS = 2_900;
/** Replies between two automatic updates, and so the exchanges each reads: the newest messages, half of them replies,
 *  are left for the next. */
const EXCHANGES_A_PASS = pass.MAINTENANCE_EVERY - pass.HOLD_BACK / 2;

/** What is known of the model an action will be served by. */
type Known = { learned: ModelRow | null; limits: Limits; price: Price };

/** What the host counts of a prompt for each token the engine estimates, as its replies showed. */
const ratioOf = (learned: ModelRow | null): number => (learned?.token_ratio_n ? learned.token_ratio : null) ?? 1;

/** The host's model as the estimates read an AI, in the one rule every screen of either edition shows a figure by. */
function readerOf({ learned, limits, price }: Known): Reader {
  const model = learned ?? {};
  const { thinking, ...replyTokens } = measuredReplies(model);
  return {
    window: limits.window, margin: marginFor(model, limits.window), ratio: ratioOf(learned),
    reserve: (room) => hostReply(room, learned, limits).connection.max_tokens,
    replyTokens, reasons: model.reasons === 1 ? true : null, thinkingMeasured: thinking !== null, thinkingTokens: thinking,
    // The host says nothing of a cache.
    cached: { short: null, medium: null, long: null }, silent: { short: true, medium: true, long: true },
    pricing: { input: price.price_in, cache: null, output: price.price_out, free: false, varies: false }, paid: null,
  };
}

/** A reply under the story's way, from what the outlook says it would read. */
function replyAhead(entry: Outlook["current"], known: Known): Energy {
  const estimate = estimateOfEntry(readerOf(known), entry.way, entry);
  const likely = estimate.kind === "amount" ? (estimate.fuller ?? estimate.per100) / 100 : 0;
  const { most } = energyOf(entry.used_tokens, 0, hostReply(entry.way.reply_room, known.learned, known.limits).sent, known.price);
  return { likely: Math.min(likely, most), most };
}

/** What a message typed for that reply would add to it. */
const typingAhead = ({ used_tokens, budget, parts }: Outlook["current"], { learned, price }: Known): EnergyAhead["typing"] => ({
  price: price.price_in / 1_000_000, ratio: ratioOf(learned), room: Math.max(0, budget - used_tokens), story: parts.history,
});

/** What a pass or a Condense of this prompt takes; null when it would ask nothing. `asked`: what is known of the model
 *  asked for, which may not be the one last served: either known to reason gives the pass room for it. */
function passAhead(
  prompt: Parameters<typeof pass.roomsFor>[0] | null, writes: number, way: Parameters<typeof pass.roomsFor>[1], known: Known, asked: ModelRow | null,
): Energy | null {
  if (prompt === null) return null;
  const reasoning = pass.reasoningOf([known.learned, asked]);
  const { first } = pass.roomsFor(prompt, way, askedNow(), known.limits, reasoning !== null);
  return energyOfPrompt(prompt, writes, first, known.price, known.learned, reasoning);
}

/** The story once one more reply is in it: what the look that follows that reply counts, and leaves unread. */
function withOneMore({ messages, story }: Pick<TurnInputs, "messages" | "story">): Message[] {
  const roles = messages.at(-1)?.role === "user" ? ["assistant"] as const : ["user", "assistant"] as const;
  return [...messages, ...roles.map((role, i): Message => ({
    id: "", conversation_id: story.id, role, content: "", variants: [""], active_index: 0, position: story.last_position + 1 + i, meta: {}, created_at: "",
  }))];
}

/** Everything a person may ask of a conversation next, and the update of its memory that its next reply will set off. */
function ahead(id: string, inputs: TurnInputs, entry: Outlook["current"], known: Known, asked: ModelRow | null): EnergyAhead {
  const way = wayFor(inputs.conversation, inputs.settings);
  const { memory } = inputs;
  const update = (messages: Message[] | null) =>
    passAhead(memory && messages && (pass.extractionOf(inputs, memory, messages)?.payload ?? null), FORECAST_WRITES.pass, way, known, asked);
  const next = withOneMore(inputs);
  const pen = penAsk(inputs, known.learned, known.limits);
  const comes = memory !== null && pass.setsOff(id, inputs.messages, next, memory, inputs.auto_memory);
  const setOff = comes ? update(pass.passWindow(next, null, pass.HOLD_BACK)) : null;
  // What the page is told is what it says: a pass leaves only after it.
  pass.sayToCome(id, comes);
  return {
    reply: replyAhead(entry, known),
    typing: typingAhead(entry, known),
    // One that heavy waits for the person: no reply sets it off.
    memory: setOff !== null && setOff.likely > HEAVY ? null : setOff,
    pen: energyOfPrompt(pen.payload, FORECAST_WRITES.pen, pen.room, known.price, known.learned),
    remember: update(inputs.messages),
    condense: passAhead(memory && pass.condensationOf(inputs, memory)?.payload || null, FORECAST_WRITES.condense, way, known, asked),
  };
}

/** What a story's next turn would read under its way and under every other, worked out here as the
 *  server works it out for a conversation with no AI (`outlookWithoutAi`): the host brings the
 *  model, so there is no other AI to count; what its replies taught is counted as the turn counts
 *  it. Its story as a turn reads it (`readInputs`). With it, what each action would take: of what was read
 *  for it, and of the host's list, asked for beside it by a page that has none. */
export async function outlook(id: string, options?: { only?: "current" }): Promise<Outlook> {
  const guessed = askedNow();
  const guess = readLearned(guessed);
  const [inputs] = await Promise.all([readInputs(id), forecastPrice(guessed)]);
  // That list may have come meanwhile, and name another.
  const model = askedNow();
  const row = model === guessed ? guess : readLearned(model);
  const { served, learned } = await learnedFor(inputs.messages, model, row);
  const limits = limitsNow(model);
  const read: Outlook = outlookWithoutAi(inputs, inputs.conversation, {
    onlyCurrent: options?.only === "current", passages: PASSAGES_AVAILABLE, window: limits.window,
    given: (room) => hostReply(room, learned, limits),
  });
  const energy = ahead(id, inputs, read.current, { learned, limits, price: priceNow(served) }, await row);
  return { ...read, current: { ...read.current, energy } };
}

/** What a card asked for now would take, from the brief as it is typed and what is written of the card. */
async function card({ prompt, kind, existing }: Parameters<NonNullable<DataSource["energy"]>["card"]>[0]): Promise<Energy> {
  const price = await forecastPrice(askedNow());
  const { payload, learned, maxTokens } = await cardAsk({ prompt, kind, existing });
  return energyOfPrompt(payload, FORECAST_WRITES.card, maxTokens, price, learned);
}

/** What an automatic update takes, on a long story under the way offered: for whoever sets the memory, in no story. */
async function update(): Promise<Energy> {
  const price = await forecastPrice(askedNow());
  const model = askedNow();
  const [way, learned] = await Promise.all([wayOffered(), readLearned(model)]);
  const read = PASS_READS + EXCHANGES_A_PASS * (TYPED + REPLY_GUESS[way.reply_length]);
  const { first } = pass.roomsFor({ system: "", messages: [] }, way, model, limitsNow(model), learned?.reasons === 1);
  return energyOf(read, FORECAST_WRITES.pass + thinkingTaken(learned ?? {}), first, price);
}

export const energy: NonNullable<DataSource["energy"]> = {
  card,
  update,
  left: async (options) => (await quotaOf(options))?.remainingCU ?? null,
  onUpdate: pass.onUpdate,
};
