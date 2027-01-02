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
import { askedNow, forecastPrice, limitsNow, onPrices, priceNow, quotaOf, type Price } from "./catalog";
import { energyOf, energyOfPrompt, FORECAST_WRITES, priceWith, spared, type Foreseen } from "./foreseen";
import { ratioIn, readLearned, wroteLately } from "./hostModel";
import { marginFor, measuredReplies, ratioOf, thinkingTaken, type ModelRow } from "./learning";
import { hostReply, promptOf, promptTokens, type Limits } from "./model";
import * as pass from "./pass";
import { learnedFor, names, penAsk, readInputs, sessionPrompt, STORY_HEADING, turnPrompt, wayOffered, type TurnInputs } from "./prompt";
import { readAgain, sameUpTo, type Prompt } from "./rereads";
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

/** How long after the line that says it an update of the memory leaves, beyond the time that line holds for: a reply is
 *  written first. */
const AFTER_A_REPLY_MS = 60_000;

/** What is known of the model an action will be served by (`served`), and of the story it is asked in: what the host counts of it
 *  for each token the engine estimates (`ratio`), and its newest replies (`lately`). */
type Known = { served: string; learned: ModelRow | null; limits: Limits; price: Price; ratio: number; lately: ReturnType<typeof wroteLately> };

