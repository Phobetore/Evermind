import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { DataError } from "@/data/errors";
import type { ImportDone, ImportPreview, ImportState } from "@/data";
import type { RestoreSource } from "./restore";
import { blockStorage, MemoryStorage, useStorage } from "./storage.fake";

const KEY = "evermind:import";

type Page = typeof import("./restore");

// The module keeps the import for the life of the page: each test starts a page, with a copy of its own
// of this module alone, as the errors the test gives are told by their class.
let pages = 0;
const load = (): Promise<Page> => import(/* @vite-ignore */ `./restore.ts?page=${++pages}`);

const unanswered = () => new DataError("No answer.", { kind: "network" });
const running = (id?: string) => new DataError("Another.", { kind: "import_running", status: 409, id });
const missing = () => new DataError("Not found.", { kind: "not_found", resource: "import", status: 404 });
const locked = () => new DataError("Locked.", { kind: "locked", status: 401 });
/** What a proxy in front of Evermind answers while it is stopped. */
const proxy = () => new DataError("HTTP 502", { kind: "http_error", status: 502 });

const fates = { new: 0, same: 2, copies: 0 };
/** Of an export whose every thing came before, and which has a setting that is not taken. */
const nothing = {
  characters: fates, personas: fates, conversations: fates, ways: fates, settings_taken: {}, settings_kept: { auto_memory: 1 },
} as unknown as ImportPreview;
const preview: ImportPreview = { ...nothing, conversations: { ...fates, new: 1 } };
const imported: ImportDone = {
  id: "i1", exported_at: "2026-12-05T21:04:09+00:00", imported_at: "2026-12-19T22:41:07+00:00",
  counts: { characters: 1, personas: 0, conversations: 2, ways: 0, messages: 3, facts: 0, images: 0 },
};
const at = (state: ImportState["state"], more: Partial<ImportState> = {}): ImportState =>
  ({ id: "i1", state, read: 0, total: 100, preview: null, done: null, error: null, ...more });
const checking = (read = 10) => at("checking", { read });
const ready = () => at("ready", { read: 100, preview });
/** The import of the files this page sends, and one of other files. */
const ours = (state: ImportState["state"] = "checking") => at(state, { total: 8 });
const theirs = () => at("checking", { total: 7 });

type Answer<T> = T | Error | (() => T | Error | Promise<T>);

/** The server, each of its answers given by the test: the next of a list, the last one kept. */
function server(answers: {
  place?: Answer<void>[]; state?: Answer<ImportState>[]; confirm?: Answer<ImportState>[];
  cancel?: Answer<void>[]; done?: Answer<ImportDone[]>[];
} = {}) {
  const asked: string[] = [];
  /** In how long each question is given up on, by its name: the last one's. */
  const within: Partial<Record<keyof typeof answers, number>> = {};
  const sent: {
    files: readonly File[]; labels: Record<string, string>; signal: AbortSignal;
    tell(sent: number, total: number): void; give(id: string): void; fail(error: unknown): void;
  }[] = [];
  const next = async <T>(name: keyof typeof answers, fallback: T): Promise<T> => {
    const list = answers[name] as Answer<T>[] | undefined;
    const answer = list && (list.length > 1 ? list.shift()! : list[0]);
    const given = typeof answer === "function" ? await (answer as () => T | Error | Promise<T>)() : answer;
    if (given instanceof Error) throw given;
    return given === undefined ? fallback : given;
  };
  const source: RestoreSource = {
    place: (size, asking) => (asked.push(`place ${size}`), within.place = asking?.within, next("place", undefined)),
    send: (files, labels, tell, signal) => new Promise((resolve, reject) => {
      asked.push("send");
      signal.addEventListener("abort", () => reject(signal.reason));
      sent.push({ files, labels, signal, tell, give: (id) => resolve({ id }), fail: reject });
    }),
    state: (id, asking) => (asked.push(`state ${id}`), within.state = asking?.within, next("state", checking())),
    confirm: (id, asking) => (asked.push(`confirm ${id}`), within.confirm = asking?.within, next("confirm", at("writing"))),
    cancel: (id, asking) => (asked.push(`cancel ${id}`), within.cancel = asking?.within, next("cancel", undefined)),
    done: () => (asked.push("done"), next("done", [])),
  };
  return { source, asked, within, sent, answers };
}

let storage: MemoryStorage;
let leave: (() => void)[] = [];
beforeEach(() => {
  storage = new MemoryStorage();
  useStorage(storage);
  vi.useFakeTimers();
});
afterEach(() => {
  for (const left of leave) left();
  leave = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(globalThis, "localStorage");
});

/** Time goes by; what was due in it happens. */
const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const files = [new File(["12345"], "a.evermind"), new File(["123"], "b.evermind")];
/** What a failure says of them. */
const named = [{ name: "a.evermind", size: 5 }, { name: "b.evermind", size: 3 }];

