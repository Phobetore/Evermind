import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { estimateTokens } from "@/engine/tokens";
import { penWith, replyWith } from "@/lib/energy";
import type { EnergyAhead, Outlook } from "@/types";
import type { Catalog } from "./host";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import type { Ask, Script } from "./fake/model";
import { openWindow } from "./fake/window";
import { DEFAULT_MODEL } from "./model";
import type { StoredMessage } from "./story";

// What each action will take of the person's Energy, said before it is asked for: with the prompts its call will be
// made of, at the price the host's list gives, and with the update of the memory it will set off.

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
/** The price of our model on the platform. */
const [IN, OUT] = [57.47, 180.08];
/** What the platform counted of a prompt for each token the engine estimates. */
const COUNTED = 0.905;
const taken = (read: number, wrote: number) => (read * IN + wrote * OUT) / 1e6;
/** What a token that its model has just read takes less than one it reads. */
const LESS = (IN - 6) / 1e6;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 28, 10) });
});
afterEach(() => vi.useRealTimers());

async function until(done: () => boolean | Promise<boolean>, most = 10 * MINUTE, step = 100): Promise<void> {
  for (let ms = 0; ms < most; ms += step) {
    if (await done()) return;
    await vi.advanceTimersByTimeAsync(step);
  }
  throw new Error("It never came.");
}

async function settled<T>(work: Promise<T>): Promise<T> {
  let out: { value: T } | { error: unknown } | null = null;
  work.then((value) => (out = { value }), (error: unknown) => (out = { error }));
  await until(() => out !== null);
  const got = out as unknown as { value: T } | { error: unknown };
  if ("error" in got) throw got.error;
  return got.value;
}

const priced = (inputCU: number, outputCU: number, more: object = {}): Catalog => ({
  models: [{
    modelName: DEFAULT_MODEL, serviceTypes: ["text"], pricing: { unit: "per_million_tokens", inputCU, outputCU },
    capabilities: { contextLength: 1_048_576, maxOutputTokens: 131_072, thinking: { supported: true, canDisable: true } }, ...more,
  }],
  quota: { remainingCU: 226.38 },
});

const words = (tokens: number) => "The tide comes in, and she waits. ".repeat(Math.ceil((tokens / COUNTED) * 3.5 / 34)).slice(0, Math.round((tokens / COUNTED) * 3.5));

/** The same in words that never repeat themselves, as a reply that does is stopped there: of plain letters, which the host
 *  here counts as any other character. */
let drawn = 0;
function prose(tokens: number): string {
  const most = Math.round((tokens / COUNTED) * 3.5);
  let text = "";
  while (text.length < most) text += `${((++drawn * 7_919) % 999_983).toString(26).replace(/\d/g, (digit) => "qrstuvwxyz"[Number(digit)])}x${drawn % 9 ? " " : ". "}`;
  return text.slice(0, most).trim();
}

/** A script that says what the platform would of a call: its prompt counted, what it wrote, and what both took, less for what
 *  its model has just read. */
function counting(text: string, read: number, wrote = Math.round(estimateTokens(text) * COUNTED)): Script {
  const prompt = Math.round(read * COUNTED);
  return { pieces: [text], usage: { prompt, completion: wrote }, credits: "priced" };
}
const readBy = (ask: Ask) => (ask.request
  ? ask.request.messages.reduce((sum, m) => sum + estimateTokens(m.content), estimateTokens(ask.request.systemPrompt ?? ""))
  : estimateTokens(ask.system ?? "") + estimateTokens(ask.content ?? ""));
const FACTS = JSON.stringify({ facts: Array.from({ length: 4 }, (_, i) => ({ content: `She keeps the lamp lit, night ${i}. ${words(40)}` })), summary: words(150) });

/** A conversation of Ana's in a page, on a host that counts and charges as the platform does, each reply of `wrote`
 *  tokens. */
async function scene({ greeting = "Welcome.", catalog = priced(IN, OUT), wrote = 80, card = {}, store = new FakeStore() }: {
  greeting?: string; catalog?: Catalog; wrote?: number; card?: object; store?: FakeStore;
} = {}) {
  store.model.setCatalog(catalog);
  store.model.answer("run", (ask) => counting(words(wrote), readBy(ask), wrote));
  store.model.answer("complete", (ask) => counting(FACTS, readBy(ask)));
  const { host, data } = await openWindow(store);
  const [story, kv, pass] = await Promise.all([import("./story"), import("./kv"), import("./pass")]);
  const calls: { call: Call; key: string }[] = [];
  host.beforeCall = (call, key) => void calls.push({ call, key });
  const made = await settled(data.characters.create({ name: "Ana", description: "A baker.", greeting, ...card } as never));
  const { id } = await settled(data.conversations.create({ character_id: made.id, persona_id: null, model_id: null }));
  const s = {
    store, host, data, id, calls, kv, pass,
    ahead: async (): Promise<EnergyAhead> => (await settled(data.conversations.outlook(id, { only: "current" }))).current.energy!,
    current: async () => (await settled(data.conversations.outlook(id, { only: "current" }))).current,
    reply: async (mode: "send" | "regenerate" | "continue" = "send", content = "And then?") => {
      await settled(data.turns.start({ conversation_id: id, mode, ...(mode === "send" ? { content } : {}) }));
      await until(async () => !(await data.turns.state(id)).running);
    },
    /** What the end of the last turn carries of the next. */
    glance: async () => ((await settled(data.turns.state(id))) as { glance?: Outlook["current"] | null }).glance!,
    /** The passes that left. */
    passes: () => store.model.completions.length,
    quiet: () => vi.advanceTimersByTimeAsync(MINUTE),
    async talk(n: number, says = (p: number) => `Turn ${p}. ${words(p % 2 ? 40 : 80)}`) {
      let at = (await story.head(id))!.story.last_position;
      for (let i = 0; i < 2 * n; i++) {
        at++;
        const message = {
          id: kv.id32(), role: at % 2 ? "user" : "assistant", variants: [says(at)], active_index: 0, meta: {}, created_at: "2026-12-28T10:00:00",
        } as Omit<StoredMessage, "position">;
        await settled(story.append(id, message, message.id));
      }
    },
  };
  return s;
}
type Scene = Awaited<ReturnType<typeof scene>>;
const learned = (s: Scene, value: object) => settled(new FakeHost(s.store).storage.set({ key: `hm/${DEFAULT_MODEL}`, value }));
/** What is learned of a model that wrote twenty replies of this length elsewhere. */
const usedTo = (avg: number) =>
  ({ token_ratio: COUNTED, token_ratio_n: 20, reply_tokens_avg: { short: { avg, n: 20 }, medium: { avg, n: 20 }, long: { avg, n: 20 } } });
const tookLast = ({ store: { model } }: Scene) => model.tookOf(model.runs.at(-1)!)!;

