/** Whether two windows that send in the same conversation at the same instant get one reply, not two:
 *  each window sends a message by the edition's own gesture, with a client id of its own, at the next
 *  whole minute of the server's clock, which both read alike whatever their devices' clocks say. */
import { CLOCK_RETRY_MS, serverTime } from "@/data/anna/clock";
import { data } from "@/data/anna/index";
import { id32 } from "@/data/anna/kv";
import { amount, DEFAULT_MODEL, HOST_WINDOW, REPLY_CEILING_MAX } from "@/data/anna/model";
import { MAINTENANCE_EVERY } from "@/data/anna/pass";
import { ASKS_PER_TURN_MAX } from "@/data/anna/turns";
import { OUTPUT_UNSAID, type ModelStep } from "../guard";
import { named, pause, refusalOf } from "./shared";

const MINUTE = 60_000;
export const SAID = "Say hello in one short sentence.";

/** The next whole minute after `serverMs`, by the server's clock. */
export const nextMinute = (serverMs: number): number => (Math.floor(serverMs / MINUTE) + 1) * MINUTE;

/** Tries to tell the server's time this many times. Two windows that measure it at the same instant
 *  spoil each other's measure, and are the very case this measure is for. */
const CLOCK_TRIES = 3;

/** The server's time now, measured again after a failure once the clock lets it try again. */
async function serverNow(): Promise<number> {
  for (let tried = 1; ; tried++) {
    try {
      return await serverTime();
    } catch (error) {
      if (tried >= CLOCK_TRIES) throw error;
      await pause(CLOCK_RETRY_MS + 1_000);
    }
  }
}

/** The replies this measure may bring to the conversation: one, or two when two windows send at
 *  once and the host does not keep them apart, which is what it measures. */
const REPLIES_AT_MOST = 2;

/** A whole reply starts the automatic memory pass once MAINTENANCE_EVERY replies came since the
 *  memory last read the story, and that pass asks the model at a price this measure never showed.
 *  Counted as if the memory had read nothing, since a change to the story can take it back to the
 *  start, and as if the automatic memory were on: the conversation must leave the pass short of due
 *  after every reply this measure may bring. */
async function refuseIfPassCouldStart(conversation: string): Promise<void> {
  const { messages } = await data.conversations.get(conversation);
  const replies = (messages ?? []).filter((m) => m.role === "assistant" && m.position > 0).length;
  if (replies + REPLIES_AT_MOST >= MAINTENANCE_EVERY) {
    throw new Error(
      `Its reply could start the automatic memory pass, which asks the model at a price not shown: use a conversation with fewer than ${MAINTENANCE_EVERY - REPLIES_AT_MOST} replies.`,
    );
  }
}

/** A refusal of the edition: its kind beside what any refusal says. */
const failureOf = (error: unknown) => ({ ...refusalOf(error), kind: (error as { kind?: unknown } | null)?.kind ?? null });

export const sendAtStep: ModelStep = {
  name: "sendAt",
  input: "Conversation id",
  // The reply is the edition's: priced on its model, as if the prompt filled the whole window it is
  // built for, once for each run its turn may send, each writing the most the edition sends as a
  // ceiling or, for a run sent none, the most the list says the model writes.
  spends: (catalog) => {
    const entry = named(catalog, DEFAULT_MODEL);
    if (!entry) return null;
    const maxTokens = Math.max(REPLY_CEILING_MAX, amount(entry.capabilities?.maxOutputTokens) ?? OUTPUT_UNSAID);
    return Array.from({ length: ASKS_PER_TURN_MAX }, () => ({ model: DEFAULT_MODEL, input: HOST_WINDOW, maxTokens, session: true }));
  },
  run: async (_host, { input }) => {
    const conversation = input?.trim();
    if (!conversation) throw new Error("No conversation id was typed.");
    await refuseIfPassCouldStart(conversation);
    const before = await serverNow();
    const at = nextMinute(before);
    await pause(at - before);
    const client_id = id32();
    const sent = { conversation, model: DEFAULT_MODEL, client_id, sentAt: new Date(at).toISOString(), waitedMs: at - before };
    let start: Record<string, unknown>;
    try {
      const { user_message: message } = await data.turns.start({ conversation_id: conversation, mode: "send", content: SAID, client_id });
      start = { user_message: message && { id: message.id, position: message.position, role: message.role } };
    } catch (error) {
      return { ...sent, start: { refused: failureOf(error) } };
    }
    // Followed to its end, as the page that sent it would.
    await data.turns.follow(conversation, () => {});
    const state = await data.turns.state(conversation);
    return { ...sent, start, running: state.running, outcome: state.running ? null : state.outcome };
  },
};
