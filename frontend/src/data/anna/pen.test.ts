import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { buildImpersonatePayload, cutRepeat, joinContinuation, REPEAT_CHECK_CHARS } from "@/engine";
import { penned, penStart } from "@/lib/pen";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import type { Script } from "./fake/model";
import { openWindow } from "./fake/window";
import { DEFAULT_MODEL, hostReply } from "./model";

// The pen goes on from what is typed, has a room of its own, and stops as a reply does: one that
// starts repeating itself is closed at once, and the box is given what came before the repeat,
// never the loop. Nothing of it is kept.

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
/** The room the server sends its pen, at most. */
const PEN_ROOM = 500;
const START = "*Elle pose la lettre sur la table et regarde un long moment la pluie contre la vitre.* "
  + "Vous voulez savoir ce qui s'est passé cette nuit-là ? Je vais vous le dire, mais pas tout, "
  + "pas encore. Asseyez-vous d'abord.";
const SAID = "Elle nous a appelés. Elle nous a aidés.";
const times = (text: string, n: number) => Array.from({ length: n }, () => text).join(" ");
const LOOPING = `${START} ${times(SAID, 50)}`;
/** What is kept of it: the start, and the first time of the repeat as the engine places it. */
const KEPT = `${START} Elle nous a appelés.`;
const KNOCKS = times("Elle frappe,", 150);

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 15, 10) });
});
afterEach(() => vi.useRealTimers());

const server = (store: FakeStore) => new FakeHost(store).storage;
const learned = async (store: FakeStore) => (await server(store).get({ key: `hm/${DEFAULT_MODEL}` })).value as { reasons?: number } | null;

async function until(done: () => boolean | Promise<boolean>, most = 10 * MINUTE): Promise<void> {
  for (let ms = 0; ms < most; ms += 100) {
    if (await done()) return;
    await vi.advanceTimersByTimeAsync(100);
  }
  throw new Error("It never came.");
}

/** What a call gives, the clock let run until it does. */
async function settled<T>(work: Promise<T>): Promise<T> {
  let out: { value: T } | { error: unknown } | null = null;
  work.then((value) => (out = { value }), (error: unknown) => (out = { error }));
  await until(() => out !== null);
  const got = out as unknown as { value: T } | { error: unknown };
  if ("error" in got) throw got.error;
  return got.value;
}

/** A conversation of Ana's with Alex, on her greeting, in a window that notes each call it makes
 *  and whether its last stream was closed by the page. */
async function scene(greeting = "Bienvenue.") {
  const store = new FakeStore();
  const { host, data } = await openWindow(store);
  const calls: Call[] = [];
  host.beforeCall = async (call) => {
    calls.push(call);
  };
  const closed: AbortSignal[] = [];
  const streamed = host.llm.stream;
  host.llm.stream = (request, signal, mark) => {
    closed.push(signal);
    return streamed(request, signal, mark);
  };
  const card = await data.characters.create({ name: "Ana", description: "A baker.", greeting } as never);
  await data.personas.create({ name: "Alex", description: "" } as never);
  const { id } = await data.conversations.create({ character_id: card.id, persona_id: null, model_id: null });
  return {
    store, data, id, calls,
    press: (draft?: string) => settled(data.turns.impersonate(id, draft)),
    /** The last request the pen made. */
    asked: () => store.model.streams.at(-1)!.request,
    /** Whether the page closed the last stream, and how long before its end. */
    left: () => ({ closed: closed.at(-1)!.aborted, early: store.model.streams.at(-1)!.until - store.now() }),
  };
}
type Scene = Awaited<ReturnType<typeof scene>>;

/** The text one word a piece, as a model writes it, up to its ceiling, as one that loops does. */
const writes = (text: string, over: Partial<Script> = {}): Script =>
  ({ pieces: text.split(" ").map((word) => `${word} `), every: 50, stop: "maxTokens", usage: { prompt: 1200, completion: 900 }, ...over });
/** The text in one piece, seen only once it all came. */
const whole = (text: string, over: Partial<Script> = {}): Script =>
  ({ pieces: text === "" ? [] : [text], usage: { prompt: 100, completion: 6 }, ...over });
const room = (s: Scene, reply_room: number | null) => settled(s.data.ways.update("balanced", { reply_room } as never));

