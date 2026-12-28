import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { FakeStore, type Call } from "./fake/store";
import { openWindow } from "./fake/window";

// How long a person waits between the press and the model, counted in calls made one after the other: on the
// platform a call of the storage takes a quarter of a second, and opening a session about two. Each of these waits
// for the one before it because the turn needs it to:
//   the turn taken in its root, before anything of the story is read for it, or two windows could each answer;
//   the story, its memory and the settings, listed together, to know whether what this page holds of them is as it is;
//   its card and its persona, which the story names, listed the same way, then read by a page that does not hold them;
//   the session, opened on the prompt all of that makes, the person's message going into the story meanwhile;
//   the root again with that session, or a page that takes the turn over could not read back what was paid for.

const CALL = 100;
const SESSION = 800;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 28, 10) });
});
afterEach(() => vi.useRealTimers());

async function settled<T>(work: Promise<T>): Promise<T> {
  let over = false;
  const end = () => (over = true);
  work.then(end, end);
  while (!over) await vi.advanceTimersByTimeAsync(10);
  return work;
}

/** A page that has just opened a conversation, each call to the host taking what it takes; and how many calls one
 *  after the other, the session apart, it makes from an ask until its run leaves. */
async function opened() {
  const store = new FakeStore();
  const made = await openWindow(store);
  const card = await settled(made.data.characters.create({ name: "Ana", description: "A baker.", greeting: "Welcome." } as never));
  await settled(made.data.personas.create({ name: "Alex", description: "" } as never));
  const { id } = await settled(made.data.conversations.create({ character_id: card.id, persona_id: null, model_id: null }));
  made.host.halt();
  const { data, host } = await openWindow(store);
  const sent: number[] = [];
  host.beforeCall = async (call: Call) => {
    if (call === "run") sent.push(Date.now());
    else await new Promise((resolve) => setTimeout(resolve, call === "session" ? SESSION : CALL));
  };
  await settled(data.conversations.get(id));
  await settled(data.turns.state(id));
  const waits = async (mode: "send" | "regenerate" | "continue"): Promise<number> => {
    await vi.advanceTimersByTimeAsync(60_000);
    const [from, before] = [Date.now(), sent.length];
    await settled(data.turns.start({ conversation_id: id, mode, ...(mode === "send" ? { content: "Hello." } : {}) }));
    for (let ms = 0; ms < 10_000 && sent.length === before; ms += 10) await vi.advanceTimersByTimeAsync(10);
    expect(sent).toHaveLength(before + 1);
    return (sent[before] - from - SESSION) / CALL;
  };
  return waits;
}

test("the first ask of a page leaves after five calls of the storage in a row and a session opened, and the next ones after four", async () => {
  const waits = await opened();
  expect(await waits("send")).toBeCloseTo(5, 0);
  for (const mode of ["send", "regenerate", "continue"] as const) expect(await waits(mode), mode).toBeCloseTo(4, 0);
});