/** Settings opened on the page: returns its closing. */
function opened(page: Page, source: RestoreSource) {
  const close = page.watchRestore(source);
  leave.push(close);
  return close;
}

/** A page whose files are on their way. */
async function sending(answers?: Parameters<typeof server>[0]) {
  const page = await load();
  const there = server(answers);
  const close = opened(page, there.source);
  page.sendRestore(there.source, files, { light: "Light (Anna)" });
  await pass();
  return { page, close, ...there };
}

/** A page whose import is on the server. */
async function under(answers?: Parameters<typeof server>[0]) {
  const all = await sending(answers);
  all.sent[0].give("i1");
  await pass();
  return all;
}

/** A page opened on a device that remembers an import. */
async function found(answers: Parameters<typeof server>[0], kept = "i1") {
  storage.setItem(KEY, kept);
  const page = await load();
  const there = server(answers);
  const close = opened(page, there.source);
  return { page, close, ...there };
}

describe("the files on their way", () => {
  test("their place is asked for first, then they go, and how far they are is told", async () => {
    const { page, asked, sent } = await sending();
    expect(asked).toEqual(["place 8", "send"]);
    expect(sent[0].files).toEqual(files);
    expect(sent[0].labels).toEqual({ light: "Light (Anna)" });
    expect(page.getRestore()).toEqual({ step: "sending", at: null, behind: false });
    sent[0].tell(4, 8);
    expect(page.getRestore()).toEqual({ step: "sending", at: { done: 4, total: 8 }, behind: false });
  });

  test("a refusal that their place meets keeps them here", async () => {
    const refused = new DataError("No room.", { kind: "import_no_room", params: { to_free: 12 } });
    const { page, asked } = await sending({ place: [refused] });
    expect(asked).toEqual(["place 8"]);
    expect(page.getRestore()).toEqual({ step: "failed", error: refused, files: named });
    expect(storage.getItem(KEY)).toBeNull();
  });

  test("nothing chosen sends nothing, and one import is under way at a time", async () => {
    const page = await load();
    const there = server();
    page.sendRestore(there.source, [], {});
    expect(page.getRestore()).toEqual({ step: "start" });
    page.sendRestore(there.source, files, {});
    await pass();
    page.sendRestore(there.source, files, {});
    await pass();
    expect(there.asked).toEqual(["place 8", "send"]);
  });

  test("go on with Settings left, and the import is followed once it is open again", async () => {
    const { page, close, asked, sent } = await sending();
    close();
    sent[0].tell(4, 8);
    expect(page.getRestore()).toMatchObject({ step: "sending", at: { done: 4 } });
    sent[0].give("i1");
    await pass(60_000);
    expect(sent[0].signal.aborted).toBe(false);
    expect(asked, "nobody looks: nothing is asked").toEqual(["place 8", "send"]);
    expect(page.getRestore(), "nor waited for").toMatchObject({ step: "checking", waiting: false });
    opened(page, server({ state: [checking(30)] }).source);
    await pass();
    expect(page.getRestore()).toMatchObject({ step: "checking", at: { done: 30, total: 100 } });
  });

  test("stopped, they stop, and nothing was added", async () => {
    const { page, source, asked, sent } = await sending();
    sent[0].tell(4, 8);
    page.stopRestore(source);
    expect(sent[0].signal.aborted).toBe(true);
    await pass();
    expect(page.getRestore()).toEqual({ step: "cancelled" });
    expect(storage.getItem(KEY)).toBeNull();
    await pass(60_000);
    expect(asked).toEqual(["place 8", "send", "place 0"]);
  });

  // What the page is told of their way is late: the server may have them all, and would keep their import
  // for half an hour with nobody to say no to it.
  test("stopped as the last of them arrived, the import they made is given up, and the next files wait for that", async () => {
    const { page, source, asked, sent, within } = await sending({ place: [undefined, running(), running("i1"), undefined], state: [ours()] });
    sent[0].tell(4, 8);
    page.stopRestore(source);
    page.sendRestore(source, files, {});
    await pass();
    expect(asked).toEqual(["place 8", "send", "place 0"]);
    expect(within.place, "the next files would wait for an answer that never comes").toBe(10_000);
    expect(page.getRestore()).toMatchObject({ step: "sending" });
    await pass(1000);
    expect(asked).toEqual(["place 8", "send", "place 0", "place 0", "state i1", "cancel i1", "place 8", "send"]);
    expect([within.state, within.cancel]).toEqual([10_000, 10_000]);
  });

  // It took the place as soon as these left it.
  test("stopped, they leave alone an import that is not theirs, and the next files meet it as any other", async () => {
    const { page, source, asked } = await sending({ place: [undefined, running("i2")], state: [theirs()] });
    page.stopRestore(source);
    await pass();
    expect(asked).toEqual(["place 8", "send", "place 0", "state i2"]);
    page.sendRestore(source, files, {});
    await pass();
    expect(page.getRestore()).toMatchObject({ step: "failed", error: { kind: "import_running", id: "i2" } });
    expect(asked.filter((one) => one.startsWith("cancel"))).toEqual([]);
  });

  test.each([
    ["cannot be given up", { state: [ours()], cancel: [unanswered()] }],
    ["cannot be asked after", { state: [missing()] }],
  ])("stopped, they hold back the next ones no longer when their import %s", async (_name, answers) => {
    const { page, source, asked } = await sending({ place: [undefined, running("i1"), undefined], ...answers });
    page.stopRestore(source);
    page.sendRestore(source, files, {});
    await pass();
    expect(asked.slice(-2)).toEqual(["place 8", "send"]);
    expect(page.getRestore()).toMatchObject({ step: "sending" });
  });

  test("stopped with no more to be heard of them, they are not asked after for ever", async () => {
    const { page, source, asked } = await sending({ place: [undefined, running()] });
    page.stopRestore(source);
    await pass(60_000);
    expect(asked.length).toBeLessThan(10);
    expect(asked).not.toContain("cancel undefined");
  });

  test("stopped while they wait for their turn, they leave the files before them alone", async () => {
    const { page, source, asked } = await sending({ place: [running(), running("other")] });
    page.stopRestore(source);
    await pass(60_000);
    expect(page.getRestore()).toEqual({ step: "cancelled" });
    expect(asked).toEqual(["place 8"]);
  });

  // A browser may tell of bytes that left after the stop.
  test("stopped, nothing more is heard of them", async () => {
    const { page, source, sent } = await sending();
    page.stopRestore(source);
    sent[0].tell(6, 8);
    expect(page.getRestore()).toEqual({ step: "cancelled" });
    page.sendRestore(source, files, {});
    await pass();
    sent[0].tell(7, 8);
    sent[0].fail(unanswered());
    await pass();
    expect(page.getRestore()).toEqual({ step: "sending", at: null, behind: false });
  });

  test("stopped before they leave, they do not", async () => {
    let free = () => {};
    const { page, source, asked } = await sending({ place: [() => new Promise<void>((resolve) => (free = resolve))] });
    page.stopRestore(source);
    free();
    await pass();
    expect(page.getRestore()).toEqual({ step: "cancelled" });
    expect(asked).toEqual(["place 8"]);
  });

  // The server takes a minute to give up on a sending whose phone left the network.
  test("behind files that are still coming, they wait for their turn", async () => {
    const { page, asked } = await sending({ place: [running(), running(), undefined] });
    expect(page.getRestore()).toEqual({ step: "sending", at: null, behind: true });
    await pass(2000);
    expect(asked).toEqual(["place 8", "place 8"]);
    await pass(2000);
    expect(asked).toEqual(["place 8", "place 8", "place 8", "send"]);
    expect(page.getRestore()).toEqual({ step: "sending", at: null, behind: false });
  });

  test("and no longer than a cut sending keeps its place", async () => {
    const { page, asked } = await sending({ place: [running()] });
    await pass(80_000);
    expect(page.getRestore()).toMatchObject({ step: "failed", error: { kind: "import_running", id: undefined } });
    expect(asked).not.toContain("send");
  });

  test("with another import in the way, that one can be shown instead", async () => {
    const { page, asked } = await sending({ place: [running("other")], state: [ready()] });
    expect(page.getRestore()).toMatchObject({ step: "failed", error: { kind: "import_running", id: "other" } });
    page.showOther();
    await pass();
    expect(asked.at(-1)).toBe("state other");
    expect(page.getRestore()).toMatchObject({ step: "ready" });
    expect(storage.getItem(KEY)).toBe("other");
  });

  // "The second file" would be one of this page's, that nothing is wrong with.
  test("and when that one fails, it is not told by the names of the files of this page", async () => {
    const wrong = at("failed", { error: { error: "No export.", kind: "import_not_evermind", params: { file: 2 } } });
    const { page } = await sending({ place: [running("other")], state: [wrong] });
    page.showOther();
    await pass();
    expect(page.getRestore()).toMatchObject({ step: "failed", error: { kind: "import_not_evermind" }, files: [] });
  });

  test("with no answer before they leave, nothing is tried again by itself", async () => {
    const { page, asked } = await sending({ place: [unanswered()] });
    expect(page.getRestore()).toMatchObject({ step: "failed", error: { kind: "network" } });
    await pass(60_000);
    expect(asked).toEqual(["place 8"]);
  });

  test("a session that ends on the way leaves a sending that stopped before its end", async () => {
    const first = await sending({ place: [locked()] });
    expect(first.page.getRestore()).toMatchObject({ step: "failed", error: { kind: "import_not_received" } });
    const second = await sending();
    second.sent[0].fail(locked());
    await pass();
    expect(second.page.getRestore()).toMatchObject({ step: "failed", error: { kind: "import_not_received" } });
  });
});

