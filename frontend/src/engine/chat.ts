// The prompt of one chat turn and the cleanup of its reply, step for step
// backend/app/prompting/engine.py, with the two rules of a turn that live in
// backend/app/services/chat_service.py: the continue instruction and the automatic
// title. Where Python's behaviour is odd it is kept, not smoothed: `x or y` falls back
// on 0, "" and null alike, `int()` truncates, and a stable sort that ties keeps the
// order it was given, reversed or not.

import { DEFAULT_RP_RULES, SCENARIO_RP_RULES } from "./defaults";
import {
  activated,
  atADepth,
  beforeTheCard,
  depthOf,
  stripDecorators,
  withinBudget,
  type LoreEntrySettings,
} from "./lorebook";
import { isRecord } from "./llmJson";
import { expandMacros, hasOriginalMacro, substitute, substituteOriginal } from "./macros";
import { cutBeforeRepeat, cutRepeat } from "./repeats";
import {
  PY_WS, codePoints, pyLower, pyLstrip, pyMin, pyRstrip, pyStrip, pyUpper, pyWords, sliceCodePoints, stripThought,
} from "./text";
import { estimateTokens } from "./tokens";
import { factsBudget, loreBudget, maxFacts, type Parts, type ReminderFields } from "./ways";

// Python has it in engine.py, beside the reply's cleanup: so does the engine's door.
export { stripThought };

// What the engine reads, not the types of the interface. A text, a list, a mode or a flag
// that is missing or null is read as Python reads it (`x or ""`, `.get(k, default)`), a
// null `enabled` included, which switches an entry off.
//
// What a type cannot say, the data layer that feeds the engine guarantees, as the server's
// schemas and columns do today; on anything else the two engines may part:
// - every number is finite, and positions, indexes, sizes, budgets and counts are whole
//   (INTEGER columns, `int` settings), so never NaN, -0 or a fraction;
// - every string is well formed: no lone surrogate, which the schemas refuse;
// - a row is whole: a key the server always stores (a message's `position`, a fact's
//   `source_position`, both NOT NULL) is there.
// None of this holds for what a model answers, which is any text and is read as Python
// reads it.
export interface PromptCharacter {
  kind?: string | null;
  name?: string | null;
  description?: string | null;
  personality?: string | null;
  scenario?: string | null;
  example_dialogues?: string | null;
  system_prompt?: string | null;
  post_history_instructions?: string | null;
  /** 1, Evermind's rules from before community cards were read whole, when left out. */
  card_rules?: 1 | 2;
  /** The name the model is told on the rules of community cards, when it says something. */
  nickname?: string;
  /** Said among the turns at its depth, 4 when left out, on the rules of community cards. */
  character_note?: string | null;
  character_note_depth?: number | null;
  /** Kept with the card, but not followed: the note always goes in a turn of the player's. */
  character_note_role?: string | null;
}

export interface PromptPersona {
  name?: string | null;
  description?: string | null;
}

export interface PromptConversation {
  /** Draws the card's random choices on the rules of community cards; "" when left out. */
  id?: string;
  summary?: string | null;
  author_note?: string | null;
}

export interface PromptConnection {
  context_size?: number | null;
  max_tokens?: number | null;
  /** Kept under the window; 200 when left out. */
  margin?: number | null;
  /** The server's count over the engine's estimate; 1 when left out. */
  token_ratio?: number | null;
}

export interface ActiveMessage {
  variants?: string[] | null;
  active_index?: number | null;
}

/** What the server writes in a message's meta that the engine reads: `greeting` is only
 *  ever true, `mode` "narrate" or "ooc". The other keys are the interface's. */
export interface MessageMeta {
  greeting?: boolean;
  mode?: string;
  [key: string]: unknown;
}

export interface PromptMessage extends ActiveMessage {
  role: string;
  position?: number;
  meta?: MessageMeta | null;
}

export interface PromptMemory {
  id?: string | null;
  content?: string | null;
  is_pinned?: boolean | null;
  /** "user" for a fact written by hand, which reaches the prompt even when its turn does. */
  source?: string | null;
  source_position?: number;
}

export interface PromptLoreEntry extends LoreEntrySettings {
  keys?: string[] | null;
  content?: string | null;
  enabled?: boolean | null;
}

/** A turn recalled from earlier in the story. Its text is `content`; a character's also says, by
 *  its `meta` and `active_index`, whether it was stopped for repeating itself. */
export interface PromptPassage extends ActiveMessage {
  role?: string | null;
  content?: string | null;
  position?: number | null;
  meta?: MessageMeta | null;
}

/** The arguments of Python's `build_chat_payload`, by the same names. */
export interface ChatInput {
  character: PromptCharacter;
  persona: PromptPersona | null;
  conversation: PromptConversation | null;
  messages: readonly PromptMessage[];
  connection: PromptConnection;
  global_instructions?: string;
  memories?: readonly PromptMemory[] | null;
  lore_entries?: readonly PromptLoreEntry[] | null;
  reply_length?: string | null;
  history_limit?: number;
  relevance_scores?: Record<string, number> | null;
  retrieved_passages?: readonly PromptPassage[] | null;
  fold_leading_assistant?: boolean;
  /** False leaves out what the card says to the character among the turns (its note, its
   *  entries at a depth): the ghostwriter, who writes as the player, has no use for them. */
  insertions?: boolean;
  /** A way of playing's six reminder fields (ways.ts); left out, the figures from before ways
   *  existed. Given, the stats also say what the card, the reminders and the story each take
   *  of what is used. */
  reminders?: ReminderFields | null;
  /** True: the stats also name the facts shown, by their ids, for a reply to keep what was sent
   *  with it. */
  fact_ids?: boolean;
  /** True: the turns end on the instruction that continues a reply, which is told the most it
   *  may add rather than the length of a reply. */
  continuing?: boolean;
}

/** What the builder reports about the prompt it made: the first six are shown, the last
 *  two decide which old passages recall may add. */
export interface PromptStats {
  used_tokens: number;
  budget: number;
  context_size: number;
  messages_included: number;
  messages_total: number;
  lore_matched: number;
  /** The position of the oldest turn in the prompt, 0 when there is none. */
  oldest_visible: number;
  /** The `source_position` of each fact shown, null for a fact with none. */
  fact_positions: (number | null)[];
  /** Only when asked for: the id of each fact shown, in the same order, null for one with none. */
  fact_ids?: (string | null)[];
  /** Only when a way's reminders are given: card + reminders + history = used_tokens. */
  parts?: Parts;
}

export interface PromptPayload<S = PromptStats> {
  system: string;
  messages: { role: string; content: string }[];
  stop: string[];
  post_history: string;
  stats: S;
}

// Enough for what someone marked, without another wall of text.
const MAX_PINNED_RESTATED = 8;

// Said again at generation time, since a rule weighs less the further back it is. In two
// parts: who to play, which a card's own instructions after the story replace, and the
// guardrails, which stay whatever the card says. The first part takes the place of {{original}}
// in a card's post-history instructions, and the page shows it there as the model reads it.
export const ROLE_REMINDER = "Stay in character as {{char}}. Write only {{char}}'s next turn.";
const GUARDRAILS =
  "Every line of dialogue and every action must be a COMPLETE sentence — never leave " +
  "{{char}} trailing off mid-thought as a tic, and never END your reply on an " +
  "unfinished line or a lone word followed by '...'. Do NOT reuse phrasings, " +
  "images or sentence structures from your recent replies — especially not " +
  "how they ended; vary them. Move the scene forward with something new. " +
  "Never write or decide {{user}}'s actions.";
const POST_HISTORY_REMINDER = `[${ROLE_REMINDER} ${GUARDRAILS}]`;

// SillyTavern's separator of example dialogues, whatever its case: spelled out in classes, as
// in macros.ts, since Python's IGNORECASE also takes U+017F (long s) for an "s".
const EXAMPLE_START = /<[sSſ][tT][aA][rR][tT]>/;
const EXAMPLE_SEPARATOR = "\n\n***\n\n";
const EXAMPLES_HEADER = "### EXAMPLE OF HOW YOU WRITE\n(style reference only — never quote or reuse verbatim)\n";