describe("a reply", () => {
  test("is foreseen at what its prompt and a reply of its length take", async () => {
    const { energyOf } = await import("./foreseen");
    const price = { price_in: IN, price_out: OUT };
    // The figures of the platform, on a story that begins.
    expect(energyOf(1_856, 400, 1_024, price).likely).toBeCloseTo(0.1787, 4);
    expect(energyOf(1_856, 400, 1_024, price).most).toBeCloseTo(0.2911, 4);
    // What it may write bounds what it is said to.
    expect(energyOf(1_856, 400, 200, price)).toEqual({ likely: taken(1_856, 200), most: taken(1_856, 200) });

    const s = await scene();
    const { used_tokens, energy } = await s.current();
    expect(energy!.reply.likely).toBeCloseTo(taken(used_tokens, 400), 9);
    expect(energy!.reply.most).toBeCloseTo(taken(used_tokens, 1_024), 9);
  });

  test("is foreseen, once one has been counted, at the length this model writes", async () => {
    const s = await scene();
    const before = (await s.ahead()).reply.likely;
    await s.reply();
    const { used_tokens, energy } = await s.current();
    // What is read is told to the whole token.
    expect(energy!.reply.likely).toBeCloseTo(taken(used_tokens, 80), 4);
    expect(energy!.reply.likely).toBeLessThan(before);
    // The next one takes that, and the little the person writes.
    await s.reply();
    expect(energy!.reply.likely / tookLast(s)).toBeGreaterThan(0.95);
    expect(energy!.reply.likely / tookLast(s)).toBeLessThan(1.05);
  });

  test("of a model that reasons is foreseen with its thinking: what is guessed of it, then what it took", async () => {
    const s = await scene();
    await learned(s, { reasons: 1 });
    const { used_tokens, energy } = await s.current();
    expect(energy!.reply.likely).toBeCloseTo(taken(used_tokens, 400 + 3_072), 9);
    expect(energy!.reply.most).toBeCloseTo(taken(used_tokens, 1_024 + 3_072), 9);
    await learned(s, { reasons: 1, reply_tokens_avg: { medium: { avg: 900, n: 2 }, thinking: { avg: 700, n: 2 } } });
    const next = await s.current();
    expect(next.energy!.reply.likely).toBeCloseTo(taken(next.used_tokens, 900), 9);
    // Measured at a length before it thought, and thinking since: the thinking comes with the words, which are as long as they
    // were, and in this story as long as its own are.
    await learned(s, { reasons: 1, reply_tokens_avg: { medium: { avg: 90, n: 8 }, thinking: { avg: 2_000, n: 2 } } });
    const since = await s.current();
    expect(since.energy!.reply.likely).toBeCloseTo(taken(since.used_tokens, 2_000 + 90), 9);
    // However long an average half of thinking says they are.
    await learned(s, { reasons: 1, reply_tokens_avg: { medium: { avg: 1_500, n: 8 }, thinking: { avg: 2_000, n: 5 } } });
    const mixed = await s.current();
    expect(mixed.energy!.reply.likely).toBeCloseTo(taken(mixed.used_tokens, 2_000 + 400), 9);
    await s.reply();
    await learned(s, { reasons: 1, reply_tokens_avg: { medium: { avg: 1_500, n: 8 }, thinking: { avg: 2_000, n: 5 } } });
    const known = await s.current();
    expect(known.energy!.reply.likely / taken(known.used_tokens, 2_000 + 80)).toBeCloseTo(1, 1);
  });

  test.each([2_500, 5_000, 9_000])("of a model that thinks %i tokens in spite of what it was asked is foreseen with that thinking, as soon as it is known, and at all it may write once it thought its room away", async (thinking) => {
    const s = await scene();
    await foreseen(s, [80, 80, 80, 80]);
    s.store.model.answer("run", (ask) => {
      const read = Math.round(readBy(ask) * COUNTED);
      const wrote = Math.min(thinking + 80, ask.maxTokens!);
      const spare = wrote - thinking;
      return {
        pieces: spare > 0 ? [prose(spare)] : [], stop: wrote < thinking + 80 ? "maxTokens" : "endTurn", reasons: true,
        usage: { prompt: read, completion: wrote, reasoning: Math.min(thinking, wrote) }, credits: "priced",
      };
    });
    const off: number[] = [];
    const ceilings: number[] = [];
    for (let n = 0; n < 8; n++) {
      const { reply } = await s.ahead();
      await s.reply(n === 0 ? "send" : "regenerate");
      off.push(reply.likely / tookLast(s));
      ceilings.push(s.store.model.runs.at(-1)!.maxTokens!);
      if (n > 0) expect(reply.likely).toBeLessThanOrEqual(reply.most);
    }
    // The first took its whole room and wrote nothing: nothing said that it thinks.
    expect(ceilings.slice(0, 2)).toEqual([1_024, 1_024 + 3_072]);
    for (const ratio of off.slice(1)) expect(ratio).toBeGreaterThan(0.85);
    for (const ratio of off.slice(3)) expect(ratio).toBeLessThan(1.1);
  });

  test("with a long message typed for it is foreseen near what it takes, on a story that begins as on one that fills what is read", async () => {
    for (const [way, before, tokens] of [["balanced", 3, 1_000], ["maximum", 25, 1_000], ["balanced", 3, 16_000], ["maximum", 25, 16_000]] as const) {
      const s = await scene();
      await settled(s.data.conversations.update(s.id, { play_style: way } as never));
      await learned(s, { token_ratio: COUNTED, token_ratio_n: 6, reply_tokens_avg: { medium: { avg: 80, n: 6 }, long: { avg: 80, n: 6 } } });
      // Fifty messages of four hundred tokens are more than is read at once.
      await s.talk(before, () => words(400));
      const ahead = await s.ahead();
      const typed = words(tokens);
      const said = replyWith(ahead, typed);
      await s.reply("send", typed);
      const name = `${way}, ${tokens} typed`;
      expect(said.likely / tookLast(s), name).toBeGreaterThan(0.85);
      expect(said.likely / tookLast(s), name).toBeLessThan(1.15);
      expect(said.most, name).toBeGreaterThan(said.likely);
    }
  });

  /** Replies of these lengths, one after the other: how each was foreseen against what it took. */
  async function foreseen(s: Scene, lengths: readonly number[], counted = COUNTED): Promise<number[]> {
    const off: number[] = [];
    for (const wrote of lengths) {
      s.store.model.answer("run", (ask) => {
        const long = Math.min(wrote, ask.maxTokens!);
        const read = Math.round((readBy(ask) * counted));
        return { pieces: [prose(long)], stop: long < wrote ? "maxTokens" : "endTurn", usage: { prompt: read, completion: long }, credits: "priced" };
      });
      const { reply } = await s.ahead();
      await s.reply();
      off.push(reply.likely / tookLast(s));
    }
    return off;
  }

  test.each<[string, string, readonly number[]]>([
    ["that grow longer", "maximum", Array.from({ length: 10 }, (_, i) => 60 + 60 * i)],
    ["far longer than those the model wrote elsewhere", "balanced", Array.from({ length: 8 }, () => 600)],
    ["each cut at the ceiling of its way", "light", Array.from({ length: 8 }, () => 2_500)],
    ["long one time in four", "immersive", Array.from({ length: 13 }, (_, i) => (i % 4 === 1 ? 700 : 80))],
  ])("of a story whose replies are %s is foreseen by them, once the first was counted", async (_, way, lengths) => {
    const s = await scene();
    await settled(s.data.conversations.update(s.id, { play_style: way } as never));
    await learned(s, usedTo(80));
    const off = await foreseen(s, lengths);
    // The first of its length surprises any forecast.
    const fair = off.slice(lengths[1] > 2 * lengths[0] ? 2 : 1);
    for (const ratio of fair) expect(ratio).toBeGreaterThan(0.85);
    // And what it was foreseen at stays near.
    if (new Set(lengths).size === 1) expect(fair.at(-1)!).toBeLessThan(1.1);
  });

  test("is not foreseen at a count that was of another prompt, as of a reply that one page began and another ended, its story made longer meanwhile", async () => {
    const { ratioIn } = await import("./hostModel");
    const call = { model_id: "m", model: "m" };
    const counted = (prompt: number, used_tokens: number) =>
      [{ id: "r", role: "assistant" as const, meta: { usage: { ...call, prompt, completion: 80 }, context: { used_tokens } } }];
    expect(ratioIn(counted(3_200, 2_000), call, null)).toBe(1.6);
    expect(ratioIn(counted(1_800, 2_000), call, null)).toBe(0.9);
    expect(ratioIn(counted(1_122, 3_286), call, null)).toBe(1);
    expect(ratioIn(counted(1_122, 3_286), call, { token_ratio: 1.15, token_ratio_n: 4 })).toBe(1.15);
    // A model whose every count is as low is believed.
    expect(ratioIn(counted(1_300, 2_000), call, { token_ratio: 0.65, token_ratio_n: 4 })).toBe(0.65);
  });

  test("after the quill, whose answer the host counts a token of thinking in though there is none, takes no more than before", async () => {
    const s = await scene();
    await settled(s.data.settings.update({ auto_memory: false } as never));
    await s.talk(4);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    const before = await s.ahead();
    s.store.model.answer("stream", (ask) => counting("I nod.", readBy(ask)));
    await settled(s.data.turns.impersonate(s.id));
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    const after = await s.ahead();
    for (const each of ["reply", "pen", "remember"] as const) {
      expect(after[each]!.likely / before[each]!.likely, each).toBeGreaterThan(0.95);
      expect(after[each]!.likely / before[each]!.likely, each).toBeLessThan(1.05);
    }
  });

  test("in a story the host counts otherwise than most, as in another language, is foreseen at the count of its last one, and so is all else", async () => {
    const s = await scene();
    await settled(s.data.settings.update({ auto_memory: false } as never));
    await s.talk(10);
    await learned(s, usedTo(80));
    const [first, ...rest] = await foreseen(s, [80, 80, 80], 1.6);
    expect(first).toBeLessThan(0.75);
    for (const ratio of rest) expect(Math.abs(ratio - 1)).toBeLessThan(0.05);
    // The pen, a pass, a message typed: each of the same story.
    const { pen, remember, typing } = await s.ahead();
    expect(Math.abs(typing.ratio / 1.6 - 1)).toBeLessThan(0.03);
    s.store.model.queue("stream", { pieces: ["I nod."] });
    await settled(s.data.turns.impersonate(s.id));
    const { FORECAST_WRITES } = await import("./foreseen");
    /** A little over at most: as much as the host may count of other characters than those of the reply it counted last. */
    const over = (said: number, took: number) => {
      expect(said / took).toBeGreaterThan(0.98);
      expect(said / took).toBeLessThan(1.06);
    };
    over(pen.likely, taken(readBy({ window: "", request: s.store.model.streams.at(-1)!.request }) * 1.6, FORECAST_WRITES.pen));
    s.store.model.queue("complete", { pieces: [FACTS] });
    await settled(s.data.memories.extract(s.id));
    over(remember!.likely, taken(readBy({ window: "", request: s.store.model.completions.at(-1)!.request }) * 1.6, FORECAST_WRITES.pass));
  });

  const said = (keys: string[], more: object = {}) => ({ keys, content: words(300), enabled: true, ...more });
  const BOOK = [
    said(["harbour"]), said(["lamp"], { selective: true, secondary_keys: ["oil"] }), said(["ros"]), said(["old tower"]),
    said(["far island"], { content: `The harbour master. ${words(200)}` }), said(["asleep"], { enabled: false }),
  ];
  test.each<[string, string, boolean]>([
    ["an entry", "We go down to the Harbour.", true],
    ["several, of more than the book is given", "The harbour, the old tower, the far island, the lamp and its oil.", true],
    ["one that calls another", "To the far island!", true],
    ["one that waits for a second word", "The lamp is out of oil.", true],
    ["one whose second word is not there", "The lamp is out.", false],
    ["one only inside another word", "A rose, and a harbourside.", false],
    ["none", "And then?", false],
  ])("is foreseen with the entries of the lorebook that the message typed for it calls: %s", async (_, typed, more) => {
    for (const card_rules of [1, 2]) {
      const s = await scene({ card: { card_rules, lore_entries: BOOK } });
      await s.reply();
      const ahead = await s.ahead();
      const { likely } = replyWith(ahead, typed);
      await s.reply("send", typed);
      expect(Math.abs(likely / tookLast(s) - 1), `on rules ${card_rules}`).toBeLessThan(0.1);
      if (card_rules === 2) expect(likely > ahead.reply.likely).toBe(more);
      // Said of the story by now, it is in the prompt already: typed again, it adds nothing.
      const next = await s.ahead();
      expect(replyWith(next, typed).likely).toBeCloseTo(next.reply.likely, 9);
    }
  });

  test("a price moved in the list moves the forecast, and the model last served to this story sets it", async () => {
    const s = await scene();
    const before = (await s.ahead()).reply;
    s.store.model.setCatalog(priced(2 * IN, 2 * OUT));
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    await s.ahead();
    await vi.advanceTimersByTimeAsync(SECOND);
    const after = (await s.ahead()).reply;
    expect(after.likely).toBeCloseTo(2 * before.likely, 9);
    expect(after.most).toBeCloseTo(2 * before.most, 9);

    const { models } = priced(IN, OUT);
    const t = await scene({ catalog: { models: [...models, { modelName: "maker/dear", pricing: { unit: "per_million_tokens", inputCU: 1_000, outputCU: 1_000 } }] } });
    t.store.model.answer("run", (ask) => ({ ...counting(words(80), readBy(ask), 80), model: "maker/dear" }));
    await t.reply();
    const { used_tokens, energy } = await t.current();
    expect(energy!.reply.likely).toBeCloseTo((used_tokens + 80) / 1_000, 3);
  });

  test("with no list to go by, is foreseen all the same", async () => {
    const s = await scene({ catalog: { models: [] } });
    const { used_tokens, energy } = await s.current();
    expect(energy!.reply.likely).toBeCloseTo(taken(used_tokens, 400), 9);
  });
});

