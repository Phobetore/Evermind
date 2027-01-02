/** What the host takes for a prompt it has read before. Typed beside the button: a name, and how many blocks of the
 *  story follow the same beginning ("a 0", then "a 1", "a 2"…). Each press opens a session of its own, as a reply of the
 *  edition does, whose system prompt begins like the one before it of the same name: pressed again a minute, or an hour
 *  later, it says what the host counted as read from its cache, and the Energy it took. */
import { DEFAULT_MODEL, THINKING_OFF } from "@/data/anna/model";
import { unique } from "@/data/anna/kv";
import type { Frame } from "@/data/anna/host";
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

export const cacheShareStep: ModelStep = {
  name: "cacheShare",
  input: "Name, and blocks: a 0",
  spends: (catalog, input) => (named(catalog, DEFAULT_MODEL)
    ? [{ model: DEFAULT_MODEL, input: tokensOf(promptOf(input)), maxTokens: MOST, session: true }] : null),
  run: async (host, { input }) => {
    const system_prompt = promptOf(input);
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