describe("files that are all there", () => {
  // Said at once, and not that the page looks for what it knows.
  test("are being checked, before the server is asked how far it is", async () => {
    const { page, sent } = await sending({ state: [() => new Promise<ImportState>(() => {})] });
    sent[0].give("i1");
    await pass();
    expect(page.getRestore()).toEqual({ step: "checking", at: { done: 0, total: 8 }, waiting: false, answering: false, unheard: false });
    expect(storage.getItem(KEY)).toBe("i1");
  });
});

describe("a sending that ends with no answer", () => {
  test("did not arrive when no import is under way", async () => {
    const { page, asked, sent } = await sending();
    sent[0].fail(unanswered());
    await pass();
    expect(asked).toEqual(["place 8", "send", "place 0"]);
    expect(page.getRestore()).toMatchObject({ step: "failed", error: { kind: "import_not_received" }, files: named });
    expect(storage.getItem(KEY)).toBeNull();
  });

  test("is looked for where the device keeps nothing too", async () => {
    blockStorage();
    const { page, sent } = await sending({ place: [undefined, running("i1")], state: [ours()] });
    sent[0].fail(unanswered());
    await pass();
    expect(page.getRestore()).toMatchObject({ step: "checking" });
  });

  test("did not either while the server still waits for the rest of it", async () => {
    const { page, sent } = await sending({ place: [undefined, running()] });
    sent[0].fail(unanswered());
    await pass();
    expect(page.getRestore()).toMatchObject({ step: "failed", error: { kind: "import_not_received" } });
  });

  test("nor when the disk is too full to say more", async () => {
    const { page, sent } = await sending({ place: [undefined, new DataError("No room.", { kind: "import_no_room" })] });
    sent[0].fail(unanswered());
    await pass();
    expect(page.getRestore()).toMatchObject({ step: "failed", error: { kind: "import_not_received" } });
  });

  test.each([["no answer", unanswered], ["a proxy's answer", proxy]])("did when one is, which is followed: %s", async (_name, lost) => {
    const { page, asked, sent } = await sending({ place: [undefined, running("i1")], state: [{ ...ours(), read: 3 }] });
    sent[0].fail(lost());
    await pass();
    expect(asked).toEqual(["place 8", "send", "place 0", "state i1", "state i1"]);
    expect(page.getRestore()).toMatchObject({ step: "checking", at: { done: 3 } });
    expect(storage.getItem(KEY)).toBe("i1");
  });

  test("is told as it is when a proxy would not let the files through", async () => {
    const { page, asked, sent } = await sending();
    sent[0].fail(new DataError("HTTP 413", { kind: "http_error", status: 413 }));
    await pass();
    expect(asked).toEqual(["place 8", "send"]);
    expect(page.getRestore()).toMatchObject({ step: "failed", error: { status: 413 } });
  });

  test("did not when the one there is of other files", async () => {
    const { page, asked, sent } = await sending({ place: [undefined, running("i2")], state: [theirs()] });
    sent[0].fail(unanswered());
    await pass();
    expect(asked).toEqual(["place 8", "send", "place 0", "state i2"]);
    expect(page.getRestore()).toMatchObject({ step: "failed", error: { kind: "import_not_received" } });
    expect(storage.getItem(KEY)).toBeNull();
  });

  test("did not when the one there went before it could be asked after", async () => {
    const { page, sent } = await sending({ place: [undefined, running("i2")], state: [missing()] });
    sent[0].fail(unanswered());
    await pass();
    expect(page.getRestore()).toMatchObject({ step: "failed", error: { kind: "import_not_received" } });
  });

  test("is settled once Evermind answers again, and until then the page says that it waits", async () => {
    const { page, sent } = await sending({ place: [undefined, unanswered(), unanswered(), undefined] });
    sent[0].fail(unanswered());
    await pass();
    expect(page.getRestore()).toEqual({ step: "finding", waiting: true });
    await pass(2000);
    expect(page.getRestore()).toEqual({ step: "finding", waiting: true });
    await pass(4000);
    expect(page.getRestore()).toMatchObject({ step: "failed", error: { kind: "import_not_received" } });
  });
});