describe("what is typed", () => {
  test("the pen is told that what is typed is the start of the message, and gives what comes after as the model wrote it", async () => {
    const s = await scene();
    s.store.model.queue("stream", whole("puis je recule d'un pas."));
    expect(await s.press("*Je pose la lanterne.* \n")).toEqual({ text: "puis je recule d'un pas." });
    const system = s.asked().systemPrompt!;
    expect(system.startsWith("You are ghost-writing the PLAYER's next message")).toBe(true);
    expect(system.endsWith(
      "\n\nAlex has already begun this message, and their words stay as they are: «*Je pose la lanterne.*». "
      + "Write only what comes after them, continuing their sentence if it is unfinished.",
    )).toBe(true);
  });

  test("a pen given nothing typed asks what it asked before, and blanks are nothing typed", async () => {
    const s = await scene();
    s.store.model.queue("stream", ...Array.from({ length: 3 }, () => whole("*Je souris.*")));
    await s.press();
    const before = s.asked();
    expect(before.systemPrompt).not.toContain("has already begun this message");
    for (const draft of ["", " \n "]) {
      expect(await s.press(draft), JSON.stringify(draft)).toEqual({ text: "*Je souris.*" });
      expect(s.asked(), JSON.stringify(draft)).toEqual(before);
    }
  });
});

describe("the pen's room", () => {
  test("the pen is sent a room of its own where a reply is sent the way's", async () => {
    const s = await scene();
    s.store.model.queue("run", whole("*Elle sourit.*"));
    await s.data.turns.start({ conversation_id: s.id, mode: "send", content: "Bonjour." });
    await until(async () => !(await s.data.turns.state(s.id)).running);
    s.store.model.queue("stream", whole("*Je souris.*"));
    await s.press();
    expect(s.store.model.runs[0].maxTokens).toBe(1024);
    expect(s.asked().maxTokens).toBe(PEN_ROOM);
  });

  test("the pen's story is built with the reply's budget, and only what is sent differs", async () => {
    const s = await scene();
    await settled(s.data.conversations.update(s.id, { play_overrides: { history_limit: 0 } } as never));
    const story = await import("./story");
    const { readInputs } = await import("./prompt");
    for (let n = 0; n < 40; n++) {
      await settled(story.append(s.id, {
        id: `${n}`.padStart(32, "a"), role: n % 2 ? "assistant" : "user", variants: [`${n} ${"mot ".repeat(400)}`], active_index: 0, meta: {}, created_at: "x",
      }, `m${n}`));
    }
    s.store.model.queue("stream", whole("*Je souris.*"));
    await s.press();
    const inputs = await settled(readInputs(s.id));
    const { connection } = hostReply(1024);
    const read = (max_tokens: number) => buildImpersonatePayload({
      character: inputs.character, persona: inputs.persona, conversation: inputs.conversation, messages: inputs.messages,
      connection: { ...connection, max_tokens }, history_limit: 0,
    }).messages.map((m) => m.content);
    expect(s.asked().messages.map((m) => m.content)).toEqual(read(1024));
    // A story longer than the budget: kept for the pen's room alone, it would read more of it.
    expect(read(PEN_ROOM).length).toBeGreaterThan(read(1024).length);
  });

  test("a ceiling lower than the pen's room stays its own", async () => {
    const s = await scene();
    await room(s, 200);
    s.store.model.queue("stream", whole("*Je souris.*"));
    await s.press();
    expect(s.asked().maxTokens).toBe(200);
  });

  test("a pen whose way sends no ceiling is sent none", async () => {
    const s = await scene();
    await room(s, null);
    s.store.model.queue("stream", whole("*Je souris.*"));
    await s.press();
    expect(s.asked()).not.toHaveProperty("maxTokens");
  });
});