describe("what its model has just read, which takes a tenth to be read again", () => {
  /** A story of its own, whose words never repeat: each of its replies as long as the model most often writes here. */
  async function begun(more: Parameters<typeof scene>[0] = {}) {
    const s = await scene({ card: { description: `A baker. ${prose(300)}` }, ...more });
    s.store.model.answer("run", (ask) => counting(prose(80), readBy(ask), 80));
    await settled(s.data.settings.update({ auto_memory: false } as never));
    return s;
  }
  type Turn = { said: number; took: number; again: number };
  /** One turn: what was said of it with what is typed, what it took, and what of it was read again. */
  async function turn(s: Scene, mode: "send" | "regenerate" | "continue" = "send"): Promise<Turn> {
    const typed = mode === "send" ? prose(30) : "";
    const { energy } = await s.current();
    const said = replyWith(energy!, typed).likely;
    await s.reply(mode, typed);
    return { said, took: tookLast(s), again: s.store.model.runs.at(-1)!.again };
  }
  const near = ({ said, took }: Turn, name: string, over = 1.25) => {
    expect(said / took, `${name}: ${said} for ${took}`).toBeGreaterThan(0.85);
    expect(said / took, `${name}: ${said} for ${took}`).toBeLessThan(over);
  };
  /** That many exchanges, the last ones asked of the model. */
  async function played(s: Scene, before: number, asked = 2) {
    await s.talk(before, () => prose(80));
    for (let n = 0; n < asked; n++) await turn(s);
  }

  test("each of the ten first turns of a story is foreseen near what it takes, from the second on", async () => {
    const s = await begun();
    const turns: Turn[] = [];
    for (let n = 1; n <= 10; n++) {
      turns.push(await turn(s));
      await vi.advanceTimersByTimeAsync(40 * SECOND);
    }
    // The first is foreseen longer than it is, as nothing is known of what its model writes.
    near(turns[0], "turn 1", 2);
    turns.slice(1).forEach((each, n) => near(each, `turn ${n + 2}`));
    // It was so of most of them: without it, they would be said at more than twice what they take.
    const spared = turns.filter(({ again }) => again > 0);
    expect(spared.length).toBeGreaterThan(6);
    for (const { said, took, again } of spared) expect((said + LESS * again) / took).toBeGreaterThan(1.4);
  });

  test("is said for as long as it is so: past four minutes the figure is another, before anything is asked", async () => {
    const s = await begun();
    await played(s, 6);
    const sentAt = s.store.model.runs.at(-1)!.at;
    const { energy: at1 } = await s.current();
    expect(Math.abs(sentAt + 4 * MINUTE - Date.now() - at1!.holds!)).toBeLessThan(SECOND);
    await vi.advanceTimersByTimeAsync(at1!.holds! - 10 * SECOND);
    const { energy: late } = await s.current();
    expect(late!.holds).toBeUndefined();
    expect(late!.reply.likely).toBeGreaterThan(at1!.reply.likely + 0.05);
    expect(late!.reply.most).toBeCloseTo(at1!.reply.most, 9);
    // And past what the host keeps it for, that is what is taken.
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    const after = await turn(s);
    expect(after.again).toBe(0);
    near(after, "after the pause");
    near(await turn(s), "the one that follows");
  });

  test.each([["balanced", 9], ["balanced", 20], ["maximum", 90]])("stops where the oldest turns leave the prompt: %s, after %i exchanges", async (way, before) => {
    const s = await begun();
    await settled(s.data.conversations.update(s.id, { play_style: way } as never));
    await learned(s, usedTo(80));
    await played(s, before, 1);
    for (let n = 1; n <= 4; n++) near(await turn(s), `turn ${n}`);
    // Its beginning is the card alone by then, and no more of it is counted on.
    if (before > 12) expect((await s.current()).energy!.typing.again?.older ?? 0).toBe(0);
  });

  test("stops at a fact added by hand, and at a summary that an update of the memory has written over", async () => {
    const s = await begun();
    await played(s, 10);
    const before = (await s.ahead()).reply.likely;
    await settled(s.data.memories.create(s.id, { content: "She keeps the lamp lit.", is_pinned: false } as never));
    const fact = (await s.ahead()).reply.likely;
    expect(fact).toBeGreaterThan(before + 0.05);
    near(await turn(s), "after the fact");
    near(await turn(s), "and the one that follows");
    await settled(s.data.memories.extract(s.id));
    expect((await s.ahead()).reply.likely).toBeGreaterThan(fact - 0.05);
    near(await turn(s), "after the update");
  });

  test("is no longer so past an entry that the message typed calls, nor past the turns that leave for a long one", async () => {
    const book = Array.from({ length: 3 }, (_, i) => ({ keys: [`place${i}`], content: prose(200), enabled: true }));
    for (const card_rules of [1, 2]) {
      const s = await begun({ card: { description: `A baker. ${prose(300)}`, card_rules, lore_entries: book } });
      await played(s, 8);
      const { energy } = await s.current();
      for (const typed of ["Let us wait for her here, then.", "We go to place1 and to place2, and wait for her."]) {
        const said = replyWith(energy!, typed).likely;
        if (typed.includes("place")) {
          await s.reply("send", typed);
          near({ said, took: tookLast(s), again: 0 }, `on rules ${card_rules}`);
          expect(s.store.model.runs.at(-1)!.again).toBeLessThan(s.store.model.runs.at(-2)!.again);
        } else expect(said).toBeCloseTo(energy!.reply.likely, 9);
      }
    }

    // A window nearly full, whose prompt has lost nothing yet.
    const s = await begun();
    await settled(s.data.conversations.update(s.id, { play_style: "maximum" } as never));
    await learned(s, usedTo(80));
    while ((await s.ahead()).typing.room > 1_000) await s.talk(2, () => prose(80));
    await turn(s);
    await turn(s);
    const ahead = await s.ahead();
    expect(ahead.typing.again!.older).toBeGreaterThan(0.4);
    const typed = prose(1_500);
    const said = replyWith(ahead, typed).likely;
    await s.reply("send", typed);
    near({ said, took: tookLast(s), again: 0 }, "with turns that leave");
  });

  test.each([["as it is", {}], ["with others that always stand after the card", { constant: true }]])("is no longer so past an entry that goes before the card, though a lorebook larger than its share leaves it out when all of it is called: %s", async (_, others) => {
    const book = [
      { keys: ["harbour"], content: prose(300), enabled: true, insertion_order: 10, position: 0 },
      ...Array.from({ length: 25 }, (_, i) => ({ keys: [`place${i}`], content: prose(200), enabled: true, insertion_order: 100, ...(i < 3 ? others : {}) })),
    ];
    const s = await begun({ card: { description: `A baker. ${prose(2_400)}`, card_rules: 2, lore_entries: book } });
    await played(s, 6);
    const typed = "We go down to the harbour.";
    const said = replyWith((await s.ahead())!, typed).likely;
    await s.reply("send", typed);
    near({ said, took: tookLast(s), again: 0 }, "with the entry");
    expect(s.store.model.runs.at(-1)!.again).toBe(0);
  });

  test("is so past an entry nobody can call, which is no longer in use", async () => {
    const off = { keys: ["harbour"], content: prose(300), enabled: false, insertion_order: 10, position: 0 };
    const s = await begun({ card: { description: `A baker. ${prose(2_400)}`, card_rules: 2, lore_entries: [off, { keys: ["mill"], content: prose(200), enabled: true }] } });
    await played(s, 6);
    const typed = "We go up to the mill.";
    const said = replyWith((await s.ahead())!, typed).likely;
    await s.reply("send", typed);
    expect(s.store.model.runs.at(-1)!.again).toBeGreaterThan(0);
    near({ said, took: tookLast(s), again: s.store.model.runs.at(-1)!.again }, "with the entry");
  });

  test("is so of a reply the person stopped once it had begun, and not of one stopped before a word", async () => {
    for (const [firstAfter, known] of [[200, true], [30_000, false]] as const) {
      const s = await begun();
      await s.talk(6, () => prose(80));
      s.store.model.answer("run", (ask) => ({ ...counting(prose(80), readBy(ask), 80), pieces: Array.from({ length: 60 }, () => `${prose(4)} `), firstAfter }));
      await settled(s.data.turns.start({ conversation_id: s.id, mode: "send", content: "And then?" }));
      await vi.advanceTimersByTimeAsync(2 * SECOND);
      await settled(s.data.turns.stop(s.id));
      expect((await s.ahead()).holds !== undefined, `first word after ${firstAfter} ms`).toBe(known);
    }
  });

  test("is never counted for an update of the memory, though one asked a minute before read the same turns", async () => {
    const s = await begun();
    await settled(s.data.settings.update({ auto_memory: true } as never));
    // The one of the eighth reply cannot be read, and is tried again by the fifteenth, from the same turns on.
    s.store.model.answer("complete", (ask) => counting("Not JSON.", readBy(ask), 400));
    for (let n = 1; n <= 14; n++) {
      await turn(s);
      await vi.advanceTimersByTimeAsync(SECOND);
    }
    expect(s.passes()).toBe(1);
    const said = (await s.ahead()).memory!.likely;
    await s.reply();
    await until(() => s.passes() === 2);
    const [first, second] = s.store.model.completions;
    expect(second.at - first.at).toBeLessThan(2 * MINUTE);
    expect(said / second.took!).toBeGreaterThan(0.95);
    expect(said / second.took!).toBeLessThan(1.15);
  });

  test("is the whole of a prompt whose reply is written again, and is foreseen of it apart", async () => {
    const s = await begun();
    await played(s, 6);
    for (const mode of ["regenerate", "continue", "regenerate", "send"] as const) {
      const { energy } = await s.current();
      const said = mode === "regenerate" ? energy!.redo!.likely : energy!.reply.likely;
      await s.reply(mode, prose(30));
      near({ said, took: tookLast(s), again: 0 }, mode);
      expect(energy!.redo!.likely).toBeLessThanOrEqual(energy!.reply.likely);
      expect(energy!.redo!.most).toBeLessThanOrEqual(energy!.reply.most);
    }
  });

  test("is that of a message still without its reply for that reply alone, and not for another sent after it", async () => {
    const s = await begun();
    await played(s, 2);
    // Read to its end by a model that wrote nothing.
    s.store.model.queue("run", { pieces: [], usage: { prompt: 0, completion: 0 }, stop: "contentFilter" });
    await s.reply("send", prose(700));
    expect((await settled(s.data.conversations.get(s.id))).messages!.at(-1)!.role).toBe("user");
    const { energy } = await s.current();
    expect(energy!.redo!.likely).toBeLessThan(energy!.reply.likely - 0.03);
    await s.reply("send", "Well?");
    near({ said: replyWith(energy!, "Well?").likely, took: tookLast(s), again: 0 }, "another after it");
  });

  test("is nothing for a window that sent none of it, nor for a page opened again", async () => {
    const s = await begun();
    await played(s, 6);
    const known = (await s.ahead()).reply;
    const { data } = await openWindow(s.store);
    const other = (await settled(data.conversations.outlook(s.id, { only: "current" }))).current.energy!;
    expect(other.reply.likely).toBeGreaterThan(known.likely + 0.05);
    expect(other.reply.most).toBeCloseTo(known.most, 9);
    expect(other.holds).toBeUndefined();
    expect(other.typing.again).toBeUndefined();
  });

  test.each([["says nothing of any", null], ["says that none of it was", 0]])("changes nothing for a model whose host %s, once a reply has shown it", async (_, cached) => {
    const s = await begun();
    await played(s, 6, 1);
    s.store.model.readKeptMs = 0;
    if (cached === null) {
      const { afterCall } = s.host;
      void afterCall;
      const live = s.store.model.live.bind(s.store.model);
      s.store.model.live = (...asked) => {
        const got = live(...asked);
        return { ...got, frames: JSON.parse(JSON.stringify(got.frames).replace(/"(total_)?cache_read_tokens":\d+,/g, "")) as typeof got.frames };
      };
    }
    await vi.advanceTimersByTimeAsync(SECOND);
    await turn(s);
    for (let n = 1; n <= 3; n++) {
      const { energy, used_tokens } = await s.current();
      expect(energy!.holds).toBeUndefined();
      expect(energy!.reply.likely).toBeCloseTo(taken(used_tokens, 80), 3);
      near(await turn(s), `turn ${n}`);
    }
  });

  test("is counted for a model nothing was known of once a reply has shown what it takes, at that", async () => {
    const s = await begun({ catalog: { models: priced(IN, OUT, { modelName: "maker/next" }).models } });
    // The page's first call asks for the list, and for the one that stands in for ours by it.
    await s.ahead();
    await played(s, 6, 1);
    expect(s.store.model.runs.at(-1)!.model).toBe("maker/next");
    expect((await s.ahead()).holds).toBeUndefined();
    const shown = await turn(s);
    expect(shown.again).toBeGreaterThan(0);
    expect(shown.said / shown.took).toBeGreaterThan(1.25);
    expect((s.store.peek("hm/maker/next") as { again_share?: number }).again_share).toBeCloseTo(6 / 57.47, 3);
    for (let n = 1; n <= 3; n++) near(await turn(s), `turn ${n}`);
  });

  test("is none of what the pen, a Remember and a card take, which are said to take as much asked for twice in a row", async () => {
    const s = await begun();
    await s.talk(9, () => prose(80));
    s.store.model.answer("stream", (ask) => counting(ask.mark === null ? prose(60) : "{}", readBy(ask), ask.mark === null ? 300 : 1_300));
    s.store.model.answer("complete", (ask) => counting("Not JSON.", readBy(ask), 400));
    const tookOf = (calls: readonly { took?: number | null }[]) => calls.at(-1)!.took!;
    const prompt = { prompt: `A thief of the docks. ${prose(40)}`, kind: "character" as const, existing: { description: prose(1_200) } };
    const first = { ...(await s.ahead()), card: await settled(s.data.energy!.card(prompt)) };
    await settled(s.data.turns.impersonate(s.id));
    await settled(s.data.memories.extract(s.id)).catch(() => {});
    await settled(s.data.characters.assist.start({ ...prompt, client_id: "c" } as never));
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    const again = { ...(await s.ahead()), card: await settled(s.data.energy!.card(prompt)) };
    for (const what of ["pen", "remember", "card"] as const) {
      // It moves only as the host has counted a prompt by now, for a tenth less here than it was estimated.
      for (const each of ["likely", "most"] as const) {
        expect(again[what]![each] / first[what]![each], `${what}, ${each}`).toBeGreaterThan(0.89);
        expect(again[what]![each], `${what}, ${each}`).toBeLessThanOrEqual(first[what]![each]);
      }
    }
    await settled(s.data.turns.impersonate(s.id));
    expect(again.pen.likely / tookOf(s.store.model.streams)).toBeGreaterThan(0.85);
    expect(again.pen.likely / tookOf(s.store.model.streams)).toBeLessThan(1.25);
    await settled(s.data.characters.assist.start({ ...prompt, client_id: "d" } as never));
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(again.card.likely / tookOf(s.store.model.streams)).toBeGreaterThan(0.85);
    expect(again.card.likely / tookOf(s.store.model.streams)).toBeLessThan(1.25);
  });

  test("is none of a reply that goes by a plain call, where the host gives this page no session", async () => {
    const s = await begun();
    await s.talk(12, () => prose(80));
    s.store.model.answer("stream", (ask) => counting(prose(80), readBy(ask), 80));
    for (const nth of ["first", "second", "third"]) {
      const said = (await s.ahead()).reply.likely;
      s.host.failNext("session", "permission_denied");
      await s.reply("send", prose(40));
      // The first of a story has none to be foreseen by.
      if (nth !== "first") near({ said, took: s.store.model.streams.at(-1)!.took!, again: 0 }, nth, 1.15);
    }
    expect(s.store.model.streams).toHaveLength(3);
  });

  test("the end of a turn told again later says for how long it is still so, and is worked out again once it is not", async () => {
    const s = await begun();
    await played(s, 6);
    const told = (await s.glance()).energy!;
    await vi.advanceTimersByTimeAsync(MINUTE);
    const later = (await s.glance()).energy!;
    expect(later.reply).toEqual(told.reply);
    expect(Math.abs(told.holds! - later.holds! - MINUTE)).toBeLessThan(SECOND);
    await vi.advanceTimersByTimeAsync(later.holds! - 5 * SECOND);
    const past = (await s.glance()).energy!;
    expect(past.holds).toBeUndefined();
    expect(past.reply.likely).toBeGreaterThan(told.reply.likely + 0.05);
  });
});