/** The host's model as the estimates read an AI, in the one rule every screen of either edition shows a figure by. */
function readerOf({ learned, limits, price, ratio }: Omit<Known, "served">): Reader {
  const model = learned ?? {};
  const { thinking, ...replyTokens } = measuredReplies(model);
  return {
    window: limits.window, margin: marginFor(model, limits.window), ratio,
    reserve: (room) => hostReply(room, learned, limits).connection.max_tokens,
    replyTokens, reasons: model.reasons === 1 ? true : null, thinkingMeasured: thinking !== null, thinkingTokens: thinking,
    // What the model has just read is counted from the very prompt to come (`againOf`), not as a share of it.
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

/** What a reply would read, counted as the host counts this story. */
type Counted = Pick<Outlook["current"], "used_tokens" | "budget" | "parts">;

/** What the prompt of the next reply spares for its model having just read its beginning: in all (`reply`), and what of that
 *  goes once an entry of the lorebook comes into it or older turns leave it; and for how long that is so. */
type Spares = { reply: number; again?: EnergyAhead["typing"]["again"]; holds: number };

/** The words of a message not typed yet: as many as most have, and none that calls anything. */
const unsaid = (ratio: number) => ".".repeat(Math.ceil((TYPED / ratio) * 3.5));

/** A prompt to come: what it reads (`counted`), and how far it goes before the turns of the story (`older`). */
type Coming = { prompt: Prompt; counted: Counted; older: number };

/** The prompt of the next reply, as the turn will build it. `typed`: the message it answers, not typed yet, whose words are
 *  not counted; null for the reply that the last one still waits for, and for one written again. */
function promptAhead(inputs: TurnInputs, { learned, limits, ratio }: Known, typed: Message | null, lore = inputs.lore_entries): Coming {
  const { payload } = turnPrompt({ ...inputs, lore_entries: lore }, typed ? [...inputs.messages, typed] : inputs.messages, limits, learned);
  const { used_tokens, budget, parts } = payload.stats;
  const its = typed ? estimateTokens(typed.content) + 4 : 0;
  return {
    prompt: promptOf(sessionPrompt(payload, names(inputs))), older: `${payload.system}\n\n${STORY_HEADING}\n\n`.length,
    counted: {
      used_tokens: (used_tokens - its) * ratio, budget: budget * ratio,
      parts: { card: parts!.card * ratio, reminders: parts!.reminders * ratio, history: (parts!.history - its) * ratio },
    },
  };
}

/** The card's lorebook with all of it called, for the prompt made of it to be another from the first place where any entry may
 *  come in. Larger than its share (`room`, in the engine's tokens), it leaves some of them out, and one that is called may
 *  take the place of another: a mark then stands wherever one of them goes. */
function allCalled(entries: TurnInputs["lore_entries"], room: number): TurnInputs["lore_entries"] {
  const called = entries.filter(({ enabled }) => enabled !== false)
    .map((entry) => ({ ...entry, keys: ["..."], secondary_keys: [], selective: false, constant: true }));
  if (called.reduce((sum, { content }) => sum + estimateTokens(content || ""), 0) <= room) return called;
  return [...new Map(called.map((entry) => [`${entry.position} ${entry.depth}`, { ...entry, content: "*" }])).values()];
}

/** What a model that has just read the last prompts of this story will read again of the next. Built as the turn builds it, a
 *  story whose oldest turns leave, a fact added, a summary written over stop it there by themselves. `typed`: the message it
 *  answers, which may call the entries of the lorebook (`lore`) or send older turns away; none for one written again. */
function againOf(inputs: TurnInputs, { prompt, older }: Coming, known: Known, typed?: Message, lore?: LoreAhead): Spares {
  const { served, ratio, price } = known;
  const upTo = (chars?: number) => {
    const { tokens, holds } = readAgain(served, prompt, ratio, { upTo: chars });
    const reply = spared(tokens, price);
    return { reply, holds: reply > 0 ? holds : Infinity };
  };
  const whole = upTo();
  if (whole.reply === 0 || typed === undefined) return whole;
  const entries = lore ? sameUpTo(prompt, promptAhead(inputs, known, typed, allCalled(inputs.lore_entries, lore.budget)).prompt) : Infinity;
  const lost = (chars: number) => whole.reply - upTo(chars).reply;
  return { ...whole, again: { lore: lost(entries), older: lost(older) } };
}

/** A reply under the story's way, from what it would read, less what is spared of it. */
function replyAhead(entry: Outlook["current"], { counted }: Coming, known: Known, spares: Spares): Foreseen {
  const reader = readerOf(known);
  const length = entry.way.reply_length;
  const replyTokens = { ...reader.replyTokens, [length]: replyWrites(reader, length, known) };
  const estimate = estimateOfEntry({ ...reader, replyTokens }, entry.way, { ...entry, ...counted });
  const likely = estimate.kind === "amount" ? (estimate.fuller ?? estimate.per100) / 100 : 0;
  const { most } = energyOf(counted.used_tokens, 0, hostReply(entry.way.reply_room, known.learned, known.limits).sent, known.price);
  const unmeasured = thinkingTaken(known.learned ?? {}) === Infinity;
  return { likely: (unmeasured ? most : Math.min(likely, most)) - spares.reply, most, holds: spares.holds };
}

/** The least budget the engine gives a prompt, whatever the reply keeps. */
const LEAST_BUDGET = 512;

/** What tells which entries of the card's lorebook the message typed would call: what the engine reads to tell it, in the
 *  room it gives them. */
function loreAhead(inputs: TurnInputs, { way }: Outlook["current"], { learned, limits }: Known, typed: Message): LoreAhead | undefined {
  const { character, character: { lore_entries: entries } } = inputs;
  if (!entries.length) return undefined;
  const { connection } = hostReply(way.reply_room, learned, limits);
  const budget = Math.max(LEAST_BUDGET, Math.trunc((connection.context_size - connection.max_tokens - connection.margin) / (connection.token_ratio || 1)));
  const rules = character.card_rules === 2 ? 2 : 1;
  const own = { entries, rules, budget: rules === 2 ? Math.floor(budget / 4) : loreBudget(way, budget), ...names(inputs) };
  const recent = inputs.messages.slice(-LORE_SCAN_MESSAGES);
  // Those the prompt to come carries, its message not typed yet: the oldest turn that is read for them leaves for it.
  return { ...own, recent, held: loreTaken(own, [...recent, typed]) };
}

/** What a message typed for that reply would add to it. */
const typingAhead = ({ used_tokens, budget, parts }: Counted, { price, ratio }: Known, { again }: Spares, lore: LoreAhead | undefined): EnergyAhead["typing"] => ({
  price: price.price_in / 1_000_000, ratio, room: Math.max(0, budget - used_tokens), story: parts.history, ...(again ? { again } : {}), ...(lore ? { lore } : {}),
});

/** What the pen's prompt (`pen`) becomes of a message begun in the box: one of a single letter says where it goes, and the
 *  words it goes with. */
function begunAhead(inputs: TurnInputs, { learned, limits, served, ratio, price }: Known, { payload }: ReturnType<typeof penAsk>): NonNullable<EnergyAhead["typing"]["pen"]> {
  const begun = penAsk(inputs, learned, limits, "x").payload;
  const sparedUpTo = (upTo?: number) => spared(readAgain(served, payload, ratio, { upTo }).tokens, price);
  return { begun: promptTokens(begun) - promptTokens(payload) - 1, again: sparedUpTo() - sparedUpTo(sameUpTo(payload, begun)) };
}

/** A message that is not in the story, `after` its last one by that much. */
const added = ({ id, last_position }: TurnInputs["story"], role: "user" | "assistant", after: number, content: string): Message =>
  ({ id: "", conversation_id: id, role, content, variants: [content], active_index: 0, position: last_position + after, meta: {}, created_at: "" });

/** The story once one more reply is in it: what the look that follows that reply counts, and leaves unread. */
function withOneMore({ messages, story }: Pick<TurnInputs, "messages" | "story">): Message[] {
  const roles = messages.at(-1)?.role === "user" ? ["assistant"] as const : ["user", "assistant"] as const;
  return [...messages, ...roles.map((role, i) => added(story, role, 1 + i, ""))];
}

/** Everything a person may ask of a conversation next, and the update of its memory that its next reply will set off. `asked`:
 *  what is known of the model asked for, which may not be the one last served: either known to reason, or to need more room,
 *  gives the pass room for it. */
function ahead(id: string, inputs: TurnInputs, entry: Outlook["current"], known: Known, asked: ModelRow | null): EnergyAhead {
  const way = wayFor(inputs.conversation, inputs.settings);
  const { memory: kept } = inputs;
  const to: pass.Asked = { model: askedNow(), served: known.served, limits: known.limits, rows: [known.learned, asked], ratio: known.ratio };
  let holds = Infinity;
  /** As it is said: how long it is so goes with all the rest. */
  const say = ({ holds: its, ...energy }: Foreseen): Energy => {
    holds = Math.min(holds, its);
    return energy;
  };
  /** Null when it would ask nothing. */
  const update = (messages: Message[], byHand: boolean): Energy | null => {
    const built = kept && pass.extractionWithin(inputs, kept, messages, way, to);
    return built && say(pass.passEnergy(built.payload, pass.writesOf(to.rows), way, to, known.price, byHand, byHand ? 0 : AFTER_A_REPLY_MS));
  };
  const merging = kept && pass.condensationOf(inputs, kept);
  const next = withOneMore(inputs);
  const pen = penAsk(inputs, known.learned, known.limits);
  const comes = kept !== null && pass.setsOff(id, inputs.messages, next, kept, inputs.auto_memory);
  const setOff = comes ? update(pass.passWindow(next, null, pass.HOLD_BACK), false) : null;
  // One that heavy waits for the person: no reply sets it off.
  const memory = setOff !== null && setOff.likely > HEAVY ? null : setOff;
  // What the page is told is what it says: a pass leaves only after it, and one left out of the line was not said.
  pass.sayToCome(id, memory !== null);
  const { price, ratio, learned } = known;
  const typed = added(inputs.story, "user", 1, unsaid(ratio));
  const coming = promptAhead(inputs, known, typed);
  const lore = loreAhead(inputs, entry, known, typed);
  const spares = againOf(inputs, coming, known, typed, lore);
  /** What the last reply, written again, answers; or the last message, when it still waits for one: a person may also send
   *  another after it, whose prompt is the same only up to that one. */
  const over = inputs.messages.at(-1)?.role === "user" ? inputs
    : inputs.messages.length > 1 ? { ...inputs, messages: inputs.messages.slice(0, -1) } : null;
  const redone = over && promptAhead(over, known, null);
  const said: EnergyAhead = {
    reply: say(replyAhead(entry, coming, known, spares)),
    ...(over && redone ? { redo: say(replyAhead(entry, redone, known, againOf(over, redone, known))) } : {}),
    typing: { ...typingAhead(coming.counted, known, spares, lore), pen: begunAhead(inputs, known, pen) },
    memory,
    pen: say(energyOfPrompt(pen.payload, { writes: FORECAST_WRITES.pen, most: pen.room, price, ratio, reasoning: learned, model: known.served })),
    remember: update(inputs.messages, true),
    condense: merging && say(pass.passEnergy(merging.payload, pass.condenseWrites(to.rows), way, to, price, true)),
  };
  return holds === Infinity ? said : { ...said, holds };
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
    served, learned, limits, price: priceWith(priceNow(served), learned, served), ratio: ratioIn(inputs.messages, call, learned), lately: wroteLately(inputs.messages, call, REPLIES_LOOKED_AT),
  };
  const energy = ahead(id, inputs, read.current, known, await row);
  return { ...read, current: { ...read.current, energy } };
}

/** What a card asked for now would take, from the brief as it is typed and what is written of the card. */
async function card({ prompt, kind, existing }: Parameters<NonNullable<DataSource["energy"]>["card"]>[0]): Promise<Energy> {
  const price = await forecastPrice(askedNow());
  const { payload, model, learned, maxTokens } = await cardAsk({ prompt, kind, existing });
  const { holds, ...energy } = energyOfPrompt(payload, {
    writes: FORECAST_WRITES.card, most: maxTokens, price: priceWith(price, learned, model), ratio: ratioOf(learned), reasoning: learned, model,
  });
  return holds === Infinity ? energy : { ...energy, holds };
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
  return energyOf(PASS_READS + EXCHANGES_A_PASS * (TYPED + reply), pass.writesOf([learned]), first, price);
}

export const energy: NonNullable<DataSource["energy"]> = {
  card,
  update,
  left: async (options) => (await quotaOf(options))?.remainingCU ?? null,
  onUpdate: pass.onUpdate,
  onPrices,
};