const BUDGET_MARGIN = 200;
const SYSTEM_SHARE_BEFORE_DROPPING_EXAMPLES = 0.6;
const MAX_FACTS = 60; // so that a long story cannot crowd out the card
const FACTS_TOKEN_BUDGET = 700; // floor, used on tiny contexts
/** The newest turns whose words call the entries of a lorebook. */
export const LORE_SCAN_MESSAGES = 6;
const LORE_TOKEN_BUDGET = 800;
const NOTE_DEPTH = 4; // CharacterIn's default, for a character that says nothing of it

/** The instruction a continuation sends as the player's turn, after the reply it extends. */
export const CONTINUE_INSTRUCTION =
  "[Your previous reply was cut off. Write only what comes next, as if your words were glued " +
  "to its last word: do not repeat any of it, do not start a new reply, and use the capitals " +
  "and punctuation that fit where it stopped.]";

/** Python's `sorted(items, key=key, reverse=reverse)`. Stable both ways: equal keys keep
 *  the order they came in, even reversed. The keys are compared, never subtracted, so
 *  that two facts with no score, both Infinity, tie rather than give NaN. */
function sortedBy<T>(items: readonly T[], key: (item: T) => number, reverse = false): T[] {
  const keyed = items.map((item) => ({ item, key: key(item) }));
  const sign = reverse ? -1 : 1;
  keyed.sort((a, b) => (a.key < b.key ? -sign : a.key > b.key ? sign : 0));
  return keyed.map((entry) => entry.item);
}

function activeIndex(message: ActiveMessage): number {
  const count = message.variants?.length || 1;
  const index = message.active_index || 0;
  return index >= 0 && index < count ? index : count - 1;
}

export function activeContent(message: ActiveMessage): string {
  const variants = message.variants?.length ? message.variants : [""];
  return variants[activeIndex(message)];
}

// What each of the texts read last is sent as, the most recent kept, as Python's lru_cache keeps
// them: every turn of the window is read at each build, and a turn builds several times.
const SENT_KEPT = 1024;
const sentCuts = new Map<string, string>();

/** A character's text as a model is sent it: without its repeat, back to the sentence before it,
 *  or its first time once when it repeats from its first word, never empty. Read once for each
 *  text; a text that does not loop is read once in all. `||`, not `??`: an empty cut goes on to
 *  the next. */
function cutToSend(text: string): string {
  let sent = sentCuts.get(text);
  if (sent === undefined) {
    const cut = cutBeforeRepeat(text);
    sent = cut === null ? text : cut || cutRepeat(text) || text;
    if (sentCuts.size >= SENT_KEPT) sentCuts.delete(sentCuts.keys().next().value as string);
  } else {
    sentCuts.delete(text);
  }
  sentCuts.set(text, sent);
  return sent;
}

/** What a model is sent of a character's turn (or of a passage of one recalled) whose stored text
 *  is `text`, in the card's voice (`cardText`): a reply that loops makes every reply after it
 *  loop, so a loop is never sent back. A version stopped for repeating itself sends what its stop
 *  left to send (`meta.repeated`), for as long as its text opens with it: its stored text keeps the
 *  first time of the repeat, which no longer tells a loop. That is read on the stored text, which
 *  it was cut from, before a marker is resolved or a name put in; any other text is cut once they
 *  are, as the model reads it. The stored text itself never changes. */
function sentText(
  message: ActiveMessage & { meta?: MessageMeta | null },
  text: string,
  cardText: (text: string) => string = (same) => same,
): string {
  const repeated = message.meta?.repeated;
  const mark = isRecord(repeated) ? repeated[String(activeIndex(message))] : undefined;
  const sent = isRecord(mark) ? mark.sent : undefined;
  if (typeof sent === "string" && sent && text.startsWith(sent)) return cardText(sent);
  return cutToSend(cardText(text));
}

export function isOutOfCharacter(message: { meta?: MessageMeta | null }): boolean {
  return message.meta?.mode === "ooc";
}

/** Whether the card follows the rules of community cards (2) rather than Evermind's own. */
const onCardRules = (character: PromptCharacter) => (character.card_rules || 1) === 2;

/** The name the model is told: the nickname on the card rules, when there is one. */
export function speakingName(character: PromptCharacter): string {
  if (onCardRules(character)) {
    const nickname = pyStrip(character.nickname ?? "");
    if (nickname) return nickname;
  }
  return character.name || "Character";
}

/** What opens a story: the card's names and rules, its greeting and its alternates. */
export interface GreetingCard extends PromptCharacter {
  greeting?: string | null;
  alternate_greetings?: string[];
}

/** The variants of a new conversation's first message, from the card's greeting and its
 *  alternates, the blank ones left out; none when nothing is left. */
export function openingGreetings(character: GreetingCard, personaName: string | null, convoId: string): string[] {
  return rankedOpenings(character, personaName, convoId).map(([, text]) => text);
}

/** Which of `openingGreetings` a new conversation starts on: the one from the card's opening
 *  `opening` (0 its greeting, n its n-th alternate), the one shown when it was started. One the
 *  blank ones left out, or one the card does not have: the first. */
export function openingVariant(character: GreetingCard, personaName: string | null, convoId: string, opening: number): number {
  const at = rankedOpenings(character, personaName, convoId).findIndex(([rank]) => rank === opening);
  return at === -1 ? 0 : at;
}

/** The variants of a new conversation's first message, each with its rank on the card. */
function rankedOpenings(character: GreetingCard, personaName: string | null, convoId: string): [number, string][] {
  const greetings = [character.greeting, ...(character.alternate_greetings ?? [])]
    .map((g, rank): [number, string | null | undefined] => [rank, g])
    .filter((pair): pair is [number, string] => !!pair[1] && pyStrip(pair[1]) !== "");
  if (!greetings.length) return [];
  const userName = personaName || "User";
  const charName = speakingName(character);
  // On the rules of community cards the markers are resolved once, with the conversation's id as
  // the turns draw them, and a greeting they leave blank is dropped: the story would otherwise
  // open on a turn that says nothing.
  if (onCardRules(character)) {
    return greetings
      .map(([rank, g]): [number, string] => [rank, expandMacros(g, charName, userName, convoId)])
      .filter(([, v]) => pyStrip(v) !== "");
  }
  return greetings.map(([rank, g]) => [rank, substitute(g, charName, userName)]);
}

/** The example dialogues as blocks, as SillyTavern reads them: split on <START> whatever its
 *  case, the text before the first one a block too, each stripped, the empty ones left out. */
export function splitExamples(text: string): string[] {
  return text.split(EXAMPLE_START).map(pyStrip).filter(Boolean);
}

/** Which facts get injected: pinned always survive, the rest fill the budget by relevance
 *  when scores are given, a fact with no vector yet first, else newest-first (recency).
 *  Returned oldest-first for chronological reading. `maxFacts` null: as many as the budget
 *  holds. */
export function selectFacts<M extends PromptMemory>(
  memories: readonly M[],
  tokenBudget: number = FACTS_TOKEN_BUDGET,
  relevanceScores: Record<string, number> | null = null,
  maxFacts: number | null = MAX_FACTS,
): M[] {
  const pinned = memories.filter((m) => m.is_pinned);
  const loose = memories.filter((m) => !m.is_pinned);
  const position = (m: M) => m.source_position ?? 0;
  // Own keys only: an id such as "constructor" has no score of its own.
  const score = (m: M, scores: Record<string, number>) =>
    typeof m.id === "string" && Object.hasOwn(scores, m.id) ? scores[m.id] : Infinity;
  const others =
    relevanceScores != null
      ? sortedBy(loose, (m) => score(m, relevanceScores), true)
      : sortedBy(loose, position, true);

  const kept: M[] = [];
  let budget = tokenBudget;
  for (const memory of [...pinned, ...others]) {
    if (maxFacts !== null && kept.length >= maxFacts) break;
    const cost = estimateTokens(memory.content || "");
    if (!memory.is_pinned && cost > budget) continue;
    budget -= cost;
    kept.push(memory);
  }
  return sortedBy(kept, position);
}