describe("the host's list", () => {
  /** How long a call takes, in the page's own time. */
  async function timed<T>(work: Promise<T>): Promise<{ took: number; value: T }> {
    const at = Date.now();
    const value = await settled(work);
    return { took: Date.now() - at, value };
  }
  /** A reply, its end heard as the page hears it, over calls that take their time. */
  async function heard(s: Scene): Promise<void> {
    let ended = false;
    await settled(s.data.turns.start({ conversation_id: s.id, mode: "send", content: "And then?" }));
    void s.data.turns.follow(s.id, (event) => void (ended ||= "end" in event));
    await until(() => ended);
  }
  const slowly = (s: Scene, list: () => Promise<void> | undefined) => {
    s.host.beforeCall = (call) => (call === "catalog" ? list() : new Promise((resolve) => setTimeout(resolve, 50)));
  };

  test("never comes: the page opening waits for it two seconds, and the end of a reply not at all", async () => {
    const s = await scene();
    slowly(s, () => new Promise(() => {}));
    expect((await timed(s.data.conversations.outlook(s.id))).took).toBeGreaterThanOrEqual(2 * SECOND);
    await heard(s);
    const { took, value } = await timed(s.data.turns.state(s.id));
    expect(took).toBeLessThan(0.5 * SECOND);
    const { glance } = value as { glance?: Outlook["current"] };
    // Said all the same, at the price kept for our model.
    expect(glance!.energy!.reply.likely).toBeCloseTo(taken(glance!.used_tokens, 80), 3);
  });

  test("comes once the page has said what it takes at the price kept: the page is told, and says it at the list's", async () => {
    const s = await scene({ catalog: priced(600, 1_200) });
    slowly(s, () => new Promise((resolve) => setTimeout(resolve, 4 * SECOND)));
    let told = 0;
    const stop = s.data.energy!.onPrices(() => void told++);
    const { used_tokens, energy } = await s.current();
    expect(energy!.reply.likely).toBeCloseTo(taken(used_tokens, 400), 9);
    expect(told).toBe(0);
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    expect(told).toBe(1);
    expect((await s.ahead()).reply.likely).toBeCloseTo((used_tokens * 600 + 400 * 1_200) / 1e6, 9);

    // Read again an hour later: told only when what was said of it has moved.
    await vi.advanceTimersByTimeAsync(61 * MINUTE);
    await s.ahead();
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(told).toBe(1);
    s.store.model.setCatalog(priced(900, 1_200));
    await vi.advanceTimersByTimeAsync(61 * MINUTE);
    await s.ahead();
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(told).toBe(2);
    stop();
    s.store.model.setCatalog(priced(300, 1_200));
    await vi.advanceTimersByTimeAsync(61 * MINUTE);
    await s.ahead();
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(told).toBe(2);
  });

  test("that comes in time, or says what was kept of our model, tells nobody of anything", async () => {
    for (const [after, catalog] of [[SECOND, priced(600, 1_200)], [4 * SECOND, priced(IN, OUT)]] as const) {
      const s = await scene({ catalog });
      slowly(s, () => new Promise((resolve) => setTimeout(resolve, after)));
      let told = 0;
      s.data.energy!.onPrices(() => void told++);
      await s.current();
      await vi.advanceTimersByTimeAsync(10 * SECOND);
      expect(told, `a list after ${after} ms`).toBe(0);
    }
  });

  test("moves what the end of a turn told before it came: told again, it is worked out at the new price", async () => {
    const s = await scene({ catalog: priced(600, 1_200) });
    slowly(s, () => new Promise((resolve) => setTimeout(resolve, 20 * SECOND)));
    await heard(s);
    const before = (await s.glance()).energy!.reply.likely;
    await vi.advanceTimersByTimeAsync(30 * SECOND);
    expect((await s.glance()).energy!.reply.likely / before).toBeGreaterThan(5);
  });

  test("comes while the page works out what it says, without our model: the one to be asked for is the one it says it of", async () => {
    const { models } = priced(200, 900, { modelName: "maker/next" });
    const s = await scene({ catalog: { models } });
    await settled(new FakeHost(s.store).storage.set({ key: "hm/maker/next", value: { reasons: 1 } }));
    slowly(s, () => new Promise((resolve) => setTimeout(resolve, SECOND)));
    const { used_tokens, energy } = await s.current();
    expect(energy!.reply.likely).toBeCloseTo((used_tokens * 200 + (400 + 3_072) * 900) / 1e6, 6);
    await heard(s);
    expect(s.store.model.runs.at(-1)!.maxTokens).toBe(1_024 + 3_072);
  });
});

