// What a conversation's next turn would read under each way, worked out ahead of it with no AI
// to ask: step for step `reading` of backend/app/services/outlook.py, for a conversation that has
// no AI of its own (the browser edition, whose host brings the model).

import { buildChatPayload, type ChatInput, type PromptStats } from "./chat";
import { replyCeiling } from "./reserve";
import {
  everyWay,
  outlookEntry,
  passageBudget,
  REMINDER_FIELDS,
  standInPassages,
  wayFor,
  type OutlookEntry,
  type OutlookStats,
  type PlayOverrides,
  type PlayStyles,
  type ReminderFields,
  type Way,
} from "./ways";

/** What a turn reads of a conversation, as chat_service.prepare gives it. */
export interface OutlookStory {
  character: ChatInput["character"];
  persona: ChatInput["persona"];
  messages: ChatInput["messages"];
  memories: NonNullable<ChatInput["memories"]>;
  lore_entries: NonNullable<ChatInput["lore_entries"]>;
  settings: {
    global_instructions?: string | null;
    play_styles?: PlayStyles | null;
    default_play_style?: string | null;
  };
}

export interface OutlookConversation {
  id?: string;
  summary?: string | null;
  author_note?: string | null;
  play_style?: string | null;
  play_overrides?: PlayOverrides | null;
}

type Entry = { model_id: null; play_style: string; reply_kept: number } & OutlookEntry;

/** The conversation's way, then every way, each with what the turn would read under it. */
export interface Reading {
  current: Entry & { way: Way & { adjusted: boolean } };
  models: never[];
  ways: (Entry & { way: Way })[];
}

// An AI that was never measured: the server's margin_for({}, window).
const UNMEASURED_SHARE = 0.06;
const MARGIN_FLOOR = 200;

/** What a reply with no AI of its own is given under a way's room, over the window given: the
 *  max tokens its request carries (`sent`, null for none), and the connection the engine reads,
 *  which keeps the reserve for the reply. The turn and the outlook both read it here, so that
 *  what a conversation is said to read is what its turn reads. */
export function connectionWithoutAi(room: number | null, window: number): ReturnType<Given> {
  const { sent, reserve } = replyCeiling(
    { reply_cap_mode: "auto", reply_cap_tokens: null, reasons: null, output_read: null },
    "generic",
    false,
    room,
    window,
    0,
  );
  return {
    sent,
    connection: {
      context_size: window,
      max_tokens: reserve,
      margin: Math.max(MARGIN_FLOOR, Math.trunc(window * UNMEASURED_SHARE)),
      token_ratio: null,
    },
  };
}

/** What a reply is given under a way's room, as `connectionWithoutAi` says it. */
export type Given = (room: number | null) => {
  sent: number | null;
  connection: { context_size: number; max_tokens: number; margin: number; token_ratio: number | null };
};

function entry(story: OutlookStory, conversation: OutlookConversation, way: Way, passages: boolean, reply: Given): Entry {
  const reminders = Object.fromEntries(REMINDER_FIELDS.map((key) => [key, way[key]])) as unknown as ReminderFields;
  const given = reply(way.reply_room).connection;
  const build = (retrieved: ChatInput["retrieved_passages"] = null) =>
    buildChatPayload({
      character: story.character,
      persona: story.persona,
      conversation,
      messages: story.messages,
      connection: given,
      global_instructions: story.settings.global_instructions || "",
      memories: story.memories,
      lore_entries: story.lore_entries,
      reply_length: way.reply_length,
      history_limit: way.history_limit,
      relevance_scores: null,
      retrieved_passages: retrieved,
      reminders,
    }).stats;
  let stats: PromptStats = build();
  if (stats.messages_included < stats.messages_total && passages) {
    // The turn would look for passages of what is no longer read: counted at their budget.
    const budget = passageBudget(reminders, stats.budget);
    if (budget > 0) stats = build(standInPassages(budget));
  }
  return {
    model_id: null,
    play_style: way.id,
    // No AI: no ceiling of its own that cuts the way's room short, and the ratio its model's
    // replies measured, if any.
    ...outlookEntry(stats as OutlookStats, given.token_ratio || 1, way.history_limit, way.reply_room ?? given.max_tokens, null),
    reply_kept: given.max_tokens,
  };
}

/** `passages`: whether past passages can be found; `window`: what the model is counted to read;
 *  `given`: what its reply is given under a way's room, when what its replies taught is known (a
 *  model never measured by default). */
export function outlookWithoutAi(
  story: OutlookStory,
  conversation: OutlookConversation,
  options: { onlyCurrent: boolean; passages: boolean; window: number; given?: Given },
): Reading {
  const { passages, window } = options;
  const reply = options.given ?? ((room) => connectionWithoutAi(room, window));
  const way = wayFor(conversation, story.settings);
  const current = { ...entry(story, conversation, way, passages, reply), way };
  if (options.onlyCurrent) return { current, models: [], ways: [] };
  return {
    current,
    models: [],
    ways: everyWay(story.settings).map((other) => ({ ...entry(story, conversation, other, passages, reply), way: other })),
  };
}
