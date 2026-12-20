import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { data, onLocked } from "@/data";
import { SILENCE_MS } from "./sendForm";

const restore = data.restore!;

/** The browser's XMLHttpRequest, its answer given by the test. As the browser's own, it tells of an
 *  abort by its "abort" alone, and of an answer that does not come by its "error". */
class FakeRequest extends EventTarget {
  static made: FakeRequest[] = [];
  upload = new EventTarget();
  opened: string[] = [];
  body: FormData | null = null;
  aborted = false;
  status = 0;
  responseText = "";
  headers: Record<string, string> = {};
  constructor() {
    super();
    FakeRequest.made.push(this);
  }
  open(method: string, url: string) { this.opened = [method, url]; }
  send(body: FormData) { this.body = body; }
  getResponseHeader(name: string) { return this.headers[name] ?? null; }
  abort() {
    this.aborted = true;
    this.dispatchEvent(new Event("abort"));
  }
  sent(loaded: number, total: number) {
    this.upload.dispatchEvent(Object.assign(new Event("progress"), { loaded, total, lengthComputable: true }));
  }
  answers(status: number, body: unknown, headers: Record<string, string> = {}) {
    Object.assign(this, { status, headers, responseText: typeof body === "string" ? body : JSON.stringify(body) });
    this.dispatchEvent(new Event("load"));
  }
  drops() { this.dispatchEvent(new Event("error")); }
}

