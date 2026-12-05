import { describe, expect, it, vi } from "vitest";
import { buildChatPayload } from "./index";
import * as repeats from "./repeats";

// What a recorded case cannot hold: how often a story sent to a model is read for its loops.

// Each reading of a text for its loops is counted, and still reads it.
vi.mock("./repeats", async (importOriginal) => {
  const original = await importOriginal<typeof import("./repeats")>();
  return {
    ...original,
    cutBeforeRepeat: vi.fn(original.cutBeforeRepeat),
    cutRepeat: vi.fn(original.cutRepeat),
  };
});

describe("what is sent of a character's turn", () => {
  it("a story built twice reads each reply of it once", () => {
    // Every turn of the window is read at each build, twice a build, and a turn builds two or
    // three times: each reply of a long story, read again each time, would cost about a second a
    // build.
    const before = vi.mocked(repeats.cutBeforeRepeat);
    const kept = vi.mocked(repeats.cutRepeat);
    before.mockClear();
    kept.mockClear();
    const replies = Array.from(
      { length: 100 },
      (_, n) => `*She answers the question number ${n}.* It is the ${n}th answer of the night.`,
    );
    const messages = replies.flatMap((reply, n) => [
      { role: "user", variants: [`Question ${n}?`], position: 2 * n },
      { role: "assistant", variants: [reply], position: 2 * n + 1 },
    ]);
    for (let build = 0; build < 2; build++) {
      const built = buildChatPayload({
        character: { name: "Ana" },
        persona: { name: "Alex" },
        conversation: {},
        messages,
        connection: { context_size: 100_000 },
      });
      expect(built.stats.messages_included).toBe(200);
    }
    const read = [...before.mock.calls, ...kept.mock.calls].map(([text]) => text);
    expect(read.sort()).toStrictEqual([...replies].sort());
  });
});