describe("the update of the memory that a reply sets off", () => {
  test("the reply that will set off an update counts it, and no other does", async () => {
    const s = await scene();
    const said: boolean[] = [];
    const left: boolean[] = [];
    for (let n = 0; n < 20; n++) {
      const { memory, reply } = await s.ahead();
      const before = s.passes();
      await s.reply();
      // What the end of the turn carries is worked out while the page decides whether an update leaves.
      const glance = await s.glance();
      await s.quiet();
      said.push(memory !== null);
      left.push(s.passes() > before);
      if (memory) {
        // The very prompt that then left, its newest messages held back, at the length of one on the platform, then of the last.
        const { request } = s.store.model.completions.at(-1)!;
        const read = readBy({ window: "", request }) * COUNTED;
        const wrote = s.passes() === 1 ? 400 : Math.round(estimateTokens(FACTS) * COUNTED);
        for (const off of [memory.likely / taken(read, wrote), memory.most / taken(read, request.maxTokens!)]) {
          expect(off, `the update of reply ${n + 1}`).toBeGreaterThan(0.98);
          expect(off, `the update of reply ${n + 1}`).toBeLessThan(1.05);
        }
      }
      expect(reply.likely / tookLast(s), `reply ${n + 1}`).toBeGreaterThan(0.85);
      // Where a block of what it has just read is nearly whole, it is not counted on, and the next time it is.
      expect((reply.likely - (n === 0 ? 0 : LESS * 1_024)) / tookLast(s), `reply ${n + 1}`).toBeLessThan(n === 0 ? 2 : 1);
      const now = (await s.current()).energy!;
      // As of the same moment: each says for how long it is so.
      delete glance.energy!.holds;
      delete now.holds;
      // An update that has landed since changed what there is to read, and not whether the next reply sets one off.
      if (s.passes() > before) expect(glance.energy!.memory, `after reply ${n + 1}`).toEqual(now.memory);
      else expect(glance.energy, `after reply ${n + 1}`).toEqual(now);
    }
    expect(said).toEqual(left);
    // The first after eight replies, then one every six: three in twenty, and each was said.
    expect(left.map((gone, i) => (gone ? i + 1 : 0)).filter(Boolean)).toEqual([8, 14, 20]);
  });

  // The page looks at the memory after the end of the reply, over calls that take their time; the end of the turn is
  // worked out before it has, as it does or after, from whenever it is asked.
  test.each([0, 100, 250, 450, 700, 1_000])("one that failed is counted again only by the reply that will try it again, in an end asked for %i ms after it", async (after) => {
    const s = await scene();
    s.store.model.answer("complete", () => ({ pieces: ["Not JSON."] }));
    const takes = () => new Promise<void>((resolve) => setTimeout(resolve, 100));
    [s.host.beforeCall, s.host.afterCall] = [takes, takes];
    const said: number[] = [];
    const left: number[] = [];
    for (let n = 1; n <= 17; n++) {
      const before = s.passes();
      let ended = false;
      await settled(s.data.turns.start({ conversation_id: s.id, mode: "send", content: "And then?" }));
      void s.data.turns.follow(s.id, (event) => void (ended ||= "end" in event));
      await until(() => ended, MINUTE, 10);
      await vi.advanceTimersByTimeAsync(after);
      if ((await s.glance()).energy!.memory) said.push(n + 1);
      await s.quiet();
      if (s.passes() > before) left.push(n);
    }
    expect(left).toEqual([8, 15]);
    expect(said).toEqual(left);
  });

  /** A reply after which the storage no longer lets the page go on: it has yet to look at the memory as its end is told. */
  async function unlooked(s: Scene): Promise<EnergyAhead> {
    const runs = s.store.model.runs.length;
    await settled(s.data.turns.start({ conversation_id: s.id, mode: "send", content: "And then?" }));
    await until(() => s.store.model.runs.length > runs);
    s.host.beforeCall = (call, key) => (call === "set" && key === `t/${s.id}` ? new Promise(() => {}) : undefined);
    while ((await settled(s.data.turns.state(s.id))).running) await vi.advanceTimersByTimeAsync(100);
    return (await s.glance()).energy!;
  }

  test("before the page has looked at the memory, one about to leave is not counted again, and one that will be tried again is counted when it will", async () => {
    const leaving = await scene();
    await leaving.talk(7);
    expect((await leaving.ahead()).memory).not.toBeNull();
    expect((await unlooked(leaving)).memory).toBeNull();

    // The update of the eighth failed, and waits for the fifteenth.
    for (const [replies, counted] of [[12, false], [13, true]] as const) {
      const s = await scene();
      s.store.model.answer("complete", () => ({ pieces: ["Not JSON."] }));
      for (let n = 1; n <= replies; n++) {
        await s.reply();
        await s.quiet();
      }
      expect((await unlooked(s)).memory !== null, `after reply ${replies + 1}`).toBe(counted);
    }
  });

  test("one kept from leaving by what another page asked of the memory is counted by the next reply", async () => {
    const s = await scene();
    await s.talk(7);
    const other = await openWindow(s.store);
    s.store.model.answer("complete", (ask) => ({ ...counting(FACTS, readBy(ask)), firstAfter: 60 * SECOND }));
    void other.data.memories.extract(s.id).catch(() => {});
    await until(() => s.passes() === 1);
    expect((await unlooked(s)).memory).not.toBeNull();
  });

  test.each([["before it asked", false], ["once it had asked", true]])("one of another page is counted as soon as it is due, as that page may be gone: %s", async (_, asked) => {
    const s = await scene();
    // This page has asked something of the memory before: it knows the server's time.
    await s.talk(1);
    await settled(s.data.memories.extract(s.id));
    await s.talk(7);
    const other = await openWindow(s.store);
    s.store.model.answer("complete", (ask) => ({ ...counting(FACTS, readBy(ask)), firstAfter: 60 * SECOND }));
    if (!asked) other.host.beforeCall = (call) => (call === "complete" ? new Promise(() => {}) : undefined);
    await settled(other.data.conversations.outlook(s.id, { only: "current" }));
    await settled(other.data.turns.start({ conversation_id: s.id, mode: "send", content: "And then?" }));
    const lease = () => (s.store.peek(`f/${s.id}`) as { running: { asked?: boolean } | null }).running;
    await until(() => lease()?.asked === true && (!asked || s.passes() === 2));
    if (!asked) await settled(new FakeHost(s.store).storage.set({ key: `f/${s.id}`, value: { ...(s.store.peek(`f/${s.id}`) as object), running: { ...lease()!, asked: undefined } } }));
    other.host.halt();
    expect((await s.ahead()).memory).not.toBeNull();
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    // Gone before it asked, the next reply sets one off. Gone once it had, it is a failure, and waits as one.
    expect((await s.ahead()).memory !== null).toBe(!asked);
    const before = s.passes();
    await s.reply();
    await s.quiet();
    expect(s.passes() > before).toBe(!asked);
  });

  test.each([20, 90])("whatever became of another page's, none leaves that the line before its reply did not say: a reply every %i s", async (every) => {
    const s = await scene();
    await s.talk(7);
    s.store.model.answer("complete", (ask) => ({ ...counting(FACTS, readBy(ask)), firstAfter: 10 * SECOND }));
    await s.ahead();
    await s.reply();
    await until(() => s.passes() === 1);
    s.host.halt();
    await vi.advanceTimersByTimeAsync(30 * SECOND);
    const { data } = await openWindow(s.store);
    let said = (await settled(data.conversations.outlook(s.id, { only: "current" }))).current.energy!.memory !== null;
    const left: boolean[] = [];
    for (let n = 1; n <= 30; n++) {
      const before = s.passes();
      await vi.advanceTimersByTimeAsync(every * SECOND);
      await settled(data.turns.start({ conversation_id: s.id, mode: "send", content: "And then?" }));
      await until(async () => !(await data.turns.state(s.id)).running);
      const { glance } = (await settled(data.turns.state(s.id))) as { glance?: Outlook["current"] | null };
      await vi.advanceTimersByTimeAsync(2 * SECOND);
      if (s.passes() > before) left.push(said);
      said = glance!.energy!.memory !== null;
    }
    expect(left.length).toBeGreaterThan(1);
    expect(left).not.toContain(false);
  });

  test("one that became due behind the page's back waits for the line to say it, and leaves with the next reply", async () => {
    const s = await scene();
    await s.talk(3);
    expect((await s.ahead()).memory).toBeNull();
    // Written in another window, which this page has not seen.
    await s.talk(6);
    await s.reply();
    expect((await s.glance()).energy!.memory).not.toBeNull();
    await s.quiet();
    expect(s.passes()).toBe(0);
    await s.reply();
    await until(() => s.passes() === 1);
  });

  // Its price is such that the update is foreseen just over 20, until the reply that would set it off is counted.
  test.each([6_400, 6_800, 7_300, 7_600, 9_000])("one foreseen over 20 Energy is not on the line, and does not leave though it takes less by then: a price of %i", async (price) => {
    const s = await scene({ catalog: priced(price, price * 3) });
    await learned(s, { token_ratio: 1.15, token_ratio_n: 20, reply_tokens_avg: { medium: { avg: 80, n: 20 } } });
    await s.talk(7);
    let said = await s.ahead();
    for (let n = 1; n <= 3; n++) {
      const before = s.passes();
      await s.reply();
      await s.quiet();
      if (said.memory === null) expect(s.passes(), `reply ${n}`).toBe(before);
      if (s.passes() > before) return;
      // Kept from leaving for what it takes, it waits for the person, who is told so; or it is on the next line.
      const kind = (await settled(s.data.conversations.get(s.id))).memory_error?.kind;
      said = await s.ahead();
      expect(kind === "memory_heavy" || said.memory !== null, `after reply ${n}: ${kind}`).toBe(true);
      if (kind === "memory_heavy") return;
    }
  });

  test("with the automatic memory off, none is counted", async () => {
    const s = await scene();
    await s.talk(12);
    expect((await s.ahead()).memory).not.toBeNull();
    await settled(s.data.settings.update({ auto_memory: false } as never));
    const { memory, remember } = await s.ahead();
    expect(memory).toBeNull();
    // Asked for by hand, it still takes what it takes.
    expect(remember!.likely).toBeGreaterThan(0);
  });

  test("one that runs is not counted again by the next reply, in the page that runs it", async () => {
    const s = await scene();
    await s.talk(8);
    s.store.model.answer("complete", (ask) => ({ ...counting(FACTS, readBy(ask)), firstAfter: 30 * SECOND }));
    expect((await s.ahead()).memory).not.toBeNull();
    await s.reply();
    await until(() => s.passes() === 1);
    expect((await s.ahead()).memory).toBeNull();
  });
});

