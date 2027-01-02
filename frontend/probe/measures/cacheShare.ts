/** What the host takes for a prompt it has read before. Typed beside the button: a name, and how many blocks of the
 *  story follow the same beginning ("a 0", then "a 1", "a 2"…). Each press opens a session of its own, as a reply of the
 *  edition does, whose system prompt begins like the one before it of the same name: pressed again a minute, or an hour
 *  later, it says what the host counted as read from its cache, and the Energy it took. "a 0 stream" and "a 0 complete" send
 *  the same by the plain calls of the quill and of the memory, which have no session. */
import { DEFAULT_MODEL, THINKING_OFF } from "@/data/anna/model";
import { unique } from "@/data/anna/kv";
import type { AnnaHost, Frame, LlmFrame } from "@/data/anna/host";
import type { ModelStep } from "../guard";
import { hint, named, refusalOf, tokensOf, words } from "./shared";

/** As long as a card with its rules, and as a message with its reply. */
const START = 2_200;
const BLOCK = 250;
const ASKED = "Write one short sentence about the sea.";
const MOST = 60;

function promptOf(input: string | undefined): string {
  const [name = "a", blocks = "0"] = (input ?? "").trim().split(/\s+/);
  const count = Math.min(30, Math.max(0, Number(blocks) || 0));
  return [`Story ${name}.${words(START)}`, ...Array.from({ length: count }, (_, i) => `Message ${i + 1}:${words(BLOCK)}`)].join("\n\n");
}

/** The call typed after the blocks; a session's turn when none is. */
const callOf = (input: string | undefined) => (["stream", "complete"] as const).find((call) => input?.trim().split(/\s+/)[2] === call) ?? null;

/** What the host says of the same prompt sent by a plain call. */
async function plainly(host: AnnaHost, call: "stream" | "complete", systemPrompt: string) {
  const request = { systemPrompt, messages: [{ role: "user" as const, content: ASKED }], modelPreferences: hint(DEFAULT_MODEL), thinking: THINKING_OFF, maxTokens: MOST };
  if (call === "complete") {
    const { usage, _meta } = await host.llm.complete(request, null);
    return { usage, took: _meta?.quotaConsumed ?? null };
  }
  let end: LlmFrame | null = null;
  for await (const frame of host.llm.stream(request, new AbortController().signal, null)) if (frame.event === "complete") end = frame;
  return { usage: end?.usage ?? null, took: end?._meta?.quotaConsumed ?? null };
}

export const cacheShareStep: ModelStep = {
  name: "cacheShare",
  input: "Name, and blocks: a 0",
  spends: (catalog, input) => (named(catalog, DEFAULT_MODEL)
    ? [{ model: DEFAULT_MODEL, input: tokensOf(promptOf(input)), maxTokens: MOST, session: callOf(input) === null }] : null),
  run: async (host, { input }) => {
    const system_prompt = promptOf(input);
    const call = callOf(input);
    if (call) return { asked: input ?? null, at: new Date().toISOString(), ...(await plainly(host, call, system_prompt).catch((error) => ({ refused: refusalOf(error) }))) };
    const session = (await host.agent.create({ system_prompt }, null)).app_session_uuid;
    const said: Record<string, unknown> = { asked: input ?? null, at: new Date().toISOString() };
    try {
      const stream = host.agent.run(
        { app_session_uuid: session, content: ASKED, run_id: unique(), maxTokens: MOST, modelPreferences: hint(DEFAULT_MODEL), thinking: THINKING_OFF },
        { firstFrameTimeoutMs: 20_000 },
      );
      for await (const frame of stream as AsyncIterable<Frame>) {
        if (frame.event === "context") said.usage = frame.usage ?? null;
        const done = frame.choices?.[0]?.delta?.task_complete;
        if (done) said.end = done.token_usage ?? null;
      }
    } catch (error) {
      said.refused = refusalOf(error);
    } finally {
      await host.agent.remove({ app_session_uuid: session }).catch(() => undefined);
    }
    return said;
  },
};