function formatFacts(
  memories: readonly PromptMemory[],
  tokenBudget: number,
  relevanceScores: Record<string, number> | null,
  maxFacts: number | null,
): string {
  return selectFacts(memories, tokenBudget, relevanceScores, maxFacts)
    .map((memory) => {
      const position = memory.source_position || 0;
      const prefix = position ? `(turn ${position}) ` : "";
      return `- ${prefix}${pyStrip(memory.content || "")}`;
    })
    .join("\n");
}

/** Entries whose keywords appear in the recent turns, whatever the case, in the
 *  lorebook's order, within the lore token budget. */
function matchLoreBeforeCards<E extends PromptLoreEntry>(
  entries: readonly E[],
  messages: readonly PromptMessage[],
  loreBudget: number,
): E[] {
  if (!entries.length) return [];
  const recent = sortedBy(messages, (m) => m.position ?? 0).slice(-LORE_SCAN_MESSAGES);
  const text = pyLower(recent.map(activeContent).join("\n"));

  const matched = entries.filter(
    (entry) =>
      (entry.enabled === undefined || entry.enabled) &&
      (entry.keys || []).some((key) => key && text.includes(pyLower(key))),
  );
  const kept: E[] = [];
  let budget = loreBudget;
  for (const entry of matched) {
    const cost = estimateTokens(entry.content || "");
    if (cost > budget) continue;
    budget -= cost;
    kept.push(entry);
  }
  return kept;
}

/** The lorebook entries that reach the prompt. Rules 1, Evermind's from before community
 *  cards were read whole, are kept as they were, so that an older card gives the prompt it
 *  gave; rules 2 are those the cards are written for (lorebook.ts). */
export function matchLore<E extends PromptLoreEntry>(
  entries: readonly E[],
  messages: readonly PromptMessage[],
  rules = 1,
  budget = LORE_TOKEN_BUDGET,
  charName = "Character",
  userName = "User",
): E[] {
  if (rules !== 2) return matchLoreBeforeCards(entries, messages, budget);
  if (!entries.length) return [];
  const recent = sortedBy(messages, (m) => m.position ?? 0).slice(-LORE_SCAN_MESSAGES);
  // Each turn under the name of who speaks, as SillyTavern reads them: a key {{char}} then
  // fires on any of the character's turns, as the cards expect.
  const scan = recent.map((m) => `${m.role === "assistant" ? charName : userName}: ${activeContent(m)}`).join("\n");

  const fired = activated(entries, scan, charName, userName).map((entry) => ({
    ...entry,
    content: stripDecorators(entry.content || ""),
  }));
  // An entry that is only decorators, or blank, has nothing for the model: kept, it would
  // leave a heading with nothing under it, or an empty gap between two entries.
  return withinBudget(
    fired.filter((entry) => pyStrip(entry.content)),
    budget,
  );
}

interface SystemParts {
  character: PromptCharacter;
  persona: PromptPersona | null;
  summary: string;
  globalInstructions: string;
  /** The examples as they are sent, "" for none. */
  examples: string;
  charName: string;
  userName: string;
  memories: readonly PromptMemory[] | null;
  lore: readonly PromptLoreEntry[];
  loreBefore: readonly PromptLoreEntry[];
  factsBudget: number;
  maxFacts: number | null;
  relevanceScores: Record<string, number> | null;
  passages: readonly PromptPassage[] | null;
  /** What the card's own fields go through first: their markers resolved on the rules of
   *  community cards, left as they are on Evermind's own. */
  cardText: (text: string) => string;
}

/** The system prompt, and what its reminders cost (the lorebook, the facts, the past
 *  passages), each as it is written there. */
function buildSystem(parts: SystemParts): { system: string; reminders: number } {
  const { character, persona, summary, globalInstructions, examples, charName, userName } = parts;
  const { memories, lore, loreBefore, factsBudget, maxFacts, relevanceScores, passages, cardText } = parts;
  const isScenario = character.kind === "scenario";
  const sections: string[] = [];
  const reminders: string[] = [];
  const reminder = (text: string) => {
    reminders.push(text);
    sections.push(text);
  };

  sections.push(
    isScenario
      ? `You are running "${charName}", an immersive roleplay scenario, for ${userName}.`
      : `You are ${charName} in an endless immersive roleplay with ${userName}.`,
  );

  if (loreBefore.length) {
    const block = loreBefore.map((entry) => pyStrip(entry.content || "")).join("\n\n");
    reminder(`### WORLD KNOWLEDGE (background)\n${block}`);
  }

  const identity: string[] = [];
  const description = cardText(character.description || "");
  const personality = cardText(character.personality || "");
  const scenario = cardText(character.scenario || "");
  if (description) identity.push(description);
  if (personality) {
    const label = isScenario ? "Tone and themes" : `${charName}'s personality`;
    identity.push(`${label}: ${personality}`);
  }
  if (scenario) identity.push(`Current scenario: ${scenario}`);
  if (identity.length) {
    const header = isScenario ? "SCENARIO" : `ABOUT ${pyUpper(charName)}`;
    sections.push(`### ${header}\n` + identity.join("\n\n"));
  }

  if (persona && (persona.name || persona.description)) {
    const body = persona.description || "";
    sections.push(pyRstrip(`### ABOUT ${pyUpper(userName)} (the player's character)\n${body}`));
  }

  if (summary) sections.push(`### STORY SO FAR\n${summary}`);

  if (lore.length) {
    const loreBlock = lore.map((entry) => pyStrip(entry.content || "")).join("\n\n");
    reminder(`### WORLD KNOWLEDGE (relevant to the current scene)\n${loreBlock}`);
  }

  if (memories?.length) {
    const facts = formatFacts(memories, factsBudget, relevanceScores, maxFacts);
    if (facts) {
      reminder(
        "### ESTABLISHED FACTS (hard canon — never contradict these, " +
          `${charName} never forgets them)\n${facts}`,
      );
    }
  }

  if (passages?.length) {
    const lines = sortedBy(passages, (p) => p.position || 0).map((p) => {
      const character = p.role === "assistant";
      const said = character ? sentText(p, p.content || "") : p.content || "";
      return `(turn ${p.position || 0}) ${character ? charName : userName}: ${pyStrip(said)}`;
    });
    reminder(
      "### RELEVANT PAST (verbatim excerpts retrieved from earlier in this " +
        `story — may repeat; ${charName} recalls these)\n` +
        lines.join("\n"),
    );
  }

  if (examples) sections.push(EXAMPLES_HEADER + examples);

  const defaultRules = isScenario ? SCENARIO_RP_RULES : DEFAULT_RP_RULES;
  let cardPrompt = pyStrip(character.system_prompt || "");
  if (cardPrompt) {
    cardPrompt = pyStrip(
      cardText(hasOriginalMacro(cardPrompt) ? substituteOriginal(cardPrompt, defaultRules) : cardPrompt),
    );
  }
  // A prompt its markers leave blank, a comment alone, is no prompt: without the default rules
  // the model would get no rules at all.
  sections.push(cardPrompt || defaultRules);

  if (pyStrip(globalInstructions)) {
    sections.push(`### PLAYER'S STANDING INSTRUCTIONS\n${pyStrip(globalInstructions)}`);
  }

  return {
    system: substitute(sections.join("\n\n"), charName, userName),
    reminders: reminders.reduce((sum, text) => sum + estimateTokens(substitute(text, charName, userName)), 0),
  };
}

