/** What the host still has of a conversation's turn, read from where the edition keeps its ids: the
 *  turn's root names its session, its run and its stream; the host is then asked for the run's state,
 *  a page of its frames and the session's history. Nothing is written: the root is the edition's. */
import { connect, type AnnaHost, type FramesPage, type HistoryMessage, type RunState } from "@/data/anna/host";
import { FRAMES_PAGE, HISTORY_LIMIT } from "@/data/anna/model";
import { read } from "@/data/anna/turnRoot";
import type { PlainStep } from "../steps";
import { refusalOf, type Refusal } from "./shared";

export type TurnIds = { session: string; run_id: string; stream_id: string | null };
type Refused = { refused: Refusal };

/** The ids of each conversation's turn as this page last read them in its root: the root lets go of
 *  them once the turn ends, and the host keeps the turn a while after. */
const noted = new Map<string, TurnIds>();

/** The ids of the conversation's turn: in its root now, or else as this page noted them before. */
export async function idsOf(conversation: string) {
  const got = await read(conversation);
  const turn = got?.root.turn ?? null;
  if (turn?.session) {
    const ids = { session: turn.session, run_id: turn.run_id, stream_id: turn.stream_id };
    noted.set(conversation, ids);
    return {
      from: "root" as const, ids,
      root: { beat: turn.beat, page: turn.page, window: turn.window, updatedAt: got!.updatedAt },
    };
  }
  const kept = noted.get(conversation) ?? null;
  return { from: kept ? ("noted" as const) : null, ids: kept, root: null };
}

const runStatusOf = (state: RunState) => ({
  status: state.status, stream_id: state.stream_id ?? null, model: state.model ?? null, error: state.error ?? null,
});

/** A page of frames by what it holds: how many, whether it ends the turn, the characters of text in
 *  it, and the turn's end when it is there. Never the text itself: the console is no place for it. */
function framesOf(page: FramesPage) {
  let chars = 0;
  let complete: Record<string, unknown> | null = null;
  for (const { payload } of page.frames) {
    const delta = payload.choices?.[0]?.delta;
    if (typeof delta?.content === "string") chars += delta.content.length;
    const done = delta?.task_complete;
    if (done) {
      complete = {
        status: done.status ?? null, stop_reason: done.stop_reason ?? null, truncated: done.truncated ?? null,
        total_completion_tokens: done.token_usage?.total_completion_tokens ?? null,
      };
    }
  }
  return { count: page.frames.length, done: page.frames.at(-1)?.done ?? false, chars, task_complete: complete };
}

function historyOf(messages: HistoryMessage[]) {
  const reply = messages.findLast((message) => message.role === "assistant");
  return { messages: messages.length, replyChars: typeof reply?.content === "string" ? reply.content.length : null };
}

const answered = <T, R>(call: Promise<T>, shape: (got: T) => R): Promise<R | Refused> =>
  call.then(shape, (error: unknown) => ({ refused: refusalOf(error) }));

/** The run's state, a page of its frames from the first, the session's history: each as the host
 *  answered, or its refusal. The stream the run's state names stands in for one the root did not. */
export async function readOut(host: AnnaHost, ids: TurnIds) {
  const runStatus = await answered(host.agent.runStatus({ app_session_uuid: ids.session, run_id: ids.run_id }), runStatusOf);
  const streamId = ids.stream_id ?? ("status" in runStatus ? runStatus.stream_id : null);
  const frames = streamId === null
    ? null
    : await answered(host.agent.frames({ stream_id: streamId, after_seq: 0, limit: FRAMES_PAGE }), framesOf);
  const history = await answered(host.agent.history({ app_session_uuid: ids.session, limit: HISTORY_LIMIT }), (got) => historyOf(got.messages));
  return { runStatus, frames, history };
}

export const turnReadoutStep: PlainStep = {
  name: "turnReadout",
  input: "Conversation id",
  run: async (input?: string) => {
    const conversation = input?.trim();
    if (!conversation) throw new Error("No conversation id was typed.");
    const found = await idsOf(conversation);
    if (!found.ids) return { conversation, ...found, runStatus: null, frames: null, history: null };
    return { conversation, ...found, ...(await readOut(await connect(), found.ids)) };
  },
};