describe("the thinking of a model known to reason", () => {
  /** What the same story says of each action, its model known to reason or not. */
  async function both(row: object, more: (s: Scene) => Promise<void> = async () => {}) {
    const said = [];
    for (const reasons of [0, 1]) {
      const s = await scene();
      await s.talk(9);
      await more(s);
      await learned(s, { ...row, reasons });
      const { memory, remember, pen } = await s.ahead();
      const card = await settled(s.data.energy!.card({ prompt: "A thief of the docks.", kind: "character", existing: {} }));
      said.push({ memory: memory!, remember: remember!, pen, card, update: await settled(s.data.energy!.update()) });
    }
    return said as [(typeof said)[0], (typeof said)[0]];
  }

  test("is in what the pen, an update, a card and the settings say, as it was measured", async () => {
    const thinking = 900;
    const [plain, thinks] = await both({ token_ratio: 1, token_ratio_n: 4, reply_tokens_avg: { medium: { avg: 980, n: 4 }, thinking: { avg: thinking, n: 4 } } });
    for (const what of ["memory", "remember", "pen", "card", "update"] as const) {
      expect(thinks[what].likely - plain[what].likely, what).toBeCloseTo(taken(0, thinking), 6);
      // What they may write has room for it, and more.
      expect(thinks[what].most, what).toBeGreaterThan(thinks[what].likely);
    }
  });

  test("is at all they may write where it filled the room it had: nothing says how much more it takes", async () => {
    const [, thinks] = await both({ reply_tokens_avg: { thinking: { avg: 1_024, n: 1, least: true } } });
    for (const what of ["memory", "remember", "pen", "card", "update"] as const) expect(thinks[what].likely, what).toBe(thinks[what].most);
  });

  test("is in what an update says when only the model asked for is known to reason, and another answers", async () => {
    const other = async (s: Scene) => {
      s.store.model.answer("run", (ask) => ({ ...counting(words(80), readBy(ask), 80), model: "maker/other" }));
      await s.reply();
    };
    const [plain, thinks] = await both({ reply_tokens_avg: { thinking: { avg: 900, n: 4 } } }, other);
    for (const what of ["memory", "remember"] as const) expect(thinks[what].likely - plain[what].likely, what).toBeCloseTo(taken(0, 900), 6);
    // Its replies and the pen's words are the other's, of which nothing says that it thinks.
    expect(thinks.pen).toEqual(plain.pen);
  });
});