// The length a way asks for, in words: read last, a count of words is kept better than a
// description at the head of the prompt, and the same whatever the length of the story. A bound,
// not a range: a model keeps to "at most" and runs past the top of "about".
// A Map, not an object: "constructor" is no length.
const LENGTH_LINES = new Map([
  ["short", "[Length: one tight paragraph, at most 100 words.]"],
  ["medium", "[Length: 1 to 3 paragraphs, at most 250 words.]"],
  [
    "long",
    "[Length: 3 to 5 rich paragraphs, at most 500 words, still ending on something " +
      "{{user}} can react to.]",
  ],
]);
// What a continuation may add, by the same length: told nothing, or a whole reply's count, it
// writes a second reply's worth after the first.
const CONTINUE_LENGTH_LINES = new Map([
  ["short", "[Length: at most 60 more words.]"],
  ["medium", "[Length: at most 150 more words.]"],
  ["long", "[Length: at most 300 more words.]"],
]);

interface Turn {
  role: string;
  content: string;
  position: number;
}

/** What is said among the turns, by depth: the character's note, then the entries at that
 *  depth in the order they are placed, as one text. It is marked as not the player's, since
 *  it goes in one of the player's turns: unmarked, a card could speak in the player's voice,
 *  and a reminder written as an order would read as something the player said. */
function textsAtDepths(
  note: string,
  noteDepth: number,
  entries: readonly PromptLoreEntry[],
  charName: string,
  userName: string,
): Map<number, string> {
  const parts = new Map<number, string[]>();
  if (note) parts.set(noteDepth, [note]);
  for (const entry of entries) {
    const depth = depthOf(entry);
    const texts = parts.get(depth) ?? [];
    texts.push(pyStrip(entry.content || ""));
    parts.set(depth, texts);
  }
  const marked = new Map<number, string>();
  for (const [depth, texts] of parts) {
    marked.set(
      depth,
      `[Note for the story, not written by ${userName}: ` + substitute(texts.join("\n"), charName, userName) + "]",
    );
  }
  return marked;
}

/** Puts each text in a turn of the player's, as near its depth as one is, and returns those
 *  that open the closing block instead, the deepest first. No message is ever added: local
 *  models drop or move a system message in the middle of the story and want the turns to
 *  alternate, and Anthropic's API takes none there.
 *
 *  Depth d is the point before the last d turns sent. The text opens the turn just after the
 *  point when that is the player's, else ends the one just before it; between two of the
 *  character's turns, it opens the player's next turn, else ends the player's last one.
 *  Depth 0, or a story with no turn of the player's, opens the closing block, which keeps
 *  the guardrails after it. The instruction to continue a reply is a turn sent like any
 *  other, so while a reply is continued every depth sits one turn nearer the end. */
function placeAtDepths(turns: { role: string; content: string }[], texts: Map<number, string>): string[] {
  const count = turns.length;
  const isPlayer = (i: number) => turns[i].role === "user";
  // The player's first turn at or after each index, and last turn before it: one pass each,
  // however many depths there are.
  const nextPlayer: (number | null)[] = new Array(count + 1).fill(null);
  for (let i = count - 1; i >= 0; i--) nextPlayer[i] = isPlayer(i) ? i : nextPlayer[i + 1];
  const lastPlayer: (number | null)[] = new Array(count + 1).fill(null);
  for (let i = 0; i < count; i++) lastPlayer[i + 1] = isPlayer(i) ? i : lastPlayer[i];

  const heads: string[][] = turns.map(() => []);
  const tails: string[][] = turns.map(() => []);
  const closing: string[] = [];
  // Deepest first, so that two texts in one turn keep their order in the story.
  for (const depth of [...texts.keys()].sort((a, b) => b - a)) {
    const text = texts.get(depth) as string;
    const point = count - Math.min(depth, count);
    const next = nextPlayer[point];
    const last = lastPlayer[point];
    if (depth === 0) closing.push(text);
    else if (point < count && isPlayer(point)) heads[point].push(text);
    else if (point > 0 && isPlayer(point - 1)) tails[point - 1].push(text);
    else if (next !== null) heads[next].push(text);
    else if (last !== null) tails[last].push(text);
    else closing.push(text);
  }
  turns.forEach((turn, i) => {
    if (heads[i].length || tails[i].length) {
      turn.content = [...heads[i], turn.content, ...tails[i]].join("\n\n");
    }
  });
  return closing;
}

/** Python's `min((t["position"] for t in turns), default=fallback)`. */
const oldestPosition = (turns: readonly Turn[], fallback: number) =>
  pyMin(turns.map((turn) => turn.position), fallback);

/** Python's `int()` of a number: no -0, which a strict comparison tells from 0. */
const int = (n: number) => Math.trunc(n) + 0;