beforeEach(() => {
  FakeRequest.made = [];
  vi.stubGlobal("XMLHttpRequest", FakeRequest);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const parts = [new File(["one"], "1.evermind"), new File(["three"], "3.evermind")];

/** Files on their way, and how it ends. */
function sending(signal = new AbortController().signal) {
  const told: [number, number][] = [];
  const end = restore.send(parts, { balanced: "Équilibré (Anna)" }, (sent, total) => void told.push([sent, total]), signal)
    .then((id) => id, (error: unknown) => error);
  return { request: FakeRequest.made[0], told, end };
}

describe("the files of an import on their way", () => {
  test("go in one form, in the order they were chosen, with the names of the ways, to an address of the page's own", async () => {
    const { request, end } = sending();
    // No slash first: an Evermind served under a prefix is asked under it.
    expect(request.opened).toEqual(["POST", "api/imports"]);
    expect((request.body!.getAll("files") as File[]).map(({ name }) => name)).toEqual(["1.evermind", "3.evermind"]);
    expect(JSON.parse(request.body!.get("labels") as string)).toEqual({ balanced: "Équilibré (Anna)" });
    request.answers(202, { id: "i1" });
    expect(await end).toEqual({ id: "i1" });
  });

  test("tell how much of them is sent", async () => {
    const { request, told } = sending();
    request.sent(3, 12);
    request.sent(12, 12);
    expect(told).toEqual([[3, 12], [12, 12]]);
  });

  test("refused, are refused as any request is: the kind, and the numbers its sentence is made of", async () => {
    const { request, end } = sending();
    request.answers(400, { error: "No room.", kind: "import_no_room", params: { to_free: 1200, where: "C:/secret" } });
    const refusal = await end;
    expect(refusal).toMatchObject({ name: "DataError", kind: "import_no_room", status: 400 });
    expect((refusal as { params: unknown }).params).toEqual({ to_free: 1200 });
  });

  test("asked for too fast, say how long to wait", async () => {
    const { request, end } = sending();
    request.answers(429, { error: "Slow down.", kind: "rate_limited" }, { "Retry-After": "90" });
    expect(await end).toMatchObject({ kind: "rate_limited", retryAfter: 90 });
  });

  test("of a session that has ended tell whoever waits for it, as any request does", async () => {
    const handler = vi.fn();
    onLocked(handler);
    const { request, end } = sending();
    request.answers(401, { error: "Locked.", kind: "locked" });
    expect(await end).toMatchObject({ kind: "locked" });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  test("that meet a proxy's page are an HTTP error", async () => {
    const { request, end } = sending();
    request.answers(413, "<html>Too large</html>");
    expect(await end).toMatchObject({ kind: "http_error", status: 413 });
  });

  test("with no answer are a network error, offline when the browser knows it", async () => {
    const first = sending();
    first.request.drops();
    expect(await first.end).toMatchObject({ name: "DataError", kind: "network" });
    vi.stubGlobal("navigator", { onLine: false });
    FakeRequest.made = [];
    const second = sending();
    second.request.drops();
    expect(await second.end).toMatchObject({ kind: "offline" });
  });

  test("given up on, stop, and reject as a fetch given up on does", async () => {
    const asker = new AbortController();
    const { request, end } = sending(asker.signal);
    asker.abort();
    expect(request.aborted).toBe(true);
    expect(await end).toBe(asker.signal.reason);
    expect(await end).toHaveProperty("name", "AbortError");
  });

  test("given up on before they leave, do not leave", async () => {
    const reason = new Error("changed my mind");
    const { request, end } = sending(AbortSignal.abort(reason));
    expect(request?.body ?? null).toBeNull();
    expect(await end).toBe(reason);
  });

  // Nothing tells the browser of a network that stopped answering: the bar would stay where it is.
  test("that stop for longer than the server waits for them are given up on, as with no answer", async () => {
    vi.useFakeTimers();
    const { request, end } = sending();
    request.sent(3, 12);
    vi.advanceTimersByTime(SILENCE_MS - 1);
    request.sent(6, 12);
    vi.advanceTimersByTime(SILENCE_MS - 1);
    expect(request.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(request.aborted).toBe(true);
    expect(await end).toMatchObject({ name: "DataError", kind: "network" });
    expect(vi.getTimerCount()).toBe(0);
  });

  test("that never start to go are given up on too", async () => {
    vi.useFakeTimers();
    const { request, end } = sending();
    vi.advanceTimersByTime(SILENCE_MS - 1);
    expect(request.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(request.aborted).toBe(true);
    expect(await end).toMatchObject({ kind: "network" });
  });

  test("once answered, leave no clock running", async () => {
    vi.useFakeTimers();
    const { request, end } = sending();
    request.answers(202, { id: "i1" });
    await end;
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("an import on the server", () => {
  let calls: { url: string; init: RequestInit }[];
  let replies: Response[];
  beforeEach(() => {
    calls = [];
    replies = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      calls.push({ url, init });
      return replies.shift() ?? new Response(null, { status: 204 });
    });
  });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  test("is asked after, told yes or no, and listed, each at its own address and past any cache", async () => {
    replies.push(new Response(null, { status: 204 }), json({ id: "i/1" }), json({ id: "i/1" }, 202), new Response(null, { status: 204 }), json([]));
    await restore.place(1200);
    await restore.state("i/1");
    await restore.confirm("i/1");
    await restore.cancel("i/1");
    await restore.done();
    expect(calls.map(({ url, init }) => [init.method ?? "GET", url, init.cache])).toEqual([
      ["GET", "api/imports/place?size=1200", "no-store"],
      ["GET", "api/imports/i%2F1", "no-store"],
      ["POST", "api/imports/i%2F1/confirm", undefined],
      ["DELETE", "api/imports/i%2F1", undefined],
      ["GET", "api/imports", "no-store"],
    ]);
  });

  test("a yes and a no that get no answer are given up on in their time", async () => {
    vi.stubGlobal("fetch", (_url: string, init: RequestInit = {}) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    }));
    for (const asked of [restore.confirm("i1", { within: 20 }), restore.cancel("i1", { within: 20 })]) {
      expect(await asked.catch((e) => e)).toMatchObject({ kind: "network" });
    }
  });

  test("the one in the way is named apart from what a sentence is made of, and only where one is meant", async () => {
    const refused = (kind: string, params: unknown) => {
      replies.push(json({ error: "No.", kind, params }, 409));
      return restore.place(1).catch((e) => e);
    };
    expect(await refused("import_running", { id: "i1" })).toMatchObject({ kind: "import_running", id: "i1", params: undefined });
    expect(await refused("import_running", { id: { odd: 1 } })).toMatchObject({ id: undefined, params: undefined });
    expect(await refused("import_running", undefined)).toMatchObject({ id: undefined, params: undefined });
    expect(await refused("text_too_long", { id: "i1", limit: 3 })).toMatchObject({ id: undefined, params: { limit: 3 } });
  });
});
