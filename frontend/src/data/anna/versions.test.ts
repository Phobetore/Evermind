import { describe, expect, test } from "vitest";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import { openWindow } from "./fake/window";

/** A window, its modules, and every call it made, with the key each named. */
async function windowOn(store: FakeStore) {
  const { host, data } = await openWindow(store);
  const story = await import("./story");
  const kv = await import("./kv");
  const calls: { call: Call; key: string }[] = [];
  host.beforeCall = async (call, key) => {
    calls.push({ call, key });
  };
  return { host, data, story, kv, calls };
}

type Win = Awaited<ReturnType<typeof windowOn>>;

function server(store: FakeStore) {
  const { storage } = new FakeHost(store);
  return {
    value: async <T = Record<string, unknown>>(key: string) => (await storage.get({ key })).value as T,
    remove: async (key: string) => {
      await storage.delete({ key });
    },
    keys: async (prefix: string) => {
      const out: { key: string; size: number }[] = [];
      let cursor: string | undefined;
      do {
        const page = await storage.list({ prefix, limit: 500, ...(cursor ? { cursor } : {}) });
        out.push(...page.items.map((i) => ({ key: i.key, size: i.size_bytes })));
        cursor = page.next_cursor ?? undefined;
      } while (cursor);
      return out;
    },
  };
}

const NOW = "2026-11-29T10:00:00+00:00";
/** A whole reply's ending, as a turn writes it. */
const WHOLE = { perf: { gen_seconds: 1, first_token_seconds: 0.1, tokens_per_s: null } };

/** A card, a conversation on its greeting, the person's message and a first reply of `size`. */
async function scene(size: number) {
  const store = new FakeStore();
  const a = await windowOn(store);
  const card = await a.data.characters.create({ name: "Ana", description: "A baker.", greeting: "Welcome." } as never);
  const convo = await a.data.conversations.create({ character_id: card.id, persona_id: null, model_id: null });
  const id = convo.id;
  const user = await a.story.append(id, {
    id: a.kv.id32(), role: "user", variants: ["Hello."], active_index: 0, meta: { unanswered: true }, created_at: NOW,
  }, "first");
  const { reply } = await a.story.writeTurn(id, {
    key: a.kv.id32(), answering: { id: user.id, at: 1, unanswered: null },
    reply: { body: text(0, size), ending: WHOLE, atCeiling: false, sent: null, cut: null }, now: NOW,
  });
  return { store, a, id, reply: reply! };
}

/** Version `n` of a reply, `size` characters, each one its own. */
const text = (n: number, size: number) => `${n}:`.padEnd(size, String.fromCharCode(97 + (n % 26)));

/** A new version of the reply, as a regeneration writes it; `ending` null for one cut short. */
const regenerate = (w: Win, id: string, target: string, n: number, size: number, ending: Record<string, unknown> | null = WHOLE) =>
  w.story.writeVersion(id, {
    key: w.kv.id32(), target: { id: target, at: 2, index: n }, continues: false,
    reply: { body: text(n, size), ending, atCeiling: false, sent: null, cut: null }, now: NOW,
  });

/** How many versions of the reply are apart, one to a leaf. */
async function singlesOf(store: FakeStore, id: string, replyId: string): Promise<number> {
  const root = await server(store).value<{ tail: { id: string; away?: Record<string, number[]> }[] }>(`c/${id}`);
  const away = root.tail.find((m) => m.id === replyId)!.away ?? {};
  return Object.values(away).filter((list) => list.length === 1).length;
}