export function buildChatPayload(input: ChatInput): PromptPayload {
  const { character, persona, conversation, messages, connection } = input;
  const memories = input.memories ?? null;
  const historyLimit = input.history_limit ?? 0;
  const relevanceScores = input.relevance_scores ?? null;
  const passages = input.retrieved_passages ?? null;
  const globalInstructions = input.global_instructions ?? "";

  const charName = speakingName(character);
  const userName = persona?.name || "User";
  const summary = conversation?.summary || "";
  const cardRules = onCardRules(character);
  // The conversation draws the card's random choices: the same text gives the same choice in
  // every turn of one story, and may give another in the next story.
  const seed = conversation?.id || "";
  /** What the card says, its markers resolved on the rules of community cards. The player's
   *  own texts never go through this: they keep only the names put in. */
  // The system prompt is built several times while the examples are fitted, and the turns
  // twice: each text of the card is resolved once, since resolving reads the whole text and a
  // card's description can run to megabytes.
  const resolvedTexts = new Map<string, string>();
  const cardText = (text: string) => {
    if (!cardRules) return text;
    let resolved = resolvedTexts.get(text);
    if (resolved === undefined) {
      resolved = expandMacros(text, charName, userName, seed);
      resolvedTexts.set(text, resolved);
    }
    return resolved;
  };

  const contextSize = int(connection.context_size || 8192);
  const maxTokens = int(connection.max_tokens || 1024);
  const margin = connection.margin ?? BUDGET_MARGIN;
  const ratio = connection.token_ratio || 1;
  const budget = Math.max(512, int((contextSize - maxTokens - margin) / ratio));
  const reminders = input.reminders ?? null;

  // A card keeps the rules it was made with until its owner agrees to have it read again.
  // On those of community cards the lorebook has a share of the prompt, not a fixed amount,
  // and an entry can go before the character's definition or among the turns, as the note
  // to the character does.
  let lore: PromptLoreEntry[];
  let loreBefore: PromptLoreEntry[] = [];
  let atDepth: PromptLoreEntry[] = [];
  let depthTexts = new Map<number, string>();
  if (cardRules) {
    // Resolved once they fire, since the keys are read on the turns as they are; an entry its
    // markers leave blank has nothing for the model, as one of decorators alone.
    const matched = matchLore(input.lore_entries ?? [], messages, 2, Math.floor(budget / 4), charName, userName)
      .map((entry) => ({ ...entry, content: cardText(entry.content || "") }))
      .filter((entry) => pyStrip(entry.content));
    loreBefore = matched.filter((entry) => beforeTheCard(entry));
    lore = matched.filter((entry) => !beforeTheCard(entry) && !atADepth(entry));
    if (input.insertions ?? true) {
      atDepth = matched.filter((entry) => atADepth(entry));
      const note = pyStrip(cardText(character.character_note || ""));
      depthTexts = textsAtDepths(note, character.character_note_depth ?? NOTE_DEPTH, atDepth, charName, userName);
    }
  } else {
    lore = matchLore(input.lore_entries ?? [], messages, 1, loreBudget(reminders, budget));
  }
  // Said among the turns or in the closing block, these texts take their room from the story.
  let depthCost = 0;
  for (const text of depthTexts.values()) depthCost += estimateTokens(text);

  // What the model reads last carries the most weight.
  const postBits: string[] = [];
  const cardNote = pyStrip(character.post_history_instructions || "");
  if (cardNote && !cardRules) postBits.push(cardNote);
  const pinned = (memories ?? []).filter((m) => m.is_pinned);
  let restatedCost = 0;
  if (pinned.length) {
    const lines = pinned
      .slice(0, MAX_PINNED_RESTATED)
      .map((m) => `- ${pyStrip(m.content || "")}`)
      .join("\n");
    const restated = `[Still true, and ${charName} has not forgotten any of it:\n${lines}]`;
    postBits.push(restated);
    // A fact said again is still a reminder, wherever it is said.
    restatedCost = estimateTokens(substitute(restated, charName, userName));
  }
  // Before the scene directive, which the player wrote and which wins when it says otherwise.
  // Null asks for no length; left out, the medium one. A continuation reads the most it may add.
  const lines = input.continuing ? CONTINUE_LENGTH_LINES : LENGTH_LINES;
  const lengthLine = input.reply_length === null ? undefined : lines.get(input.reply_length ?? "medium");
  if (lengthLine) postBits.push(lengthLine);
  const sceneDirective = pyStrip(conversation?.author_note || "");
  if (sceneDirective) postBits.push(`[Scene directive from ${userName}]: ${sceneDirective}`);
  // Instructions their markers leave blank, a comment alone, are none: the reminder of who to
  // play stays.
  const inPlaceOfReminder =
    cardNote && cardRules ? pyStrip(cardText(substituteOriginal(cardNote, ROLE_REMINDER))) : "";
  if (inPlaceOfReminder) {
    // As the cards are written for: their instructions take the place of the reminder of who
    // to play, which {{original}} brings back, and the guardrails still come last.
    postBits.push(inPlaceOfReminder);
    postBits.push(`[${GUARDRAILS}]`);
  } else {
    postBits.push(POST_HISTORY_REMINDER);
  }
  let postHistory = substitute(postBits.join("\n\n"), charName, userName);

  const factsRoom = factsBudget(reminders, budget);
  const factsAtMost = maxFacts(reminders);

  // Newest first, the newest always kept, then reversed to read oldest first.
  const renderTurns = (room: number): Turn[] => {
    let remaining = room;
    const ordered = sortedBy(messages, (m) => m.position ?? 0);
    const turns: Turn[] = [];
    for (let i = 0; i < ordered.length; i++) {
      if (historyLimit && turns.length >= historyLimit) break;
      const message = ordered[ordered.length - 1 - i];
      // The character's turns speak with the card's voice: a greeting, or a reply that copied
      // one of its markers. The player's keep what was typed, names put in, so that the model
      // never reads a roll the player does not see. A loop is cut once its markers are
      // resolved, as the model would read it.
      const said =
        message.role === "assistant" ? sentText(message, activeContent(message), cardText) : activeContent(message);
      let content = substitute(said, charName, userName);
      // Player message modes: stored raw, marked up only for the model.
      const mode = message.meta?.mode;
      if (mode === "narrate") content = `[Narration] ${content}`;
      else if (mode === "ooc") content = `(OOC: ${content})`;
      const cost = estimateTokens(content) + 4;
      if (i > 0 && cost > remaining) break;
      remaining -= cost;
      turns.push({ role: message.role, content, position: message.position ?? 0 });
    }
    return turns.reverse();
  };

  // On the rules of community cards the examples are blocks, sent without their <START>; on
  // Evermind's own they go as they were written.
  const blocks = cardRules
    ? splitExamples(character.example_dialogues || "")
        .map((part) => pyStrip(cardText(part)))
        .filter(Boolean)
    : [];
  const examples = cardRules ? blocks.join(EXAMPLE_SEPARATOR) : character.example_dialogues || "";

  const systemWith = (sent: string, shown: readonly PromptMemory[] | null) =>
    buildSystem({
      character,
      persona,
      summary,
      globalInstructions,
      examples: sent,
      charName,
      userName,
      memories: shown,
      lore,
      loreBefore,
      factsBudget: factsRoom,
      maxFacts: factsAtMost,
      relevanceScores,
      passages,
      cardText,
    });

  // A fact the model drew from a turn it still sees is left out unless pinned or written
  // by hand: an echo feeds repetition loops. Which turns stay is first estimated with
  // every fact in the system prompt.
  const fits = (system: string) => estimateTokens(system) <= budget * SYSTEM_SHARE_BEFORE_DROPPING_EXAMPLES;

  const everyFact = systemWith(examples, memories).system;
  const provisional = renderTurns(budget - estimateTokens(everyFact) - estimateTokens(postHistory) - depthCost);
  const oldestVisible = oldestPosition(provisional, 0);
  const relevantMemories = (memories ?? []).filter(
    (m) => m.is_pinned || m.source === "user" || (m.source_position || 0) < oldestVisible,
  );
  const factsShown = selectFacts(relevantMemories, factsRoom, relevanceScores, factsAtMost);

  let built = systemWith(examples, relevantMemories);
  if (!fits(built.system)) {
    // On Evermind's own rules the examples go whole or not at all. On those of community cards
    // they are kept a block at a time, in order, for as long as the system prompt fits: it only
    // grows with each block, so the longest prefix that fits is found by halving, in a few
    // builds of the prompt rather than one for each block.
    let kept = 0;
    let over = blocks.length;
    while (over - kept > 1) {
      const middle = Math.floor((kept + over) / 2);
      if (fits(systemWith(blocks.slice(0, middle).join(EXAMPLE_SEPARATOR), relevantMemories).system)) kept = middle;
      else over = middle;
    }
    built = systemWith(blocks.slice(0, kept).join(EXAMPLE_SEPARATOR), relevantMemories);
  }
  let system = built.system;

  const rendered = renderTurns(budget - estimateTokens(system) - estimateTokens(postHistory) - depthCost);
  // The oldest turn actually sent: the estimate above, with every fact, may leave out older ones.
  const visibleOldest = oldestPosition(rendered, oldestVisible);
  const turns = rendered.map(({ role, content }) => ({ role, content }));

  // Some chat templates answer nothing to a conversation that opens on the assistant, as
  // one with a greeting does. Folded into the system prompt, those turns keep every word;
  // only ever as a retry, since the model then reads the opening as instruction rather
  // than as its own voice.
  if (input.fold_leading_assistant && turns.some((t) => t.role !== "assistant")) {
    let leading = 0;
    while (leading < turns.length && turns[leading].role === "assistant") leading++;
    const spoken = turns.splice(0, leading).map((t) => t.content);
    if (spoken.length) {
      const block = spoken.map((s) => `${charName}: ${s}`).join("\n\n");
      system =
        `${system}\n\n### THE SCENE SO FAR ` +
        `(${charName} has already said this aloud; carry on from it ` +
        `rather than repeating it)\n${block}`;
    }
  }

  // The story as sent, before what the card says among its turns is placed in it.
  const history = turns.reduce((sum, t) => sum + estimateTokens(t.content) + 4, 0);

  // Placed in the turns as sent, cut and folded, so that a depth counts what the model reads.
  const closing = placeAtDepths(turns, depthTexts);
  if (closing.length) postHistory = [...closing, postHistory].join("\n\n");

  const used =
    estimateTokens(system) +
    estimateTokens(postHistory) +
    turns.reduce((sum, t) => sum + estimateTokens(t.content) + 4, 0);
  const stats: PromptStats = {
    used_tokens: used,
    budget,
    context_size: contextSize,
    messages_included: turns.length,
    messages_total: messages.length,
    lore_matched: loreBefore.length + lore.length + atDepth.length,
    oldest_visible: visibleOldest,
    fact_positions: factsShown.map((m) => m.source_position ?? null),
  };
  if (input.fact_ids) stats.fact_ids = factsShown.map((m) => m.id ?? null);
  if (reminders !== null) {
    // The entries said among the turns are reminders too; the character's note is the card's.
    const amongTurns = atDepth.reduce(
      (sum, entry) => sum + estimateTokens(substitute(pyStrip(entry.content || ""), charName, userName)),
      0,
    );
    const reminderCost = built.reminders + restatedCost + amongTurns;
    stats.parts = { card: used - reminderCost - history, reminders: reminderCost, history };
  }
  return { system, messages: turns, stop: [`\n${userName}:`], post_history: postHistory, stats };
}