describe("the pen after what is typed", () => {
  test.each([1, 9, 24])("is foreseen with it, which goes with its prompt: after %i exchanges", async (turns) => {
    const s = await scene();
    await s.talk(turns);
    await s.reply();
    const ahead = await s.ahead();
    expect(penWith(ahead, "")).toEqual(ahead.pen);
    expect(penWith(ahead, "  \n ")).toEqual(ahead.pen);
    const { FORECAST_WRITES } = await import("./foreseen");
    s.store.model.answer("stream", (ask) => counting("Where else?", readBy(ask), FORECAST_WRITES.pen));
    for (const chars of [20, 250, 1_000, 4_000, 12_000]) {
      const typed = prose(4_000).slice(0, chars);
      const said = penWith(ahead, typed);
      await settled(s.data.turns.impersonate(s.id, typed));
      const took = s.store.model.streams.at(-1)!.took!;
      // The words it goes with are some forty tokens, which a few per cent would hide.
      expect(said.likely / took, `${chars} characters`).toBeGreaterThan(0.985);
      expect(said.likely / took, `${chars} characters`).toBeLessThan(1.05);
      expect(said.most, `${chars} characters`).toBeGreaterThan(said.likely);
    }
  });

  test("takes the whole price of the story, which comes after it, as it does with nothing typed", async () => {
    const s = await scene({ card: { description: `A baker. ${prose(300)}` } });
    await s.talk(12, () => prose(80));
    await s.reply();
    const { FORECAST_WRITES } = await import("./foreseen");
    s.store.model.answer("stream", (ask) => counting("Where else?", readBy(ask), FORECAST_WRITES.pen));
    await settled(s.data.turns.impersonate(s.id));
    const ahead = await s.ahead();
    const took = async (draft: string) => {
      await settled(s.data.turns.impersonate(s.id, draft));
      return s.store.model.streams.at(-1)!.took!;
    };
    for (const typed of ["", "I take the lamp, and"]) {
      const said = penWith(ahead, typed).likely;
      const its = await took(typed);
      expect(said / its, typed).toBeGreaterThan(0.9);
      expect(said / its, typed).toBeLessThan(1.1);
    }
  });
});

test("the pen and a Remember are foreseen near what they take in a story the host counts for more than its card, as one full of numbers", async () => {
  const s = await scene({ card: { description: `A keeper. ${prose(1_200)}` } });
  await settled(s.data.settings.update({ auto_memory: false } as never));
  // A token for each digit, and one for four of any other character.
  const count = (ask: Ask) => {
    const text = ask.request ? [ask.request.systemPrompt ?? "", ...ask.request.messages.map(({ content }) => content)].join("\n") : `${ask.system}\n${ask.content}`;
    const digits = text.replace(/\D/g, "").length;
    return { prompt: Math.round(digits + (text.length - digits) / 4) };
  };
  const scores = (n: number) => `The dice fall. HP: ${1_000 + n * 37}/${9_000 + n}, MP: ${2_000 + n * 91}/${8_000 + n}, gold: ${100_000 + n * 7_919}. She waits.`;
  let turn = 0;
  s.store.model.answer("run", (ask) => ({ pieces: [scores(++turn)], usage: { ...count(ask), completion: 80 }, credits: "priced" }));
  s.store.model.answer("stream", (ask) => ({ pieces: ["I nod."], usage: { ...count(ask), completion: 300 }, credits: "priced" }));
  s.store.model.answer("complete", (ask) => ({ pieces: [FACTS], usage: { ...count(ask), completion: 400 }, credits: "priced" }));
  await s.talk(12, scores);
  await s.reply();
  await s.reply();
  const { pen, remember } = await s.ahead();
  await settled(s.data.turns.impersonate(s.id));
  await settled(s.data.memories.extract(s.id));
  for (const [said, took] of [[pen, s.store.model.streams.at(-1)!.took!], [remember!, s.store.model.completions.at(-1)!.took!]] as const) {
    expect(said.likely / took).toBeGreaterThan(0.85);
    expect(said.likely / took).toBeLessThan(1.25);
  }
});