describe("an import on the server", () => {
  test("is asked after every second while it is checked, and slowly while it waits for an answer", async () => {
    const { page, asked } = await under({ state: [checking(10), checking(60), ready()] });
    expect(page.getRestore()).toEqual({ step: "checking", at: { done: 10, total: 100 }, waiting: false, answering: false, unheard: false });
    await pass(1000);
    expect(page.getRestore()).toMatchObject({ step: "checking", at: { done: 60 } });
    await pass(1000);
    expect(page.getRestore()).toEqual({ step: "ready", preview, waiting: false, answering: false, unheard: false });
    const before = asked.length;
    await pass(9999);
    expect(asked).toHaveLength(before);
    await pass(1);
    expect(asked).toHaveLength(before + 1);
  });

  test("is asked after only while somebody looks", async () => {
    const { page, close, asked } = await under({ state: [checking()] });
    await pass(1000);
    close();
    const before = asked.length;
    await pass(60_000);
    expect(asked).toHaveLength(before);
    expect(page.getRestore()).toMatchObject({ step: "checking" });
  });

  test("is not asked after by a page out of sight, and is at once when it comes back", async () => {
    const sight = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("document", sight);
    const { page, asked, answers } = await under({ state: [checking()] });
    sight.visibilityState = "hidden";
    sight.dispatchEvent(new Event("visibilitychange"));
    await pass(5000);
    const before = asked.length;
    await pass(60_000);
    expect(asked).toHaveLength(before);
    // Its end is not taken for shown meanwhile.
    expect(storage.getItem(KEY)).toBe("i1");
    answers.state = [at("done", { done: imported })];
    sight.visibilityState = "visible";
    sight.dispatchEvent(new Event("visibilitychange"));
    await pass();
    expect(page.getRestore()).toEqual({ step: "done", done: imported });
  });

  test("confirmed, is written, then done, and forgotten by the device", async () => {
    const { page, source, asked } = await under({ state: [ready(), at("writing"), at("done", { done: imported })] });
    expect(storage.getItem(KEY)).toBe("i1");
    void page.answerRestore(source, true);
    expect(page.getRestore()).toMatchObject({ step: "ready", answering: true });
    void page.answerRestore(source, true);
    await pass();
    expect(asked.filter((one) => one.startsWith("confirm"))).toEqual(["confirm i1"]);
    expect(page.getRestore()).toEqual({ step: "writing", waiting: false });
    await pass(1000);
    expect(page.getRestore()).toEqual({ step: "done", done: imported });
    expect(storage.getItem(KEY)).toBeNull();
  });

  test("an answer to a question asked before the yes is not heard after it", async () => {
    let late: (state: ImportState) => void = () => {};
    let heard: (state: ImportState) => void = () => {};
    const { page, source } = await under({
      state: [ready(), () => new Promise<ImportState>((resolve) => (late = resolve)), at("writing")],
      confirm: [() => new Promise<ImportState>((resolve) => (heard = resolve))],
    });
    await pass(10_000);
    void page.answerRestore(source, true);
    late(ready());
    await pass();
    expect(page.getRestore(), "a second yes could be given").toMatchObject({ step: "ready", answering: true });
    heard(at("writing"));
    await pass();
    expect(page.getRestore()).toEqual({ step: "writing", waiting: false });
  });

  test("refused, is given up", async () => {
    const { page, source, asked } = await under({ state: [ready()] });
    page.stopRestore(source);
    await pass();
    expect(asked.at(-1)).toBe("cancel i1");
    expect(page.getRestore()).toEqual({ step: "cancelled" });
    expect(storage.getItem(KEY)).toBeNull();
    await pass(60_000);
    expect(asked.at(-1)).toBe("cancel i1");
  });

  // With no yes to wait for, it would keep the place of the next until it expired, and be said to have waited.
  test("one that brings nothing is given up at once, and what it was stays shown until it is closed", async () => {
    const { page, source, asked, within } = await under({ state: [at("ready", { preview: nothing })] });
    expect(page.getRestore()).toEqual({ step: "nothing", preview: nothing });
    expect(asked.at(-1)).toBe("cancel i1");
    expect(within.cancel).toBe(10_000);
    expect(storage.getItem(KEY)).toBeNull();
    const before = asked.length;
    await pass(60 * 60_000);
    expect(asked, "nothing is left to ask about").toHaveLength(before);
    expect(page.getRestore()).toEqual({ step: "nothing", preview: nothing });
    page.closeRestore();
    expect(page.getRestore()).toEqual({ step: "start" });
    void source;
  });

  test.each([
    ["a copy", { conversations: { ...fates, copies: 1 } }], ["a way to play", { ways: { ...fates, new: 1 } }],
    ["a setting", { settings_taken: { global_instructions: 1 } }],
  ] as [string, Partial<ImportPreview>][])("one that brings %s alone waits for a yes", async (_name, brings) => {
    const { page } = await under({ state: [at("ready", { preview: { ...nothing, ...brings } })] });
    expect(page.getRestore().step).toBe("ready");
  });

  test("the next files wait until one that brought nothing is given up, whatever becomes of that", async () => {
    let free: (error?: Error) => void = () => {};
    const { page, source, asked } = await under({
      state: [at("ready", { preview: nothing })], cancel: [() => new Promise<void>((_resolve, reject) => (free = () => reject(unanswered())))],
    });
    page.sendRestore(source, files, {});
    await pass(1000);
    expect(asked.at(-1)).toBe("cancel i1");
    free();
    await pass();
    expect(asked.slice(-2)).toEqual(["place 8", "send"]);
  });

  test("only what brings nothing is closed", async () => {
    const { page } = await under({ state: [ready()] });
    page.closeRestore();
    expect(page.getRestore().step).toBe("ready");
  });

  /** Every state shown from now on. */
  const shownBy = (page: Page) => {
    const shown: string[] = [];
    leave.push(page.subscribeRestore(() => {
      const now = page.getRestore();
      shown.push(`${now.step}${"unheard" in now && now.unheard ? " unheard" : ""}`);
    }));
    return shown;
  };

  // Lost on its way back, the answer says nothing of the yes: the import may be done.
  test.each([["no answer", unanswered], ["a proxy's answer", proxy]])("a yes that meets %s holds its buttons, and is looked for on the server: heard, the import goes on", async (_name, lost) => {
    let say: (state: ImportState) => void = () => {};
    const { page, source } = await under({
      state: [ready(), () => new Promise<ImportState>((resolve) => (say = resolve)), at("done", { done: imported })], confirm: [lost()],
    });
    const shown = shownBy(page);
    void page.answerRestore(source, true);
    await pass();
    expect(page.getRestore()).toEqual({ step: "ready", preview, waiting: false, answering: true, unheard: false });
    say(at("writing"));
    await pass();
    expect(page.getRestore()).toEqual({ step: "writing", waiting: false });
    await pass(1000);
    expect(page.getRestore()).toEqual({ step: "done", done: imported });
    expect(shown.filter((step) => step.includes("unheard"))).toEqual([]);
  });

  test("not heard, the page says so once the server has, and asks for it again", async () => {
    const { page, source, answers } = await under({ state: [ready()], confirm: [unanswered(), at("writing")] });
    answers.state = [unanswered(), ready()];
    void page.answerRestore(source, true);
    await pass();
    expect(page.getRestore()).toEqual({ step: "ready", preview, waiting: true, answering: true, unheard: false });
    await pass(2000);
    expect(page.getRestore()).toEqual({ step: "ready", preview, waiting: false, answering: false, unheard: true });
    answers.state = [at("writing")];
    void page.answerRestore(source, true);
    await pass();
    expect(page.getRestore()).toMatchObject({ step: "writing" });
  });

  test("a yes that reaches the server after it was asked is heard at the next question", async () => {
    const { page, source } = await under({ state: [ready(), ready(), at("writing")], confirm: [unanswered()] });
    void page.answerRestore(source, true);
    await pass();
    expect(page.getRestore()).toMatchObject({ step: "ready", unheard: true });
    await pass(10_000);
    expect(page.getRestore()).toEqual({ step: "writing", waiting: false });
  });

  test("a yes refused to a session that ended was not heard, and is asked for again once it is open", async () => {
    const { page, close, source } = await under({ state: [ready(), locked(), ready()], confirm: [locked()] });
    void page.answerRestore(source, true);
    await pass();
    close();
    opened(page, source);
    await pass();
    expect(page.getRestore()).toMatchObject({ step: "ready", answering: false, unheard: true });
  });

  // It was heard, and refused: something else has had its way with the import, which the next word tells.
  test("a yes that Evermind refuses is not said to be unheard", async () => {
    const { page, source } = await under({ state: [ready()], confirm: [new DataError("Moved on.", { kind: "import_moved_on", status: 409 })] });
    void page.answerRestore(source, true);
    await pass();
    expect(page.getRestore()).toEqual({ step: "ready", preview, waiting: false, answering: false, unheard: false });
  });

  test("a no whose answer is lost is looked for too, and is not said to be unheard when it was heard", async () => {
    const { page, source } = await under({ state: [ready(), at("cancelled")], cancel: [unanswered()] });
    const shown = shownBy(page);
    page.stopRestore(source);
    await pass();
    expect(page.getRestore()).toEqual({ step: "cancelled" });
    expect(shown.filter((step) => step.includes("unheard"))).toEqual([]);
  });

  test.each([["yes", true, "confirm"], ["no", false, "cancel"]] as const)("a %s is given up on in its time", async (_name, yes, asked) => {
    const { page, source, within } = await under({ state: [ready()] });
    void page.answerRestore(source, yes);
    await pass();
    expect(within[asked]).toBe(10_000);
  });

  test("a stop that was not heard is said while it is checked, until it goes on", async () => {
    const { page, source } = await under({ state: [checking(), checking(), checking(), ready()], cancel: [proxy()] });
    page.stopRestore(source);
    await pass();
    expect(page.getRestore()).toMatchObject({ step: "checking", unheard: true, waiting: false });
    await pass(1000);
    expect(page.getRestore()).toMatchObject({ step: "checking", unheard: true });
    await pass(1000);
    expect(page.getRestore()).toMatchObject({ step: "ready", unheard: false });
    await pass(10_000);
    expect(page.getRestore(), "said of the stop alone").toMatchObject({ step: "ready", unheard: false });
  });

  test("a yes lost with its import is not said of the next one", async () => {
    const { page, source, sent, answers } = await under({ state: [ready(), missing()], confirm: [unanswered()] });
    void page.answerRestore(source, true);
    await pass();
    expect(page.getRestore()).toEqual({ step: "gone" });
    answers.state = [checking()];
    page.sendRestore(source, files, {});
    await pass();
    sent[1].give("i2");
    await pass();
    expect(page.getRestore()).toMatchObject({ step: "checking", unheard: false });
  });

  test.each([
    ["a yes", true, new DataError("Moved on.", { kind: "import_moved_on", status: 409 })],
    ["a no", false, new DataError("Moved on.", { kind: "import_moved_on", status: 409 })],
    ["a yes", true, missing()],
  ])("%s that comes too late shows where the import is by now", async (_name, yes, error) => {
    const { page, source } = await under({ state: [ready(), at("done", { done: imported })], confirm: [error], cancel: [error] });
    void page.answerRestore(source, yes);
    await pass();
    expect(page.getRestore()).toEqual({ step: "done", done: imported });
  });

  test("that fails says why, with the names of the files it was made of", async () => {
    const { page } = await under({ state: [at("failed", { error: { error: "Damaged.", kind: "import_damaged", params: { file: 2, name: "Vane" } } })] });
    expect(page.getRestore()).toMatchObject({
      step: "failed", error: { message: "Damaged.", kind: "import_damaged", params: { file: 2, name: "Vane" } }, files: named,
    });
    expect(storage.getItem(KEY)).toBeNull();
  });

  // The server's next start settles it: a page loaded again then says which.
  test("that nothing can say was written is kept by the device, and found again", async () => {
    const unsure = at("failed", { error: { error: "Unsure.", kind: "import_unsure" } });
    const { page, source, asked } = await under({ state: [unsure] });
    expect(page.getRestore()).toMatchObject({ step: "failed", error: { kind: "import_unsure" } });
    expect(storage.getItem(KEY)).toBe("i1");
    const before = asked.length;
    await pass(60_000);
    expect(asked).toHaveLength(before);
    const later = await found({ state: [missing()], done: [[imported]] });
    await pass();
    expect(later.page.getRestore()).toEqual({ step: "done", done: imported });
    expect(storage.getItem(KEY)).toBeNull();
    // This page still takes other files.
    page.sendRestore(source, files, {});
    await pass();
    expect(page.getRestore().step).toBe("sending");
  });

  test("and other files refused since do not make the device forget it", async () => {
    const unsure = at("failed", { error: { error: "Unsure.", kind: "import_unsure" } });
    const { page, source, answers } = await under({ state: [unsure] });
    answers.place = [unanswered()];
    page.sendRestore(source, files, {});
    await pass();
    expect(page.getRestore()).toMatchObject({ step: "failed", error: { kind: "network" } });
    expect(storage.getItem(KEY)).toBe("i1");
  });

  test("that gives no answer is asked after again, whatever stands in front of it says, and the page says that it waits", async () => {
    const { page } = await under({ state: [checking(40), unanswered(), proxy(), checking(50)] });
    await pass(1000);
    expect(page.getRestore()).toMatchObject({ step: "checking", at: { done: 40 }, waiting: true });
    await pass(2000);
    expect(page.getRestore()).toMatchObject({ step: "checking", at: { done: 40 }, waiting: true });
    await pass(4000);
    expect(page.getRestore()).toMatchObject({ step: "checking", at: { done: 50 }, waiting: false });
  });

  test("a session that ends stops the asking, and it goes on once the page is open again", async () => {
    const { page, close, asked, source } = await under({ state: [checking(), locked(), checking(70)] });
    await pass(1000);
    const before = asked.length;
    await pass(60_000);
    expect(asked).toHaveLength(before);
    close();
    opened(page, source);
    await pass();
    expect(page.getRestore()).toMatchObject({ step: "checking", at: { done: 70 } });
  });

  test("the files of another can be sent once it has ended", async () => {
    const { page, source, asked } = await under({ state: [at("cancelled")] });
    expect(page.getRestore()).toEqual({ step: "cancelled" });
    page.sendRestore(source, files, {});
    await pass();
    expect(asked.slice(-2)).toEqual(["place 8", "send"]);
  });
});