/** Post-generation cleanup: drop the model's thinking, anything it wrote for the player,
 *  and a leading "Name:" speaker tag if present. The offsets are found and used on the
 *  same string, so counting in UTF-16 units where Python counts code points changes nothing. */
export function trimReply(text: string, charName: string, userName: string): string {
  let body = stripThought(text);
  for (const marker of [`\n${userName}:`, `\n${userName} :`]) {
    const index = body.indexOf(marker);
    if (index !== -1) body = body.slice(0, index);
  }
  const stripped = pyLstrip(body);
  for (const prefix of speakerTags(charName)) {
    if (stripped.startsWith(prefix)) {
      body = pyLstrip(stripped.slice(prefix.length));
      break;
    }
  }
  return pyRstrip(body);
}

/** What a model that writes as in a script puts before what the character says. */
const speakerTags = (charName: string) => [`${charName}:`, `${charName} :`];

/** What a page is shown of a reply once `raw` has arrived: all of it but the speaker tag at its
 *  head, which `trimReply` takes away at the end. What may still become that tag is held back,
 *  which a word that differs from the name settles at once, unless the head is `sure`, known before
 *  or nothing more to come: then what was held is the reply's. The thinking some models write first
 *  stays before it, for the page to take away and say. */
export function replyShown(raw: string, charName: string, sure: boolean): string {
  const text = stripThought(raw);
  // A thinking, or a tag still arriving that may be one.
  if (!text) return sure || pyLstrip(raw).startsWith("<think>") ? raw : "";
  const before = raw.slice(0, raw.length - text.length);
  const said = pyLstrip(text);
  for (const prefix of speakerTags(charName)) {
    if (said.startsWith(prefix)) return before + pyLstrip(said.slice(prefix.length));
    if (!sure && prefix.startsWith(said)) return before;
  }
  return raw;
}

// How far back in a reply a continuation is looked for saying it again, and how much it must say
// again to be a repeat rather than a sentence that begins as the reply ended ("Elle", "Il dit").
const ECHO_WINDOW = 400;
const ECHO_MIN_CHARS = 12;
const ECHO_MIN_WORDS = 2;
// What a model puts before the words it says again: quotes, asterisks, dashes, ellipses.
const ECHO_LEAD = new Set([..."\"'«»“”„‘’*-–—…."]);
// The mark that closes each one a model may open before the words it says again, and closes
// after them: left in, it would close nothing.
const ECHO_CLOSER = new Map(Object.entries({ "*": "*", '"': '"', "«": "»", "“": "”", "„": "“" }));
// What may follow a mark that closes, before the space or the end of line after it.
const CLOSING_PUNCTUATION = new Set([...".,;:!?…)]'’", ...ECHO_CLOSER.values()]);
// A dash after a mark breaks the sentence there, even glued to the next word: the mark closes.
const BREAKING_DASHES = new Set([..."–—"]);
// A hyphen may break the sentence too ("sous*-il"), or join what the author wrote ("3*-4",
// "mot*-ci"): it breaks only when no mark like this one comes later on the line.
const HYPHEN = "-";
// The spaces that go with such a closing mark, line breaks aside.
const INLINE_SPACES_AT_END = /[ \t  ]+$/u;
const A_SPACE = new RegExp(`^[${PY_WS}]$`);

/** The text's code points, each run of spaces as one, and for each the number of code points of
 *  the text up to just past what it stands for: Python counts and slices by code point. */
function squeezed(points: string[]): { said: string[]; ends: number[] } {
  const said: string[] = [];
  const ends: number[] = [];
  points.forEach((point, index) => {
    if (A_SPACE.test(point)) {
      if (said.at(-1) === " ") {
        ends[ends.length - 1] = index + 1;
        return;
      }
      point = " ";
    }
    said.push(point);
    ends.push(index + 1);
  });
  return { said, ends };
}

/** How many code points at the start of a continuation come before the words it may repeat. */
function echoLead(said: string[]): number {
  let count = 0;
  while (count < said.length && (said[count] === " " || ECHO_LEAD.has(said[count]))) count++;
  return count;
}

const isEcho = (said: string) => [...pyStrip(said)].length >= ECHO_MIN_CHARS && pyWords(said).length >= ECHO_MIN_WORDS;

/** The reply whole and its last ECHO_WINDOW code points, each squeezed, as both functions read it. */
function replyEnd(existing: string) {
  const head = [...pyRstrip(existing)];
  return { whole: squeezed(head).said.join(""), tail: squeezed(head.slice(-ECHO_WINDOW)).said.join("") };
}

const countOf = (text: string, mark: string) => text.split(mark).length - 1;

/** Whether the mark at `at` opens rather than closes: a quote or an asterisk alike on both sides
 *  opens when those before it are paired. Every mark is one code unit. */
function opens(text: string, at: number): boolean {
  const mark = text[at];
  return ECHO_CLOSER.get(mark) !== mark || countOf(text.slice(0, at), mark) % 2 === 0;
}

function leftOpen(text: string, mark: string): boolean {
  const closer = ECHO_CLOSER.get(mark)!;
  if (closer === mark) return countOf(text, mark) % 2 === 1;
  return text.lastIndexOf(mark) > text.lastIndexOf(closer);
}

/** The marks among `marks`, put before the words said again, that the continuation opened
 *  itself: not the reply's own, said again with its words or left open for it to close. */
function opened(marks: string[], reply: string, before: string): string[] {
  const own = new Set<string>();
  let at = before.length;
  while (at && (before[at - 1] === " " || ECHO_LEAD.has(before[at - 1]))) {
    at--;
    if (ECHO_CLOSER.has(before[at]) && opens(before, at)) own.add(before[at]);
  }
  return [...new Set(marks)].filter((mark) => ECHO_CLOSER.has(mark) && !own.has(mark) && !leftOpen(reply, mark));
}

/** Where in `body`, in code points, what comes after the reply begins, when `body` first says
 *  again the reply's end, or the whole reply from its start, and the marks it opened before
 *  saying it; null when it does not. */
function echoEnd(existing: string, body: string): { end: number; opened: string[] } | null {
  const { whole, tail } = replyEnd(existing);
  const head = pyRstrip(existing);
  const tailPoints = [...tail];
  const { said: points, ends } = squeezed([...body]);
  const lead = echoLead(points);
  const marks = points.slice(0, lead);
  const said = points.slice(lead);
  const wholePoints = [...whole];
  if (wholePoints.length && said.slice(0, wholePoints.length).join("") === whole && isEcho(whole)) {
    return { end: ends[lead + wholePoints.length - 1], opened: opened(marks, head, "") };
  }
  for (let size = Math.min(tailPoints.length, said.length); size > 0; size--) {
    const start = said.slice(0, size).join("");
    if (tailPoints.slice(-size).join("") === start) {
      // The longest overlap: any shorter one is shorter still.
      if (!isEcho(start)) return null;
      const before = wholePoints.slice(0, wholePoints.length - size).join("");
      return { end: ends[lead + size - 1], opened: opened(marks, head, before) };
    }
  }
  return null;
}

/** Whether a mark alike on both sides, at `at` in the line that follows a repeat, sits as a
 *  closer: right after a word, and followed by the end of the line, a space or a dash, past any
 *  closing punctuation; before a hyphen, only when it is the line's last mark of its kind.
 *  Placed otherwise (before a word, a digit, an ellipsis glued to a word) it opens something
 *  new, or is not a mark at all ("3*4"). Every mark and punctuation is one code unit. */
function closesHere(line: string, at: number): boolean {
  const afterWord = at === 0 || !A_SPACE.test(line[at - 1]);
  let after = at + 1;
  while (after < line.length && CLOSING_PUNCTUATION.has(line[after])) after++;
  if (after < line.length && line[after] === HYPHEN) return afterWord && !line.slice(after).includes(line[at]);
  return afterWord && (after === line.length || A_SPACE.test(line[after]) || BREAKING_DASHES.has(line[after]));
}

/** What follows a repeat, without the marks that close those `opened` before it, and the spaces
 *  just before them. Only in its first line, and not one that closes a mark opened after the
 *  repeat. */
