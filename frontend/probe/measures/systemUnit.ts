/** What the 32,000 a session's system prompt may hold are counted in: UTF-16 units, code points or
 *  bytes. Sessions are made and removed, no turn is sent: nothing is spent. */
import { connect, SYSTEM_MAX } from "@/data/anna/host";
import type { PlainStep } from "../steps";
import { emoji, isObject, letters, refusalOf, sizes } from "./shared";

/** Each prompt and its sizes: letters, one of each; emoji, two units, one code point and four bytes
 *  each. Accepted or refused, the five say which count the host keeps. */
export const PROMPTS: [string, () => string][] = [
  ["32,000 letters", () => letters(SYSTEM_MAX)],
  ["32,001 letters", () => letters(SYSTEM_MAX + 1)],
  ["16,000 emoji", () => emoji(SYSTEM_MAX)],
  ["16,001 emoji", () => emoji(SYSTEM_MAX + 2)],
  ["32,000 emoji", () => emoji(2 * SYSTEM_MAX)],
];

export const systemUnitStep: PlainStep = {
  name: "systemUnit",
  run: async () => {
    const host = await connect();
    const prompts = [];
    for (const [prompt, make] of PROMPTS) {
      const text = make();
      let made: unknown;
      try {
        made = await host.agent.create({ system_prompt: text }, null);
      } catch (error) {
        prompts.push({ prompt, ...sizes(text), accepted: false, granted_tools: null, refused: refusalOf(error) });
        continue;
      }
      // What the session says it was granted, when the host says it at its making.
      const granted = isObject(made) ? (made.granted_tools ?? null) : null;
      const removed = await host.agent.remove({ app_session_uuid: (made as { app_session_uuid: string }).app_session_uuid })
        .then(() => true, (error: unknown) => refusalOf(error));
      prompts.push({ prompt, ...sizes(text), accepted: true, granted_tools: granted, refused: null, ...(removed === true ? {} : { removeRefused: removed }) });
    }
    return { prompts };
  },
};