describe("a pen refused for its price", () => {
  const dear = (after: number, pieces: string[] = []): Script => ({ pieces, fail: { code: "QUOTA_EXCEEDED", after } });
  const known = (s: Scene) => server(s.store).set({ key: `hm/${DEFAULT_MODEL}`, value: { reasons: 1 } });
  /** The ceiling each press was sent, those refused at their start too. */
  const ceilings = (s: Scene) => {
    const asked: (number | null)[] = [];
    const scripts: Script[] = [];
    s.store.model.answer("stream", ({ request }) => {
      asked.push(request!.maxTokens ?? null);
      return scripts.shift()!;
    });
    return { asked, scripts };
  };

  test.each([["at its start", -1], ["in its stream", 0]])("of a model known to reason is asked once more in a reply's room and that of its thinking: refused %s", async (_, after) => {
    const s = await scene();
    await known(s);
    const { asked, scripts } = ceilings(s);
    scripts.push(dear(after), whole("*Je souris.*"), dear(after), dear(after));
    expect(await s.press()).toEqual({ text: "*Je souris.*" });
    expect(asked).toEqual([null, 1024 + 3072]);
    // Refused in that room too: said as it was, and asked no more.
    await expect(s.press()).rejects.toMatchObject({ kind: "model_no_credit" });
    expect(asked).toEqual([null, 1024 + 3072, null, 1024 + 3072]);
  });

  test("and asked once more, that only thinks says more Energy is needed when its model was known to reason, else to try again", async () => {
    const s = await scene();
    await known(s);
    const { asked, scripts } = ceilings(s);
    const thinks = whole("", { stop: "maxTokens", usage: { prompt: 100, completion: 4096, reasoning: 4096 } });
    scripts.push(dear(-1), thinks);
    await expect(s.press()).rejects.toMatchObject({ kind: "model_no_credit", status: 502 });
    expect(asked).toEqual([null, 1024 + 3072]);
    // Not refused, only thinking: as before.
    scripts.push(thinks);
    await expect(s.press()).rejects.toMatchObject({ kind: "model_only_thought" });

    const t = await scene();
    await room(t, null);
    const other = ceilings(t);
    other.scripts.push(dear(-1), thinks);
    await expect(t.press()).rejects.toMatchObject({ kind: "model_only_thought" });
    expect(other.asked).toEqual([null, PEN_ROOM]);
  });

  test("whose way leaves its room to the model is asked once more in the pen's own", async () => {
    const s = await scene();
    await room(s, null);
    const { asked, scripts } = ceilings(s);
    scripts.push(dear(-1), whole("*Je souris.*"));
    expect(await s.press()).toEqual({ text: "*Je souris.*" });
    expect(asked).toEqual([null, PEN_ROOM]);
  });

  test("in its own room, or once it had begun, is not asked again", async () => {
    const s = await scene();
    const { asked, scripts } = ceilings(s);
    scripts.push(dear(-1), dear(1, ["*Je ", "souris.*"]));
    await expect(s.press()).rejects.toMatchObject({ kind: "model_no_credit" });
    expect(asked).toEqual([PEN_ROOM]);
    await known(s);
    await expect(s.press()).rejects.toMatchObject({ kind: "model_no_credit" });
    expect(asked).toEqual([PEN_ROOM, null]);
  });
});

test("a pen whose model is known to reason may say nothing for longer than two minutes before its first word, one of another model not", async () => {
  const s = await scene();
  s.store.model.queue("stream", whole("*Je souris.*", { firstAfter: 140 * SECOND }), whole("*Je souris.*", { firstAfter: 140 * SECOND }));
  await expect(s.press()).rejects.toMatchObject({ kind: "model_connection_lost" });
  await server(s.store).set({ key: `hm/${DEFAULT_MODEL}`, value: { reasons: 1 } });
  expect(await s.press()).toEqual({ text: "*Je souris.*" });
});