function unpaired(rest: string, marks: string[]): string {
  for (const mark of marks) {
    const closer = ECHO_CLOSER.get(mark)!;
    const line = rest.split("\n", 1)[0];
    const at = line.indexOf(closer);
    if (at === -1) continue;
    if (closer === mark && !closesHere(line, at)) continue;
    if (closer === mark || !line.slice(0, at).includes(mark)) {
      rest = rest.slice(0, at).replace(INLINE_SPACES_AT_END, "") + rest.slice(at + 1);
    }
  }
  return rest;
}

/** A reply and the continuation a model wrote for it, as one: a model asked to go on often first
 *  says the reply's end again, or the whole reply, and that is left out, with the quotes it put
 *  around it. Otherwise a space goes between two words that would touch. */
export function joinContinuation(existing: string, body: string): string {
  const found = echoEnd(existing, body);
  if (found === null) {
    const joiner = !existing || !body || A_SPACE.test(existing.at(-1)!) || A_SPACE.test(body[0]) ? "" : " ";
    return existing + joiner + body;
  }
  const rest = unpaired([...body].slice(found.end).join(""), found.opened);
  if (!pyStrip(rest)) return existing;
  return existing + (existing && A_SPACE.test(existing.at(-1)!) ? pyLstrip(rest) : rest);
}