describe("versions without a limit", () => {
  test("three hundred regenerations of a reply of 8 KB, then a reload: no version falls, and the arrows go from one to the other", async () => {
    const { store, a, id, reply } = await scene(8_000);
    for (let n = 1; n <= 300; n++) {
      const { reply: got } = await a.story.writeVersion(id, {
        key: a.kv.id32(), target: { id: reply.id, at: 2, index: n }, continues: false,
        reply: { body: text(n, 8_000), ending: WHOLE, atCeiling: false, sent: null, cut: null }, now: NOW,
      });
      expect(got).toMatchObject({ active_index: n, content: text(n, 8_000) });
    }
    // Every root and every leaf within what one value holds, and the versions in packs.
    const leaves = await server(store).keys(`v/${id}/`);
    expect(leaves.every((l) => l.size <= 262_144)).toBe(true);
    expect(leaves.length).toBeLessThan(40);
    const b = await windowOn(store);
    const opened = (await b.story.read(id))!.messages[2];
    expect(opened.variants).toHaveLength(301);
    expect(opened.content).toBe(text(300, 8_000));
    for (let n = 0; n <= 300; n++) {
      const shown = await b.data.messages.update(reply.id, { active_index: n });
      expect(shown.content).toBe(text(n, 8_000));
      expect(shown.variants).toHaveLength(301);
    }
    // Read again by a third window: each version where the arrows left it.
    const c = await windowOn(store);
    const again = (await c.story.read(id))!.messages[2];
    expect(again.content).toBe(text(300, 8_000));
    const whole = await c.story.readWhole(id);
    expect(whole!.incomplete).toBe(false);
    expect(whole!.messages[2].variants).toEqual(Array.from({ length: 301 }, (_, n) => text(n, 8_000)));
  }, 120_000);

  test("opening a conversation reads no leaf of versions", async () => {
    const { store, a, id, reply } = await scene(30_000);
    for (let n = 1; n <= 20; n++) await regenerate(a, id, reply.id, n, 30_000);
    expect((await server(store).keys(`v/${id}/`)).length).toBeGreaterThan(0);
    const b = await windowOn(store);
    const got = await b.data.conversations.get(id);
    expect(got.messages![2].variants).toHaveLength(21);
    expect(got.messages![2].content).toBe(text(20, 30_000));
    expect(b.calls.filter((c) => c.key.startsWith("v/"))).toEqual([]);
  });

  test("a story read whole in passing leaves nothing of it in the page, and asks again only for what is missing", async () => {
    const { store, a, id, reply } = await scene(60_000);
    for (let n = 1; n <= 6; n++) await regenerate(a, id, reply.id, n, 60_000);
    // Two messages in a closed page, then the reply and its versions.
    await a.story.append(id, {
      id: a.kv.id32(), role: "user", variants: ["p".repeat(120_000)], active_index: 0, meta: {}, created_at: NOW,
    }, "last");
    const b = await windowOn(store);
    const under = async () => [...(await server(store).keys(`m/${id}/`)), ...(await server(store).keys(`v/${id}/`))].map((k) => k.key).sort();
    const asked = () => b.calls.splice(0).filter((c) => c.call === "get" && /^[cmv]\//.test(c.key)).map((c) => c.key).sort();
    expect((await under()).map((key) => key[0])).toContain("m");
    for (let again = 0; again < 2; again++) {
      expect((await b.story.readWhole(id, undefined, { passing: true }))!.messages[2].variants).toHaveLength(7);
      expect(asked()).toEqual([`c/${id}`, ...(await under())]);
    }
    await expect(b.story.locate(reply.id)).rejects.toMatchObject({ kind: "not_found" });
    const gone = (await server(store).keys(`v/${id}/`))[0].key;
    const all = await under();
    await server(store).remove(gone);
    expect((await b.story.readWhole(id, undefined, { passing: true }))!.versionsLost).toBe(true);
    expect(asked()).toEqual([`c/${id}`, `c/${id}`, ...all, gone].sort());
    // Read by the interface, it stays.
    await b.story.readWhole(id);
    asked();
    await b.story.readWhole(id, undefined, { passing: true });
    expect(asked()).toEqual([`c/${id}`, `c/${id}`, gone, gone].sort());
  });

  test("a message written by hand without its list of versions is read with those that are apart", async () => {
    const { store, a, id, reply } = await scene(60_000);
    for (let n = 1; n <= 4; n++) await regenerate(a, id, reply.id, n, 60_000);
    const root = await server(store).value<{ tail: { id: string; variants?: string[]; away?: Record<string, number[]> }[] }>(`c/${id}`);
    const kept = root.tail.find((m) => m.id === reply.id)!;
    const [apart] = Object.values(kept.away!)[0];
    delete kept.variants;
    const whole = await a.story.versionsOf(id, kept as never);
    expect(whole.message.variants[apart]).toBe(text(apart, 60_000));
    delete kept.away;
    expect(await a.story.versionsOf(id, kept as never)).toEqual({ message: kept, incomplete: false });
  });

  test("a version kept apart takes its marks with it, and brings them back when it is shown", async () => {
    const { store, a, id, reply } = await scene(60_000);
    // Version 1 cut short, then others that send it apart.
    await regenerate(a, id, reply.id, 1, 60_000, null);
    for (let n = 2; n <= 5; n++) await regenerate(a, id, reply.id, n, 60_000);
    const b = await windowOn(store);
    const now = (await b.story.read(id))!.messages[2];
    expect(now.variants[1]).toBe("");
    expect(now.meta.interrupted).toBeUndefined();
    const chosen = await b.data.messages.update(reply.id, { active_index: 1 });
    expect(chosen).toMatchObject({ content: text(1, 60_000), meta: { interrupted: [1] } });
    const back = await b.data.messages.update(reply.id, { active_index: 5 });
    expect(back.content).toBe(text(5, 60_000));
    // Still in the message, the mark stays with it.
    const c = await windowOn(store);
    const whole = (await c.story.readWhole(id))!.messages[2];
    expect(whole.meta.interrupted).toEqual([1]);
  });

  test("the mark of a version stopped for repeating itself goes apart with it, alone or in a pack, and comes back when it is shown", async () => {
    // 60 KB each: the first sent apart alone. 8 KB each: those apart go together in packs.
    for (const [size, most] of [[60_000, 5], [8_000, 60]]) {
      const { store, a, id, reply } = await scene(size);
      const mark = { model_id: "m", sent: "1:" };
      await a.story.writeVersion(id, {
        key: a.kv.id32(), target: { id: reply.id, at: 2, index: 1 }, continues: false,
        reply: { body: text(1, size), ending: WHOLE, atCeiling: false, sent: null, cut: null, repeated: mark }, now: NOW,
      });
      expect((await a.story.read(id))!.messages[2].meta.repeated).toEqual({ "1": mark });
      for (let n = 2; n <= most; n++) await regenerate(a, id, reply.id, n, size);
      const b = await windowOn(store);
      const now = (await b.story.read(id))!.messages[2];
      expect(now.variants[1]).toBe("");
      expect(now.meta.repeated).toBeUndefined();
      expect(await b.data.messages.update(reply.id, { active_index: 1 })).toMatchObject({ content: text(1, size), meta: { repeated: { "1": mark } } });
      // Read with every version, as a branch copies it, the mark is at its version's place.
      await b.data.messages.update(reply.id, { active_index: most });
      const branch = await b.data.messages.branch(reply.id);
      const copied = (await (await windowOn(store)).story.readWhole(branch.id))!.messages[2];
      expect(copied.variants[1]).toBe(text(1, size));
      expect(copied.meta.repeated).toEqual({ "1": mark });
    }
  });

  test("a branch keeps every version, under names of its own", async () => {
    const { store, a, id, reply } = await scene(8_000);
    for (let n = 1; n <= 60; n++) await regenerate(a, id, reply.id, n, 8_000);
    const b = await windowOn(store);
    await b.story.read(id);
    const branch = await b.data.messages.branch(reply.id);
    expect(branch.id).not.toBe(id);
    const named = await server(store).keys(`v/${branch.id}/`);
    expect(named.length).toBeGreaterThan(0);
    // The source gone, the branch still reads whole.
    await b.data.conversations.remove(id);
    await b.kv.idle();
    expect(await server(store).keys(`v/${id}/`)).toEqual([]);
    const c = await windowOn(store);
    const whole = await c.story.readWhole(branch.id);
    expect(whole!.incomplete).toBe(false);
    expect(whole!.messages[2].variants).toEqual(Array.from({ length: 61 }, (_, n) => text(n, 8_000)));
    await c.story.read(branch.id);
    expect((await c.data.messages.update(whole!.messages[2].id, { active_index: 7 })).content).toBe(text(7, 8_000));
  });

  test("a branch whose versions cannot all be read is refused, and nothing of it is written", async () => {
    const { store, a, id, reply } = await scene(60_000);
    for (let n = 1; n <= 6; n++) await regenerate(a, id, reply.id, n, 60_000);
    const leaves = await server(store).keys(`v/${id}/`);
    expect(leaves.length).toBeGreaterThan(0);
    await server(store).remove(leaves[0].key);
    const b = await windowOn(store);
    await b.story.read(id);
    await expect(b.data.messages.branch(reply.id)).rejects.toMatchObject({ kind: "not_found" });
    await b.kv.idle();
    expect((await server(store).keys("c/")).map((k) => k.key)).toEqual([`c/${id}`]);
    expect((await server(store).keys("v/")).filter((k) => !k.key.startsWith(`v/${id}/`))).toEqual([]);
  });

  test("a branch reads no version of the messages after its point, and one missing there does not refuse it", async () => {
    const { store, a, id, reply } = await scene(60_000);
    for (let n = 1; n <= 6; n++) await regenerate(a, id, reply.id, n, 60_000);
    const leaves = await server(store).keys(`v/${id}/`);
    expect(leaves.length).toBeGreaterThan(0);
    await server(store).remove(leaves[0].key);
    const b = await windowOn(store);
    const person = (await b.story.read(id))!.messages[1];
    const branch = await b.data.messages.branch(person.id);
    expect(branch.id).not.toBe(id);
    expect(b.calls.filter((c) => c.call === "get" && c.key.startsWith(`v/${id}/`))).toEqual([]);
    const whole = await b.story.readWhole(branch.id);
    expect(whole!.messages.map((m) => m.variants)).toEqual([["Welcome."], ["Hello."]]);
  });

  test("a branch made while another window puts the versions it reads in a pack keeps every one of them", async () => {
    const { store, a, id, reply } = await scene(8_000);
    const singles = () => singlesOf(store, id, reply.id);
    let n = 0;
    // As many versions apart, one to a leaf, as a message keeps before the next goes into a pack.
    while ((await singles()) < a.story.PACK_AFTER) await regenerate(a, id, reply.id, ++n, 8_000);
    const b = await windowOn(store);
    await b.story.read(id);
    let packed = false;
    b.host.beforeCall = async (call, key) => {
      if (packed || call !== "get" || !key.startsWith(`v/${id}/`)) return;
      packed = true;
      // The leaf this read is for goes into a pack, and is deleted, before the read lands.
      await regenerate(a, id, reply.id, ++n, 8_000);
      await a.kv.idle();
    };
    const branch = await b.data.messages.branch(reply.id);
    expect(packed).toBe(true);
    expect(await singles()).toBeLessThan(a.story.PACK_AFTER);
    const c = await windowOn(store);
    const whole = await c.story.readWhole(branch.id);
    expect(whole!.incomplete).toBe(false);
    expect(whole!.messages[2].variants).toEqual(Array.from({ length: n + 1 }, (_, i) => text(i, 8_000)));
  });

  test("a version read at its place is found in its message or in its leaf, even one another window packs meanwhile, and is told gone once its leaf is", async () => {
    const { store, a, id, reply } = await scene(8_000);
    let n = 0;
    while ((await singlesOf(store, id, reply.id)) < a.story.PACK_AFTER) await regenerate(a, id, reply.id, ++n, 8_000);
    const b = await windowOn(store);
    const at = (w: Win, index: number) => w.story.versionAt(id, { id: reply.id, at: 2, index }, "k".repeat(32));
    expect(await at(b, n)).toEqual({ text: text(n, 8_000), written: false });
    expect(b.calls.filter((c) => c.key.startsWith("v/"))).toEqual([]);
    let packed = false;
    b.host.beforeCall = async (call, key) => {
      if (packed || call !== "get" || !key.startsWith(`v/${id}/`)) return;
      packed = true;
      await regenerate(a, id, reply.id, ++n, 8_000);
      await a.kv.idle();
    };
    expect(await at(b, 0)).toEqual({ text: text(0, 8_000), written: false });
    expect(packed).toBe(true);
    expect(await at(b, n + 1)).toBeNull();
    for (const leaf of await server(store).keys(`v/${id}/`)) await server(store).remove(leaf.key);
    expect(await at(await windowOn(store), 0)).toBeNull();
  });

  test("a version for a reply the story no longer ends on is not written", async () => {
    const { store, a, id, reply } = await scene(1_000);
    await a.story.append(id, {
      id: a.kv.id32(), role: "user", variants: ["And then?"], active_index: 0, meta: {}, created_at: NOW,
    }, "second");
    const got = await regenerate(a, id, reply.id, 1, 1_000);
    expect(got).toEqual({ reply: null, there: true });
    const root = await server(store).value<{ tail: { id: string; variants: string[] }[] }>(`c/${id}`);
    expect(root.tail.find((m) => m.id === reply.id)!.variants).toEqual([text(0, 1_000)]);
  });

  test("a version written again by its key, after a write whose answer was lost, is written once", async () => {
    const { store, a, id, reply } = await scene(1_000);
    const w = {
      key: a.kv.id32(), target: { id: reply.id, at: 2, index: 1 }, continues: false,
      reply: { body: text(1, 1_000), ending: WHOLE, atCeiling: false, sent: null, cut: null }, now: NOW,
    };
    // Written, but nobody hears so, nor can read it back: the turn's end makes it again.
    a.host.failNext("set", "transport", { applied: true });
    for (let i = 0; i < 6; i++) a.host.failNext("get", "transport");
    await expect(a.story.writeVersion(id, w)).rejects.toMatchObject({ kind: "network" });
    const again = await a.story.writeVersion(id, w);
    expect(again.reply).toMatchObject({ variants: [text(0, 1_000), text(1, 1_000)] });
    const root = await server(store).value<{ tail: { id: string; variants: string[] }[] }>(`c/${id}`);
    expect(root.tail.find((m) => m.id === reply.id)!.variants).toHaveLength(2);
  });

  test("only a whole version dates the conversation, and moves it up its list", async () => {
    const { store, a, id, reply } = await scene(1_000);
    const dated = async () => {
      const root = await server(store).value<{ updated_at: string; rewritten_at?: string }>(`c/${id}`);
      return [root.updated_at, root.rewritten_at];
    };
    const [before] = await dated();
    const at = (n: number, now: string, ending: Record<string, unknown> | null) => a.story.writeVersion(id, {
      key: a.kv.id32(), target: { id: reply.id, at: 2, index: n }, continues: false,
      reply: { body: text(n, 1_000), ending, atCeiling: false, sent: null, cut: null }, now,
    });
    await at(1, "2026-11-29T11:00:00+00:00", null);
    expect(await dated()).toEqual([before, undefined]);
    await at(2, "2026-11-29T12:00:00+00:00", WHOLE);
    expect(await dated()).toEqual(["2026-11-29T12:00:00+00:00", "2026-11-29T12:00:00+00:00"]);
    // Whole as it came, but more than the message holds: cut short, and no date either.
    await a.story.writeVersion(id, {
      key: a.kv.id32(), target: { id: reply.id, at: 2, index: 3 }, continues: false,
      reply: { body: "é".repeat(150_000), ending: WHOLE, atCeiling: false, sent: null, cut: null }, now: "2026-11-29T13:00:00+00:00",
    });
    expect(await dated()).toEqual(["2026-11-29T12:00:00+00:00", "2026-11-29T12:00:00+00:00"]);
  });

  test("the versions sent apart are the largest first", async () => {
    const { store, a, id, reply } = await scene(10_000);
    await regenerate(a, id, reply.id, 1, 60_000);
    await regenerate(a, id, reply.id, 2, 30_000);
    // The new one shown makes the message too large by less than the largest of the others.
    await regenerate(a, id, reply.id, 3, 150_000);
    const root = await server(store).value<{ tail: { id: string; variants: string[]; away?: Record<string, number[]> }[] }>(`c/${id}`);
    const kept = root.tail.find((m) => m.id === reply.id)!;
    expect(Object.values(kept.away ?? {})).toEqual([[1]]);
    expect(kept.variants).toEqual([text(0, 10_000), "", text(2, 30_000), text(3, 150_000)]);
  });

  test("a version kept apart, chosen, is back in its message, and its leaf goes", async () => {
    const { store, a, id, reply } = await scene(60_000);
    for (let n = 1; n <= 6; n++) await regenerate(a, id, reply.id, n, 60_000);
    const awayOf = async () =>
      (await server(store).value<{ tail: { id: string; away?: Record<string, number[]> }[] }>(`c/${id}`)).tail.find((m) => m.id === reply.id)!.away ?? {};
    const [name, [index]] = Object.entries(await awayOf()).find(([, list]) => list.length === 1)!;
    await a.story.read(id);
    expect((await a.data.messages.update(reply.id, { active_index: index })).content).toBe(text(index, 60_000));
    expect(Object.values(await awayOf()).flat()).not.toContain(index);
    expect((await server(store).keys(`v/${id}/`)).map((k) => k.key)).not.toContain(`v/${id}/${name}`);
  });

  test("half a pair of surrogates weighs more than the whole pair, so the longest start that fits never ends on one", async () => {
    const { a } = await scene(10);
    expect(a.kv.sizeOf("\ud83d")).toBeGreaterThan(a.kv.sizeOf("😀"));
    expect(a.kv.sizeOf("x\ud83d")).toBeGreaterThan(a.kv.sizeOf("x😀"));
  });

  test("cutting a reply away takes the leaves of its versions with it", async () => {
    const { store, a, id, reply } = await scene(60_000);
    for (let n = 1; n <= 6; n++) await regenerate(a, id, reply.id, n, 60_000);
    expect((await server(store).keys(`v/${id}/`)).length).toBeGreaterThan(0);
    await a.story.read(id);
    await a.data.messages.removeFrom(reply.id);
    expect(await server(store).keys(`v/${id}/`)).toEqual([]);
  });
});