describe("what a pen teaches", () => {
  test("a pen that thinks unseen through its room is given the model's room at the next press", async () => {
    const s = await scene();
    s.store.model.queue("stream", whole("", { stop: "maxTokens" }), whole("*Je souris.*"));
    await expect(s.press()).rejects.toMatchObject({ kind: "model_only_thought", status: 502 });
    expect(s.asked().maxTokens).toBe(PEN_ROOM);
    expect(await learned(s.store)).toMatchObject({ reasons: 1 });
    // Sent the pen's room again, it would fail at every press.
    expect(await s.press()).toEqual({ text: "*Je souris.*" });
    expect(s.asked()).not.toHaveProperty("maxTokens");
  });

  // On a server, that room is the AI's own, for the person to raise: here nobody can.
  test("a pen sent a reply's own ceiling that ends on it empty is sent none at the next press", async () => {
    const s = await scene();
    await room(s, 200);
    s.store.model.queue("stream", whole("", { stop: "maxTokens" }), whole("*Je souris.*"));
    await expect(s.press()).rejects.toMatchObject({ kind: "model_only_thought" });
    expect(s.asked().maxTokens).toBe(200);
    expect(await s.press()).toEqual({ text: "*Je souris.*" });
    expect(s.asked()).not.toHaveProperty("maxTokens");
  });

  test.each<[string, string, Script["stop"], string | null]>([
    ["wrote, and was cut at its room", "*Je souris et", "maxTokens", null],
    ["wrote a loop, seen once it all came", KNOCKS, "maxTokens", "model_empty"],
    ["wrote the character's own line up to its room", "\nAna: Elle parle encore…", "maxTokens", "model_empty"],
    ["wrote nothing but blanks up to its room", "  \n\n  ", "maxTokens", "model_empty"],
    ["wrote nothing, but ended on its own", "", "endTurn", "model_empty"],
  ])("a pen that %s teaches nothing of thinking, and is never told it only thought", async (_, text, stop, kind) => {
    const s = await scene();
    s.store.model.queue("stream", whole(text, { stop }));
    if (kind === null) expect(await s.press()).toEqual({ text });
    else await expect(s.press()).rejects.toMatchObject({ kind, status: 502 });
    expect(await learned(s.store)).toBeNull();
  });

  test.each([["nothing", ""], ["blanks", "  \n"]])("a pen of %s the host withheld names its word", async (_, text) => {
    const s = await scene();
    s.store.model.queue("stream", whole(text, { stop: "contentFilter" }));
    await expect(s.press()).rejects.toMatchObject({ kind: "model_withheld", reason: "contentFilter" });
  });

  test.each([
    ["never closed", `<think>${times("Je pèse la voix et l'enjeu.", 12)}`],
    ["closed", "<think>Je pèse la voix et l'enjeu.</think>\n"],
  ])("a pen whose room ran out on thinking it wrote, %s, learns that its model reasons", async (_, text) => {
    const s = await scene();
    s.store.model.queue("stream", whole(text, { stop: "maxTokens" }));
    await expect(s.press()).rejects.toMatchObject({ kind: "model_only_thought" });
    expect(await learned(s.store)).toMatchObject({ reasons: 1 });
  });

  test("a pen that fails on its way says its kind, gives none of its words and teaches nothing", async () => {
    const s = await scene();
    s.store.model.queue("stream", { pieces: ["*Je ", "souris", " et"], fail: { code: "rate_limited", after: 2 } });
    await expect(s.press()).rejects.toMatchObject({ kind: "model_rate_limited" });
    expect(await learned(s.store)).toBeNull();
  });
});

