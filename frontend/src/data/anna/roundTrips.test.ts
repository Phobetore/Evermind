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

/** A page that has just opened a conversation, each call to the host taking what it takes. `waits`: how many calls one
 *  after the other, the session apart, it makes from an ask until its run leaves; `timed`: how many a work of the page
 *  takes, and which. */
async function opened() {
  const store = new FakeStore();
  const made = await openWindow(store);
  const card = await settled(made.data.characters.create({ name: "Ana", description: "A baker.", greeting: "Welcome." } as never));
  await settled(made.data.personas.create({ name: "Alex", description: "" } as never));
  const { id } = await settled(made.data.conversations.create({ character_id: card.id, persona_id: null, model_id: null }));
  made.host.halt();
  const { data, host } = await openWindow(store);
  const sent: number[] = [];
  let asked: string[] = [];
  host.beforeCall = async (call: Call, key: string) => {
    asked.push(call === "catalog" ? call : `${call} ${key.split("/")[0]}`);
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
  const timed = async (work: () => Promise<unknown>): Promise<{ inARow: number; calls: string[] }> => {
    asked = [];
    const from = Date.now();
    await settled(work());
    return { inARow: (Date.now() - from) / CALL, calls: asked.sort() };
  };
  return { waits, timed, data, id };
}

test("the first ask of a page leaves after five calls of the storage in a row and a session opened, and the next ones after four", async () => {
  const { waits } = await opened();
  expect(await waits("send")).toBeCloseTo(5, 0);
  for (const mode of ["send", "regenerate", "continue"] as const) expect(await waits(mode), mode).toBeCloseTo(4, 0);
});

test("the forecast adds no trip: what an action takes is worked out of what the outlook reads, and the list of models comes beside it", async () => {
  const { timed, data, id } = await opened();
  const outlook = () => timed(() => data.conversations.outlook(id, { only: "current" }));
  const reads = ["list c", "list char", "list f", "list hm", "list per", "list set"];
  const first = await outlook();
  expect(first.calls).toEqual(["catalog", "get char", "get per", ...reads]);
  expect(first.inARow).toBeCloseTo(3, 0);
  const next = await outlook();
  expect(next.calls).toEqual(reads);
  expect(next.inARow).toBeCloseTo(2, 0);
});

// The revision of the story, the root of the turn, listed then dated, and the two of an outlook: whether the next reply sets
// an update of the memory off is told of what they read, though the page has yet to look at that memory itself.
test("the end of a turn is told after five calls in a row, what its next reply takes adding none", async () => {
  const { waits, timed, data, id } = await opened();
  await waits("send");
  let ended = false;
  void data.turns.follow(id, (event) => void (ended ||= "end" in event));
  while (!ended) await vi.advanceTimersByTimeAsync(10);
  const { inARow } = await timed(() => data.turns.state(id));
  expect(inARow).toBeCloseTo(5, 0);
});

// What is drawn at once is in what those calls bring: a small copy of each portrait. The whole ones are read after, each
// by a call that nothing waits for.
test("the start page has its cards after three calls in a row, the opening of the store the first, and a whole portrait is one more, read apart", async () => {
  const store = new FakeStore();
  const made = await openWindow(store);
  for (const name of ["Ana", "Bo", "Cy"]) {
    const card = await settled(made.data.characters.create({ name, description: "A baker." } as never));
    const media = card.id.replace(/./g, (digit) => "fedcba9876543210"[parseInt(digit, 16)]);
    const host = made.host.storage;
    const root = await settled(host.get({ key: `char/${card.id}` }));
    await settled(host.set({ key: `media/${media}`, value: { type: "image/webp", data: "AAAA" } }));
    await settled(host.set({ key: `char/${card.id}`, value: { ...(root.value as object), avatar: { media, thumb: "data:image/webp;base64,AA" } } }));
  }
  const page = await openWindow(store);
  const asked: string[] = [];
  page.host.beforeCall = async (call: Call, key: string) => {
    asked.push(`${call} ${key.split("/")[0]}`);
    await new Promise((resolve) => setTimeout(resolve, CALL));
  };
  let from = Date.now();
  const tiles = await settled(page.data.characters.tiles());
  const drawn = (Date.now() - from) / CALL;
  expect(tiles.map((tile) => tile.avatar_url).filter(Boolean)).toHaveLength(3);
  expect(asked.filter((call) => call.endsWith("media"))).toEqual([]);
  expect(drawn).toBeCloseTo(3, 0);
  asked.length = 0;
  from = Date.now();
  await settled(page.data.characters.portrait!(tiles.find((tile) => tile.portrait)!.portrait!));
  expect(asked).toEqual(["get media"]);
  expect((Date.now() - from) / CALL).toBeCloseTo(1, 0);
});