describe("what is asked for by hand", () => {
  test("nothing to read, and too few facts, take nothing", async () => {
    const s = await scene();
    const { remember, condense, memory } = await s.ahead();
    expect({ remember, condense, memory }).toEqual({ remember: null, condense: null, memory: null });
    await s.talk(1);
    expect((await s.ahead()).remember).not.toBeNull();
    await settled(s.data.memories.extract(s.id));
    expect((await s.ahead()).remember).toBeNull();
  });

  test("Remember, Condense and the pen are foreseen with the prompt their call is then made of", async () => {
    const s = await scene();
    s.store.model.answer("complete", (ask) => counting(JSON.stringify({ facts: Array.from({ length: 5 }, (_, i) => ({ content: `Fact ${s.passes()}.${i}` })), summary: "So far." }), readBy(ask)));
    for (let n = 0; n < 4; n++) {
      await s.talk(3);
      await settled(s.data.memories.extract(s.id));
    }
    await s.talk(3);
    await learned(s, { token_ratio: 0.9, token_ratio_n: 4 });
    const { FORECAST_WRITES } = await import("./foreseen");
    const { condense, pen } = await s.ahead();
    const asked = () => {
      const { request } = [...s.store.model.completions, ...s.store.model.streams].at(-1)!;
      return { read: readBy({ window: "", request }), most: request.maxTokens! };
    };
    const near = (energy: { likely: number; most: number }, writes: number, again = 0) => {
      const { most, ...prompt } = asked();
      const read = Math.round(prompt.read * 0.9);
      // By what the host counted of the last of them, which is of much the same characters.
      for (const off of [energy.likely / taken(read, writes), energy.most / (taken(read, most) + (again ? taken(read, again) : 0))]) {
        expect(off).toBeGreaterThan(0.99);
        expect(off).toBeLessThan(1.05);
      }
    };
    s.store.model.queue("stream", { pieces: ["I nod."] });
    await settled(s.data.turns.impersonate(s.id));
    near(pen, FORECAST_WRITES.pen);
    s.store.model.streams.length = 0;
    s.store.model.queue("complete", { pieces: [JSON.stringify({ groups: [{ group: 1, facts: ["One."] }] })] });
    await settled(s.data.memories.consolidate(s.id));
    // Asked for by the person, its answer may be asked for a second time, with more room: that is in the most it takes.
    near(condense!, FORECAST_WRITES.condense, 8_192);
    // The facts just merged are fewer to read.
    const { remember } = await s.ahead();
    await settled(s.data.memories.extract(s.id));
    near(remember!, FORECAST_WRITES.pass, 8_192);
  });

  test("a Remember that runs out of its room is asked again, and takes no more in all than the most it was said to", async () => {
    const s = await scene();
    await s.talk(4);
    await learned(s, usedTo(80));
    const { remember } = await s.ahead();
    let took = 0;
    s.store.model.answer("complete", (ask) => {
      const wrote = ask.request!.maxTokens!;
      const read = Math.round(readBy(ask) * COUNTED);
      took += taken(read, wrote);
      return { pieces: ['{"facts": ['], stop: "maxTokens", usage: { prompt: read, completion: wrote }, credits: taken(read, wrote) };
    });
    await settled(s.data.memories.extract(s.id)).catch(() => {});
    expect(s.store.model.completions.map(({ request }) => request.maxTokens)).toEqual([2_048, 8_192]);
    expect(took / remember!.most).toBeGreaterThan(0.98);
    expect(took / remember!.most).toBeLessThan(1.02);
  });

  test("a card is foreseen by its brief and what is written of it already, and an update as the settings tell of one", async () => {
    const s = await scene();
    const { FORECAST_WRITES } = await import("./foreseen");
    const energy = s.data.energy!;
    const short = await settled(energy.card({ prompt: "A thief of the docks.", kind: "character", existing: {} }));
    const long = await settled(energy.card({ prompt: words(2_000), kind: "character", existing: { description: words(1_000) } }));
    expect(long.likely - short.likely).toBeCloseTo(taken(3_000 / COUNTED, 0), 2);
    s.store.model.queue("stream", { pieces: ["{}"] });
    await settled(s.data.characters.assist.start({ prompt: "A thief of the docks.", kind: "character", existing: {}, client_id: "c" } as never));
    await until(() => s.store.model.streams.length === 1);
    const { request } = s.store.model.streams[0];
    expect(short.likely).toBeCloseTo(taken(readBy({ window: "", request }), FORECAST_WRITES.card), 9);
    expect(short.most).toBeCloseTo(taken(readBy({ window: "", request }), request.maxTokens!), 9);
    // A brief being typed, not yet one that could be sent, is foreseen all the same.
    expect((await settled(energy.card({ prompt: "", kind: "scenario", existing: {} }))).likely).toBeGreaterThan(0);

    // As the replies and the updates of the platform were, until the model's own are counted.
    expect((await settled(energy.update())).likely).toBeCloseTo(taken(1_100 + 6 * (70 + 80), FORECAST_WRITES.pass), 9);
    await learned(s, { reply_tokens_avg: { medium: { avg: 300, n: 4 } }, pass_tokens: { avg: 250, n: 3, last: 280 } });
    expect((await settled(energy.update())).likely).toBeCloseTo(taken(1_100 + 6 * (70 + 300), 280), 9);
  });

  test("what the settings say of an update is near what those that leave take, before any was counted and after", async () => {
    const s = await scene();
    const before = (await settled(s.data.energy!.update())).likely;
    for (let n = 1; n <= 21; n++) {
      await s.ahead();
      await s.reply("send", `And then? ${prose(40)}`);
      await s.quiet();
    }
    const took = s.store.model.completions.map((pass) => pass.took!);
    expect(took).toHaveLength(3);
    const after = (await settled(s.data.energy!.update())).likely;
    for (const said of [before, after]) {
      for (const one of took) {
        expect(said / one).toBeGreaterThan(0.85);
        expect(said / one).toBeLessThan(1.5);
      }
    }
  });

  test("what is left is what the host said last, asked again past a minute when it is asked for fresh", async () => {
    const s = await scene();
    expect(await settled(s.data.energy!.left())).toBe(226.38);
    s.store.model.setCatalog({ ...priced(IN, OUT), quota: { remainingCU: 200 } });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await settled(s.data.energy!.left())).toBe(226.38);
    expect(await settled(s.data.energy!.left({ fresh: true }))).toBe(200);
    s.store.model.setCatalog({ models: priced(IN, OUT).models });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await settled(s.data.energy!.left({ fresh: true }))).toBeNull();
  });
});

// Taken on the platform on 28 December 2026, at the price above, by the starter card of the same name.
describe("against what the platform took", () => {
  const juno = () => {
    const { data } = JSON.parse(readFileSync(new URL("../../../../library/juno-alcott-violinist.json", import.meta.url), "utf8")) as { data: Record<string, string> };
    return { name: data.name, description: data.description, personality: data.personality, scenario: data.scenario, example_dialogues: data.mes_example };
  };
  const near = (said: number, took: number) => {
    // Never more than 15 % under, and under twice: with nothing learned yet, a reply is foreseen longer than it is.
    expect(said / took).toBeGreaterThan(0.85);
    expect(said / took).toBeLessThan(1.5);
  };

  test("a card written from a brief of 130 characters took 0.27, a pass over eight exchanges 0.18, a reply 0.125", async () => {
    const card = juno();
    const s = await scene({ card, greeting: card.scenario });
    near((await settled(s.data.energy!.card({ prompt: "x".repeat(130), kind: "character", existing: {} }))).likely, 0.27);
    await learned(s, { token_ratio: COUNTED, token_ratio_n: 6, reply_tokens_avg: { medium: { avg: 80, n: 6 } } });
    await s.talk(4);
    near((await s.ahead()).reply.likely, 0.125);
    await s.talk(4);
    near((await s.ahead()).memory!.likely, 0.18);
  });

  // On 2 January 2027, but for the first, which was of the day above: it wrote some sentences, and its prompt is worked out.
  test.each([[1_500, 0.14], [1_654, 0.1061], [1_978, 0.1272], [1_978, 0.1314], [3_741, 0.2218]])("the pen over a prompt of %i tokens took %f", async (read, took) => {
    const { energyOf, FORECAST_WRITES } = await import("./foreseen");
    near(energyOf(read, FORECAST_WRITES.pen, 500, { price_in: IN, price_out: OUT } as never).likely, took);
  });
});