describe("an import found again", () => {
  test("by a page loaded again is shown where it is", async () => {
    const { page, asked } = await found({ state: [ready()] });
    expect(page.getRestore()).toEqual({ step: "finding", waiting: false });
    await pass();
    expect(page.getRestore()).toMatchObject({ step: "ready", preview });
    expect(asked).toEqual(["state i1"]);
  });

  test("one the server no longer knows was done when it is in the list", async () => {
    const { page } = await found({ state: [missing()], done: [[{ ...imported, id: "other" }, imported]] });
    await pass();
    expect(page.getRestore()).toEqual({ step: "done", done: imported });
    expect(storage.getItem(KEY)).toBeNull();
  });

  test("and did not happen when it is not", async () => {
    const { page, asked } = await found({ state: [missing()], done: [[{ ...imported, id: "other" }]] });
    await pass();
    expect(page.getRestore()).toEqual({ step: "gone" });
    expect(storage.getItem(KEY)).toBeNull();
    await pass(60_000);
    expect(asked).toEqual(["state i1", "done"]);
  });

  test("nothing is concluded from a list that does not come", async () => {
    const { page } = await found({ state: [missing()], done: [unanswered(), [imported]] });
    await pass();
    expect(page.getRestore()).toEqual({ step: "finding", waiting: true });
    await pass(2000);
    expect(page.getRestore()).toEqual({ step: "done", done: imported });
  });

  test("a page loaded again while its files were on their way says that they did not arrive", async () => {
    const before = await sending();
    before.sent[0].tell(4, 8);
    expect(storage.getItem(KEY)).not.toBeNull();
    const { page, asked } = await found({}, storage.getItem(KEY)!);
    await pass();
    expect(asked).toEqual(["place 0"]);
    expect(page.getRestore()).toMatchObject({ step: "failed", error: { kind: "import_not_received" }, files: [] });
    expect(storage.getItem(KEY)).toBeNull();
  });

  test("or follows them when they did", async () => {
    await sending();
    const { page } = await found({ place: [running("i1")], state: [{ ...ours(), read: 2 }] }, storage.getItem(KEY)!);
    await pass();
    expect(page.getRestore()).toMatchObject({ step: "checking", at: { done: 2 } });
    expect(storage.getItem(KEY)).toBe("i1");
  });

  test("and not those of another device that has taken their place", async () => {
    await sending();
    const { page } = await found({ place: [running("i2")], state: [theirs()] }, storage.getItem(KEY)!);
    await pass();
    expect(page.getRestore()).toMatchObject({ step: "failed", error: { kind: "import_not_received" }, files: [] });
    expect(storage.getItem(KEY)).toBeNull();
  });

  test.each(["sending", "sending:", "sending:many", "sending:8:9", "sending:-8"])("with a size the device did not keep, or that cannot be read (%s), the one there is followed", async (kept) => {
    const { page, asked } = await found({ place: [running("i2")], state: [theirs()] }, kept);
    await pass();
    expect(asked[0]).toBe("place 0");
    expect(page.getRestore()).toMatchObject({ step: "checking", at: { total: 7 } });
  });

  // Those of another tab: this one knows nothing of them, and takes nothing from it.
  test("and leaves files that are still coming to whoever sends them", async () => {
    await sending();
    const kept = storage.getItem(KEY)!;
    const { page } = await found({ place: [running()] }, kept);
    await pass();
    expect(page.getRestore()).toEqual({ step: "start" });
    expect(storage.getItem(KEY)).toBe(kept);
  });

  test("that another tab began is shown at the start, and not by the names of the files of this one", async () => {
    const { page, close, source, answers } = await under({ state: [at("ready", { preview: nothing })] });
    page.closeRestore();
    close();
    storage.setItem(KEY, "i2");
    answers.state = [at("failed", { error: { error: "No export.", kind: "import_not_evermind", params: { file: 2 } } })];
    opened(page, source);
    await pass();
    expect(page.getRestore()).toMatchObject({ step: "failed", files: [] });
  });

  test("that another tab began does not take the place of what this one still shows", async () => {
    const { page, close, source, asked } = await under({ state: [at("done", { done: imported })] });
    close();
    storage.setItem(KEY, "i2");
    const before = asked.length;
    opened(page, source);
    await pass(60_000);
    expect(page.getRestore()).toEqual({ step: "done", done: imported });
    expect(asked).toHaveLength(before);
  });

  // Two tabs of one browser share what it keeps: the other's import would be lost to it, loaded again.
  test("that another tab follows is still remembered when the files of this one are refused", async () => {
    const page = await load();
    const { source } = server({ place: [running("i2")] });
    opened(page, source);
    storage.setItem(KEY, "i2");
    page.sendRestore(source, files, {});
    await pass();
    expect(page.getRestore()).toMatchObject({ step: "failed", error: { kind: "import_running" } });
    expect(storage.getItem(KEY)).toBe("i2");
  });

  test.each(["sending", "sending:8", "sending:many"])("files that did not arrive are no longer remembered (%s)", async (kept) => {
    await found({}, kept);
    await pass();
    expect(storage.getItem(KEY)).toBeNull();
  });

  test("with nothing remembered, nothing is asked", async () => {
    const page = await load();
    const { source, asked } = server();
    opened(page, source);
    await pass(60_000);
    expect(asked).toEqual([]);
    expect(page.getRestore()).toEqual({ step: "start" });
  });
});
