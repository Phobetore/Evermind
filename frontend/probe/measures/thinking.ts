/** Which shape of `thinking` turns a model's thinking off, in a session's turn and in a plain call;
 *  which tools a turn is granted; and how long a model left to think in a large place says nothing
 *  before its first word, which the edition reads as a lost connection past `QUIET_MS`. */
import type { AnnaHost, Thinking } from "@/data/anna/host";
import { COMPLETE_MAX, QUIET_MS } from "@/data/anna/model";
import type { ModelStep } from "../guard";
import {
  canStopThinking, cheapest, hint, inSession, modelFor, readTurn, refusalOf, thinkingFields, thinkingSaid, tokensOf,
  type TurnRead,
} from "./shared";

export const ONE_WORD = "Answer with one word.";
/** The answer is short, the way to it is not: a model that thinks takes its time over it. */
export const PUZZLE = "Work out 17 times 23 in your head, then answer with the number only.";
/** Each shape the platform documents for turning thinking off, the edition's first, and none at all. */
export const SHAPES: { shape: string; thinking?: Thinking }[] = [
  { shape: "false", thinking: false },
  { shape: "{ enabled: false }", thinking: { enabled: false } },
  { shape: '{ effort: "none" }', thinking: { effort: "none" } },
  { shape: "nothing" },
];
/** A plain call takes the edition's shape, and none. */
export const PLAIN = [SHAPES[0], SHAPES[3]];
export const SMALL = 200;
/** The room the edition gives a model that thinks. */
export const LARGE = COMPLETE_MAX;

const asked = (thinking?: Thinking) => (thinking === undefined ? {} : { thinking });

function turnFound(read: TurnRead) {
  return {
    granted_tools: read.meta?.granted_tools ?? null,
    ...thinkingSaid(read),
    token_usage: read.complete?.token_usage ?? null,
    stop_reason: read.complete?.stop_reason ?? null,
    truncated: read.complete?.truncated ?? null,
    refused: read.refused,
  };
}

async function plainCall(host: AnnaHost, model: string, shape: (typeof SHAPES)[number]) {
  try {
    const answer = await host.llm.complete(
      { messages: [{ role: "user", content: ONE_WORD }], maxTokens: SMALL, modelPreferences: hint(model), ...asked(shape.thinking) },
      null,
    );
    // Documented in the answer's `_meta`, which the edition's own type leaves out.
    const said: unknown = (answer._meta as Record<string, unknown> | undefined)?.thinking;
    return { shape: shape.shape, ...thinkingFields(said), usage: answer.usage ?? null, stopReason: answer.stopReason ?? null, refused: null };
  } catch (error) {
    return { shape: shape.shape, ...thinkingFields(null), usage: null, stopReason: null, refused: refusalOf(error) };
  }
}

export const thinkingStep: ModelStep = {
  name: "thinking",
  input: "Model (default: the cheapest that can stop thinking)",
  spends: (catalog, input) => {
    const model = modelFor(catalog, input, () => cheapest(catalog.models.filter(canStopThinking)));
    if (model === null) return null;
    return [
      ...SHAPES.map(() => ({ model, input: tokensOf(ONE_WORD), maxTokens: SMALL, session: true })),
      ...PLAIN.map(() => ({ model, input: tokensOf(ONE_WORD), maxTokens: SMALL })),
      { model, input: tokensOf(PUZZLE), maxTokens: LARGE, session: true },
    ];
  },
  run: async (host, { spends }) => {
    const model = spends[0].model;
    const turns: Record<string, unknown>[] = [];
    // A session a turn: what the host keeps of one turn is never read by the next.
    for (const shape of SHAPES) {
      turns.push({
        shape: shape.shape,
        ...(await inSession(host, async (session) => turnFound(await readTurn(host, {
          app_session_uuid: session, content: ONE_WORD, maxTokens: SMALL, modelPreferences: hint(model), ...asked(shape.thinking),
        })))),
      });
    }
    const completes = [];
    for (const shape of PLAIN) completes.push(await plainCall(host, model, shape));
    const largePlace = await inSession(host, async (session) => {
      const read = await readTurn(host, { app_session_uuid: session, content: PUZZLE, maxTokens: LARGE, modelPreferences: hint(model) });
      return {
        maxTokens: LARGE, quietMs: QUIET_MS,
        firstFrameMs: read.firstFrameMs, firstTextMs: read.firstTextMs, longestQuietMs: read.longestQuietMs,
        ...turnFound(read),
      };
    });
    return { model, turns, completes, largePlace };
  },
};
