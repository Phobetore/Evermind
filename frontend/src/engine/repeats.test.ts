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

  it("is kept for the texts read last only", () => {
    // A page stays open for days: what each reply it ever sent became is kept for the 1024 texts
    // read last, a long window and then some, and the one read longest ago is read again.
    const before = vi.mocked(repeats.cutBeforeRepeat);
    const texts = Array.from({ length: 1025 }, (_, n) => `*She answers the question number ${n}.*`);
    const send = (text: string) =>
      buildChatPayload({
        character: { name: "Ana" },
        persona: { name: "Alex" },
        conversation: {},
        messages: [
          { role: "user", variants: ["Well?"], position: 0 },
          { role: "assistant", variants: [text], position: 1 },
        ],
        connection: { context_size: 100_000 },
      });
    for (const text of texts.slice(0, 1024)) send(text);
    before.mockClear();
    // Read again, the first becomes the one read last, and the second the one read longest ago.
    send(texts[0]);
    expect(before).not.toHaveBeenCalled();
    send(texts[1024]);
    for (const text of [texts[0], texts[1], texts[1023]]) send(text);
    expect(before.mock.calls.map(([text]) => text)).toStrictEqual([texts[1024], texts[1]]);
  });
});