describe("a pen that repeats itself", () => {
  test("the engine keeps what these tests say", () => {
    expect(cutRepeat(LOOPING)).toBe(KEPT);
  });

  test("a pen that starts repeating itself is closed at the host and gives what came before", async () => {
    const s = await scene();
    s.store.model.queue("stream", writes(LOOPING));
    expect(await s.press()).toEqual({ text: KEPT });
    // Long before the loop reached its ceiling, which is not paid for.
    expect(s.left().closed).toBe(true);
    expect(s.left().early).toBeGreaterThan(3 * SECOND);
    expect(await learned(s.store)).toBeNull();
  });

  test("a pen that loops only once the stream ended is given what came before all the same", async () => {
    const s = await scene();
    const words = LOOPING.split(" ");
    let n = 1;
    while (cutRepeat(words.slice(0, n).join(" ")) === null) n++;
    const text = words.slice(0, n).join(" ");
    // Its last look while it came saw no repeat, and too little came after it for another.
    const last = text.length - REPEAT_CHECK_CHARS / 2;
    expect(cutRepeat(text.slice(0, last))).toBeNull();
    s.store.model.queue("stream", { pieces: [text.slice(0, last), text.slice(last)] });
    expect(await s.press()).toEqual({ text: KEPT });
    expect(s.left().early).toBeLessThanOrEqual(0);
  });

  test("a healthy pen is given as it was written, whatever its length", async () => {
    const s = await scene();
    const healthy = Array.from({ length: 300 }, (_, n) => `mot${n}`).join(" ");
    s.store.model.queue("stream", writes(healthy, { stop: "endTurn" }));
    expect(await s.press()).toEqual({ text: healthy });
    expect(s.left().early).toBeLessThanOrEqual(0);
  });

  test("a pen that loops after what is typed is cut in what it adds alone", async () => {
    for (const draft of ["*Je ramasse la lettre.* ", START]) {
      const s = await scene();
      s.store.model.queue("stream", writes(LOOPING));
      const { text } = await s.press(draft);
      const kept = cutRepeat(joinContinuation(draft, LOOPING))!;
      expect(kept.startsWith(draft)).toBe(true);
      // What the box then holds is what the engine keeps of the whole, and what is typed untouched.
      expect(penned(penStart(draft, "", null), text)!.box).toBe(kept);
      expect(s.left().closed).toBe(true);
      expect(s.left().early).toBeGreaterThan(3 * SECOND);
    }
  });

  test("a repeat placed in what is typed leaves the pen nothing to add", async () => {
    const s = await scene();
    // Too short a refrain to be a repeat alone: what the pen goes on with makes it one.
    const draft = `${SAID} `.repeat(10);
    expect(cutRepeat(draft)).toBeNull();
    s.store.model.queue("stream", writes(`${SAID} `.repeat(40)));
    await expect(s.press(draft)).rejects.toMatchObject({ kind: "model_empty" });
    expect(s.left().closed).toBe(true);
  });

  test("a pen whose repeat begins after two words is an empty pen, and after three gives them", async () => {
    const s = await scene();
    s.store.model.queue("stream", writes(KNOCKS), writes(`Un. ${KNOCKS}`));
    await expect(s.press()).rejects.toMatchObject({ kind: "model_empty" });
    expect(s.left().early).toBeGreaterThan(3 * SECOND);
    expect(await s.press()).toEqual({ text: "Un. Elle frappe" });
  });

  test("a pen is kept as the box would hold it, without its name or its thinking", async () => {
    for (const before of ["Alex: ", "<think>Voyons.</think>"]) {
      const s = await scene();
      s.store.model.queue("stream", writes(before + LOOPING));
      expect(await s.press(), before).toEqual({ text: KEPT });
    }
  });

  test("a pen that goes on with the character's line is ended there, as the server's model is", async () => {
    const s = await scene();
    s.store.model.queue("stream", writes(`<think>Ana parle.\nAna: Non.</think>Alex: Je prends le pain.\nAna: ${times("Merci bien.", 60)}`));
    expect(await s.press()).toEqual({ text: "Je prends le pain." });
    expect(s.left().closed).toBe(true);
    expect(s.left().early).toBeGreaterThan(3 * SECOND);
    expect(await learned(s.store)).toBeNull();
  });

  test("a pen that begins the character's line right after its thinking gives the box none of it, and is ended there", async () => {
    for (const blanks of ["\n", "\n\n"]) {
      const s = await scene();
      s.store.model.queue("stream", writes(`<think>Hm, elle parle.</think>${blanks}Ana: ${times("Entrez donc.", 60)}`));
      await expect(s.press("*Je pose la lanterne*"), JSON.stringify(blanks)).rejects.toMatchObject({ kind: "model_empty", status: 502 });
      expect(s.left().closed).toBe(true);
      expect(s.left().early).toBeGreaterThan(3 * SECOND);
      expect(await learned(s.store)).toBeNull();
    }
  });

  test("a pen stopped writes nothing to the store but the line of its call, and leaves no turn", async () => {
    const s = await scene();
    const all = async () => (await server(s.store).list({ prefix: "" })).items.filter(({ key }) => !/^(spend|meta)\//.test(key));
    const before = await all();
    s.store.model.queue("stream", writes(LOOPING));
    s.calls.length = 0;
    await s.press("*Je ramasse la lettre.* ");
    expect(s.calls.filter((call) => call === "delete" || call === "session" || call === "run")).toEqual([]);
    expect(await all()).toEqual(before);
    expect(s.store.model.streams.at(-1)!.mark).toBeNull();
    expect((await s.data.turns.state(s.id)).running).toBe(false);
  });
});