// The spaces of one line, at a text's start.
const INLINE_SPACES_AT_START = /^[ \t\u00a0\u202f]+/;
// Where a sentence ends in a line: its marks, with what closes after them.
const ENDED_SENTENCE = /([.!?…]+)(?:[”")\]]|[ \u00a0\u202f]?»)*(?=[ \t\u00a0\u202f]|$)/g;
// What a text ends on when its sentence is over, or gives way to what is said.
const SENTENCE_OVER = new Set([...".!?…:»”\""]);
// How an ellipsis ends.
const PAUSES = /(?:…|\.\.)$/;
// The first letter of what goes on with a sentence, and the mark that joins it to the word before.
const WORD_NEXT = /^[ \t\u00a0\u202f,.…]*(['’-]?)([\p{L}\p{N}])/u;
// How far an action may run: its line, and those after it while they begin with a word.
const ACTION_LINES = /^[^\n]*(?:\n[\p{L}\p{N}][^\n]*)*/u;

/** Whether the sentence `typed` stops in is over before what comes next, a `small` letter or not: an
 *  ellipsis before one is a pause in it. */
function isOver(typed: string, small: boolean): boolean {
  const text = pyRstrip(typed);
  return SENTENCE_OVER.has(text.slice(-1)) && !(small && PAUSES.test(text));
}

/** Whether `rest`, what follows a mark put right after `typed`, goes on with its sentence: a small
 *  letter, past a comma or an ellipsis, where the sentence was not over. */
const goesOn = (typed: string, rest: string): boolean => /^[ \t\u00a0\u202f,.…]*\p{Ll}/u.test(rest) && !isOver(typed, true);

/** Whether `said`, with no mark before it, goes on with the sentence `typed` stops in: a word,
 *  capital or not, as nothing says the action ended, or the end of one ("'s", "-t-elle"). */
function completes(typed: string, said: string): boolean {
  const word = WORD_NEXT.exec(said);
  if (word === null) return false;
  const small = /\p{Ll}/u.test(word[2]);
  return (small || !word[1]) && !isOver(typed, small);
}

/** Whether the last mark of a text opens an action that runs to its end. A list's bullet, the marks
 *  between two scenes, a product ("3*4"), a mark escaped or one that closes open none, and an action
 *  never closed is over at a line that does not begin with a word, as a speech does. */
function stopsInAnAction(text: string): boolean {
  const paragraph = text.slice(text.lastIndexOf("\n\n") + 1);
  if (!leftOpen(paragraph, "*")) return false;
  const at = paragraph.lastIndexOf("*");
  const [before, words] = [paragraph.slice(0, at), paragraph.slice(at + 1)];
  if (words) return !A_SPACE.test(words[0]) && !/[\p{L}\p{N}*\\]$/u.test(before) && ACTION_LINES.exec(words)![0].length >= pyRstrip(words).length;
  // It stops on the mark itself.
  const line = before.slice(before.lastIndexOf("\n") + 1);
  return !line || (A_SPACE.test(line.at(-1)!) && /[^* ]/.test(line));
}

/** Where the first sentence of a line ends, past what closes after it. Null when it does not: an
 *  ellipsis before a small letter is a pause in it ("hesitates... then opens it"). */
function sentenceEnd(line: string): number | null {
  for (const ended of line.matchAll(ENDED_SENTENCE)) {
    const end = ended.index + ended[0].length;
    if (!PAUSES.test(ended[1]) || !/^[ \t\u00a0\u202f]*\p{Ll}/u.test(line.slice(end))) return end;
  }
  return null;
}

/** Whether a text stops before its first sentence ends. */
function stopsShort(text: string): boolean {
  const line = text.split("\n", 1)[0];
  return sentenceEnd(line) === null && !pyStrip(text.slice(line.length));
}

/** What goes on with an action, closed: where it already is, further on in its lines, or else after
 *  its first sentence. Null when another mark comes before that. `staysOpen`: it is left open where
 *  the text stops before its sentence ends. */
function closedAfterItsSentence(rest: string, staysOpen: boolean): string | null {
  const line = rest.split("\n", 1)[0];
  const lines = ACTION_LINES.exec(rest)![0];
  const mark = lines.indexOf("*");
  if (mark !== -1 && closesHere(lines, mark)) return rest;
  const ended = sentenceEnd(line);
  const end = ended ?? pyRstrip(line).length;
  if (mark !== -1 && mark < end) return null;
  if (staysOpen && stopsShort(rest)) return rest;
  return `${rest.slice(0, end)}*${rest.slice(end)}`;
}

/** What comes, past `lead`, after an action open where `typed` stops, with no mark of that action's
 *  before it. Gone on with, the action is closed as `closedAfterItsSentence` says. Left, for a speech,
 *  a sentence or a paragraph of its own, it is over where `typed` stops, unless a mark closes it
 *  further on. */
function withNoMark(typed: string, lead: string, said: string, reply: boolean): string {
  const apart = lead.includes("\n\n");
  if (!apart && completes(typed, said)) return lead + (closedAfterItsSentence(said, reply) ?? said);
  const added = lead + said;
  const lines = ACTION_LINES.exec(added)![0];
  const mark = lines.indexOf("*");
  if (mark !== -1 && closesHere(lines, mark)) return added;
  // No word for a mark to close against.
  if (A_SPACE.test(typed.slice(-1)) || typed.endsWith("*")) return added;
  return reply && !apart && WORD_NEXT.test(said) && stopsShort(said) ? added : `*${added}`;
}

/** What is added to an action `typed` leaves open, the mark it begins with put right, and the action
 *  closed when it never is. A `reply` may be asked for more: one that stops before its sentence ends
 *  leaves the action open for it. */
function inTheAction(typed: string, joined: string, reply = false): string {
  const afterMark = typed.endsWith("*");
  // It opens the words added, and goes against them.
  const added = afterMark ? joined.replace(INLINE_SPACES_AT_START, "") : joined;
  const said = pyLstrip(added);
  const lead = added.slice(0, added.length - said.length);
  const [marked, apart] = [said.startsWith("*"), lead.includes("\n\n")];
  if (said && (!marked || (apart && reply))) return stopsInAnAction(typed) ? withNoMark(typed, lead, said, reply) : added;
  if (!said || said.startsWith("**") || apart) return added;
  // The mark it stops on, said again: it opens one.
  if (afterMark && stopsInAnAction(typed)) return inTheAction(typed, said.slice(1), reply);
  const opens = /^\*[\p{L}\p{N}]/u.test(said);
  // An item of a list.
  if (!opens && lead.includes("\n")) return added;
  // The action ends with the words typed, and its mark goes against them.
  if (!opens && !goesOn(typed, said.slice(1))) return said;
  const rest = said.slice(1).replace(INLINE_SPACES_AT_START, "");
  const closed = closedAfterItsSentence(rest, reply);
  if (closed === null) return added;
  const against = A_SPACE.test(typed.slice(-1)) || afterMark || /^[,.…]/.test(rest);
  return against ? closed : (lead || " ") + closed;
}

/** What is typed and what the pen wrote after it, as one: joined as a continuation is, but for an
 *  action typed and left open, which is one action to the end of the sentence. A model often opens
 *  it again, or says it again and closes it where the words typed end, which would leave the rest
 *  of it, or its start, outside, or never closes it. An action it closes there to speak is closed
 *  there. */
export function joinPen(typed: string, text: string): string {
  const added = joinContinuation(typed, text).slice(typed.length);
  const open = leftOpen(typed.slice(typed.lastIndexOf("\n\n") + 1), "*");
  return typed + (open ? inTheAction(typed, added) : added);
}

/** A reply and the continuation a model wrote for it, as one, as it is kept: joined as
 *  `joinContinuation` says, and an action the reply stopped inside is one action to the end of its
 *  sentence, by the pen's rules (`joinPen`). Left as the model wrote it, the action would lose its
 *  italics to its first word, and show a mark that closes nothing. */
export function joinReply(existing: string, body: string): string {
  const added = joinContinuation(existing, body).slice(existing.length);
  return existing + (stopsInAnAction(existing) ? inTheAction(existing, added, true) : added);
}

// How a text may go on, one for each way an action may then be closed: no further, which reads as a
// capital after it does; by a small word; by a mark that closes it; by one that opens another, in the
// word it stops in, after a small one, or after its sentence.
const WAYS_ON = ["", " a", "a*", "a *a", " a *a", "a. *a"];

/** The longest start these texts have in common. */
function commonStart([first, ...others]: string[]): string {
  let end = 0;
  while (end < first.length && others.every((text) => text[end] === first[end])) end++;
  return first.slice(0, end);
}

/** What is sure of `joinReply` while more of `body` may come, once it is known what it says again
 *  (`continuationSettled`): what every way the text may go on has in common, so that a page is shown
 *  nothing that would go back. Where an action is closed is told by the marks after its sentence, and
 *  whether a mark closes the one a repeat was opened with, by what follows it. */
export function replySoFar(existing: string, body: string): string {
  const closers = (echoEnd(existing, body)?.opened ?? []).flatMap((mark) => [`${ECHO_CLOSER.get(mark)}a`, `-${ECHO_CLOSER.get(mark)}a`]);
  const ways = [...(stopsInAnAction(existing) ? WAYS_ON : [""]), ...closers];
  return commonStart(ways.map((more) => joinReply(existing, body + more)));
}

/** Whether more of a continuation that begins with `body` could change what `joinContinuation`
 *  leaves out of it: until then, what it adds to the reply is not known. */
export function continuationSettled(existing: string, body: string): boolean {
  const { whole, tail } = replyEnd(existing);
  const points = squeezed([...body]).said;
  const said = points.slice(echoLead(points)).join("");
  // Nothing but quotes yet, or the reply told again from its start.
  if (whole.startsWith(said)) return false;
  for (let at = tail.indexOf(said); at !== -1; at = tail.indexOf(said, at + 1)) {
    // The reply's end may still be what it says again.
    if (at + said.length < tail.length) return false;
  }
  return true;
}

// Python's `\s` in a pattern on text is what `str.isspace()` calls a space.
const SPACES = new RegExp(`[${PY_WS}]+`, "g");
const AROUND_A_TITLE = new Set([..." \"'«»*"]);

/** Python's `text.strip(chars)`, for characters of a single UTF-16 unit. */
function stripChars(text: string, chars: Set<string>): string {
  let start = 0;
  let end = text.length;
  while (start < end && chars.has(text[start])) start++;
  while (end > start && chars.has(text[end - 1])) end--;
  return text.slice(start, end);
}

/** Python's `text.rstrip(chars)`, for characters of a single UTF-16 unit. */
function rstripChars(text: string, chars: Set<string>): string {
  let end = text.length;
  while (end > 0 && chars.has(text[end - 1])) end--;
  return text.slice(0, end);
}

const TITLE_LENGTH = 60;
// Sentences shorter than this are where a message begins, not what it is about: "Hi.", "M.".
const SHORTEST_SENTENCES = 15;
// A quote at a title's end, and the one that opens what it closes: it goes only with that one,
// taken off the title's start, or the title would end on half a pair: 'She whispers, "Run.'.
const OPENED_BY: Record<string, string> = { '"': '"', "'": "'", "»": "«" };
// Where a sentence ends: its stops, and the quotes or the bracket that close it, a guillemet after
// its space too, before a space.
const SENTENCE_END = /[.!?…]+(?:["'»”’)]| »)*(?= )/g;
const STOPS_AND_SPACES = new Set([...".!?… "]);
// What a title cut at a word does not end on: what announces the words that were left out.
const BEFORE_A_CUT = new Set([..." ,;:-–—«("]);

/** A conversation's title from its first message, the markup of a roleplay taken out. */
export function autoTitle(content: string): string {
  // Bounded first: these patterns are quadratic on a long run of unclosed brackets.
  const head = sliceCodePoints(content, 1000);
  const text = head.replace(/\*[^*]*\*/g, " ").replace(/\[[^\]]*\]/g, " ").replace(SPACES, " ");
  let start = 0;
  while (start < text.length && AROUND_A_TITLE.has(text[start])) start++;
  const opened = text.slice(0, start);
  const title = endTrimmed(text.slice(start), opened);
  if (!title) return shortened(pyStrip(head.replace(/[*[\]]+/g, " ").replace(SPACES, " ")), "");
  return shortened(title, opened);
}

/** `text` without the spaces and marks at its end, but for a quote that closes what nothing taken
 *  off its start (`opened`) opened. */
function endTrimmed(text: string, opened: string): string {
  let end = text.length;
  while (end > 0 && AROUND_A_TITLE.has(text[end - 1]) && opened.includes(OPENED_BY[text[end - 1]] ?? "")) end--;
  return text.slice(0, end);
}

/** A title of 60 characters at most, never cut inside a word: the whole sentences that fit, else
 *  the words before the last space and an ellipsis, else 59 characters of a word too long.
 *  `opened`: what was taken off the start of the text, whose quotes its end may close. */
function shortened(text: string, opened: string): string {
  if (codePoints(text) <= TITLE_LENGTH) return text;
  // With the character after the limit: a sentence that ends there is followed by a space.
  const head = sliceCodePoints(text, TITLE_LENGTH + 1);
  const ends = [...head.matchAll(SENTENCE_END)].map((m) => m.index + m[0].length);
  if (ends.length) {
    const sentences = endTrimmed(head.slice(0, ends.at(-1)), opened);
    // Dots alone are no sentence either, however many.
    if (codePoints(sentences) >= SHORTEST_SENTENCES && stripChars(sentences, STOPS_AND_SPACES)) return sentences;
  }
  const space = sliceCodePoints(head, TITLE_LENGTH).lastIndexOf(" ");
  const words = space > 0 ? rstripChars(head.slice(0, space), BEFORE_A_CUT) : "";
  return (words || sliceCodePoints(text, TITLE_LENGTH - 1)) + "…";
}

/** A title's own number, as a branch is given one: in ASCII digits, after a space, at its end. The
 *  title before it is the first group. A page reads it too, to keep the number drawn. */
export const TITLE_NUMBER = /^([\s\S]*) \(([0-9]+)\)$/;

/** A branch's title: its origin's, without the number it ends on if it has one, then the first
 *  number from 2 that no title of the same story (`taken`) holds. No title, none. */
export function branchTitle(title: string, taken: string[]): string {
  if (!pyStrip(title)) return "";
  const base = TITLE_NUMBER.exec(title)?.[1] ?? title;
  const held = new Set(taken);
  let n = 2;
  while (held.has(`${base} (${n})`)) n++;
  return `${base} (${n})`;
}
