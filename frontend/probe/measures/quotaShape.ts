/** How the host refuses a call it could not pay for: its code and what it says with it, and whether
 *  the refusal comes before any piece of text (the edition asks again, smaller, only on one that
 *  comes before). A stream that may write 65,536 tokens on the dearest model, which the host is
 *  documented to refuse before any model when the balance cannot cover it. A first piece says it was
 *  served after all: the stream is left there, priced as it is for a few words only. */
import type { Catalog, Thinking } from "@/data/anna/host";
import { THINKING_OFF } from "@/data/anna/model";
import { OUTPUT_UNSAID, PAST_CEILING, type ModelStep } from "../guard";
import { canStopThinking, dearest, hint, refusalOf, tokensOf, type Refusal } from "./shared";

export const OK = "Answer with the single word OK.";
/** What it costs if the host serves it after all: its prompt, and a word or a few. */
export const IF_SERVED = 64;

/** The shapes documented to turn thinking off, the edition's among them. */
const OFF_SHAPES: Thinking[] = [THINKING_OFF, false, { enabled: false }, { effort: "none" }];

/** The shape that stops a model's thinking, as typed: the edition's when nothing is. Thinking is cut
 *  on a model that can stop it, or served after all, it would think at the dearest price, which what
 *  it costs if served does not count: a shape that leaves it thinking is refused before any call. */
export function shapeOf(input?: string): Thinking {
  const typed = input?.trim();
  if (!typed) return THINKING_OFF;
  let shape: unknown;
  try {
    shape = JSON.parse(typed);
  } catch {
    shape = undefined;
  }
  const off = OFF_SHAPES.find((known) => JSON.stringify(known) === JSON.stringify(shape));
  if (off !== undefined) return off;
  throw new Error('The thinking shape is one that turns it off, as JSON: false, { "enabled": false } or { "effort": "none" }.');
}

const dearestStoppable = (catalog: Catalog) =>
  dearest(catalog.models.filter(canStopThinking))?.modelName ?? null;

export const quotaShapeStep: ModelStep = {
  name: PAST_CEILING,
  input: "Thinking-off shape, as JSON",
  spends: (catalog) => {
    const model = dearestStoppable(catalog);
    return model === null ? null : [{ model, input: tokensOf(OK), maxTokens: OUTPUT_UNSAID }];
  },
  ifServed: (catalog) => {
    const model = dearestStoppable(catalog);
    return model === null ? null : [{ model, input: tokensOf(OK), maxTokens: IF_SERVED }];
  },
  run: async (host, { spends, input, past }) => {
    const thinking = shapeOf(input);
    const model = spends[0].model;
    if (!past) {
      return {
        model, thinking, past, skipped: true,
        why: "Its worst cost is within 1.5 times the balance: the host would not refuse it before the model.",
      };
    }
    const leave = new AbortController();
    let chunks = 0;
    let refused: Refusal | null = null;
    let served: Record<string, unknown> | null = null;
    try {
      const frames = host.llm.stream(
        { messages: [{ role: "user", content: OK }], maxTokens: OUTPUT_UNSAID, modelPreferences: hint(model), thinking },
        leave.signal, null,
      );
      for await (const frame of frames) {
        // Served after all: not refused before any piece, and priced for a few words, not for the
        // 65,536 tokens it may write.
        if (frame.event === "model_token") {
          chunks++;
          break;
        }
        if (frame.event === "error") refused = refusalOf(frame);
        if (frame.event === "complete") served = { usage: frame.usage ?? null, stopReason: frame.stopReason ?? null, _meta: frame._meta ?? null };
      }
    } catch (error) {
      refused = refusalOf(error);
    } finally {
      leave.abort();
    }
    return {
      model, thinking, past, chunks, served,
      refused: refused && { where: "before any chunk", ...refused },
    };
  },
};
