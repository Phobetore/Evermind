import { beforeEach, describe, expect, test, vi } from "vitest";
import type { Taken } from "./taking";

const kept = new Map<string, string>();
vi.mock("@/data", () => ({
  data: {
    device: {
      get: (key: string) => kept.get(key) ?? null, set: (key: string, value: string) => void kept.set(key, value), remove: (key: string) => void kept.delete(key),
      keys: () => [...kept.keys()], onChange: () => () => {},
    },
  },
}));

const CONVO = { kind: "conversation", id: "c1" } as const;
const full = new Error("full");
/** A page that says the refusals of conversations, and what it was told. */
async function list(says: (kind: string) => boolean = (kind) => kind === "conversation") {
  const { onTaken } = await import("./taking");
  const told: Taken[] = [];
  return { told, stop: onTaken(({ kind }) => says(kind), (end) => told.push(end)) };
}
const taking = async (work: () => Promise<unknown>, what: Parameters<typeof import("./taking").taking>[0] = CONVO) => (await import("./taking")).taking(what, work);

beforeEach(() => {
  kept.clear();
  vi.resetModules();
});

describe("what the page takes away", () => {
  test("each page on screen hears when it ends, whether or not it went", async () => {
    const [one, other] = [await list(), await list(() => false)];
    await (await taking(async () => {})).work();
    const refused = await taking(() => Promise.reject(full));
    await expect(refused.work()).rejects.toBe(full);
    // Its window is there to say why.
    for (const { told } of [one, other]) expect(told).toEqual([{ ...CONVO, gone: true, refused: [] }, { ...CONVO, gone: false, refused: [] }]);
    one.stop();
    await (await taking(async () => {})).work();
    expect([one.told, other.told].map((told) => told.length)).toEqual([2, 3]);
  });

  test("a refusal whose window was left is said once, by a page that has a place for it", async () => {
    const [elsewhere, one, two] = [await list(() => false), await list(), await list()];
    const deletion = await taking(() => Promise.reject(full));
    const going = deletion.work();
    deletion.left();
    await expect(going).rejects.toBe(full);
    expect(elsewhere.told).toEqual([{ ...CONVO, gone: false, refused: [] }]);
    expect(one.told).toEqual([{ ...CONVO, gone: false, refused: [{ ...CONVO, error: full }] }]);
    expect(two.told).toEqual([{ ...CONVO, gone: false, refused: [] }]);
  });

  test("or by the first that comes, when none was there", async () => {
    const deletion = await taking(() => Promise.reject(full));
    const going = deletion.work();
    deletion.left();
    await expect(going).rejects.toBe(full);
    expect((await list(() => false)).told).toEqual([]);
    expect((await list()).told).toEqual([{ ...CONVO, gone: false, refused: [{ ...CONVO, error: full }] }]);
    expect((await list()).told).toEqual([]);
  });

  test("each of several refused meanwhile is said, and none by a page that has no place for it", async () => {
    const all = [CONVO, { kind: "card", id: "her" }, { kind: "conversation", id: "c2" }] as const;
    for (const what of all) {
      const deletion = await taking(() => Promise.reject(full), what);
      const going = deletion.work();
      deletion.left();
      await expect(going).rejects.toBe(full);
    }
    const said = (told: Taken[]) => told.map(({ refused }) => refused.map(({ id }) => id));
    expect(said((await list()).told)).toEqual([["c1", "c2"]]);
    expect(said((await list((kind) => kind === "card")).told)).toEqual([["her"]]);
  });

  test("the draft of a conversation goes with it, and stays with one that is refused", async () => {
    kept.set("evermind:draft:c1", "I was about to say");
    await expect((await taking(() => Promise.reject(full))).work()).rejects.toBe(full);
    await (await taking(async () => {}, { kind: "card", id: "c1" })).work();
    expect(kept.size).toBe(1);
    await (await taking(async () => {})).work();
    expect(kept.size).toBe(0);
  });
});
