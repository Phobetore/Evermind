import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { data, DataError, onLocked } from "@/data";
import type { TurnEvent } from "@/types";
import { zoneOfDevice } from "./zone";

let calls: { url: string; init: RequestInit }[];
let replies: (Response | Error)[];

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

/** A body that arrives in the given pieces, to put chunk boundaries where the test wants them. */
function chunked(...pieces: (string | Uint8Array)[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    start(controller) {
      for (const piece of pieces) controller.enqueue(typeof piece === "string" ? encoder.encode(piece) : piece);
      controller.close();
    },
  }));
}

beforeEach(() => {
  calls = [];
  replies = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    const next = replies.shift() ?? json({});
    if (next instanceof Error) throw next;
    return next;
  });
});
afterEach(() => vi.unstubAllGlobals());

const failureOf = () => data.settings.get().catch((e) => e);

describe("the contract", () => {
  test("offers what the contract names, and nothing else", () => {
    expect(Object.keys(data).sort()).toEqual([
      "access", "characters", "connections", "conversations", "device", "edition", "file", "library",
      "memories", "messages", "patience", "personas", "remoteImages", "restore", "settings", "spending", "turns", "updates", "ways",
    ]);
  });
});

describe("what is sent", () => {
  test("an address is relative, its segments are encoded, and its query is there only when set", async () => {
    replies.push(json({}), json([]), json([]));
    await data.characters.get("a/b?c");
    await data.conversations.list({ character_id: "c1" });
    await data.conversations.list();
    expect(calls.map((c) => c.url)).toEqual([
      "api/characters/a%2Fb%3Fc", "api/conversations?character_id=c1", "api/conversations",
    ]);
    expect(data.library.avatarUrl("a b.png")).toBe("api/library/a%20b.png/avatar");
  });

  test("JSON says so, and an upload leaves its type to the browser", async () => {
    await data.settings.update({ auto_memory: false });
    expect(new Headers(calls[0].init.headers).get("Content-Type")).toBe("application/json");
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ auto_memory: false });

    await data.personas.uploadAvatar("p1", new File(["x"], "face.png"));
    expect((calls[1].init.body as FormData).get("file")).toBeInstanceOf(File);
    expect(new Headers(calls[1].init.headers).has("Content-Type")).toBe(false);
  });

  test("removing a message removes it and everything after it", async () => {
    replies.push(new Response(null, { status: 204 }));
    await data.messages.removeFrom("m1");
    expect(calls[0]).toMatchObject({ url: "api/messages/m1", init: { method: "DELETE" } });
  });

  test("a fact forgotten is listed apart and given back", async () => {
    replies.push(new Response(null, { status: 204 }), json([]), json({ id: "f1" }));
    await data.memories.remove("f1");
    await data.memories.forgotten?.("v 1");
    expect(await data.memories.restore?.("f1")).toEqual({ id: "f1" });
    expect(calls.map((c) => [c.init.method ?? "GET", c.url])).toEqual([
      ["DELETE", "api/memories/f1"],
      ["GET", "api/conversations/v%201/memories?forgotten=1"],
      ["POST", "api/memories/f1/restore"],
    ]);
  });

  test("following a turn reads its stream with the signal it was given", async () => {
    const { signal } = new AbortController();
    replies.push(chunked());
    await data.turns.follow("v1", () => {}, signal);
    expect(calls[0].url).toBe("api/conversations/v1/turn/stream");
    expect(calls[0].init.signal).toBe(signal);
  });

  test("the turn's state and the conversation are asked past any cache, where a request left hanging would hold them", async () => {
    await data.turns.state("v1");
    await data.conversations.get("v1");
    await data.conversations.withoutMessages("v1");
    expect(calls.map((c) => [c.url, c.init.cache])).toEqual([
      ["api/conversations/v1/turn", "no-store"], ["api/conversations/v1", "no-store"],
      ["api/conversations/v1?messages=false", "no-store"],
    ]);
  });

  test("the conversations are searched past any cache, the words encoded, under the signal given", async () => {
    const { signal } = new AbortController();
    replies.push(json([{ id: "v1", position: 3, excerpt: "a key & a door" }]));
    await expect(data.conversations.search("key & door?", { signal })).resolves.toEqual([
      { id: "v1", position: 3, excerpt: "a key & a door" },
    ]);
    expect(calls[0].url).toBe("api/conversations/search?q=key%20%26%20door%3F");
    expect(calls[0].init.cache).toBe("no-store");
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
  });

  test("the card assistant starts a job under the id the page drew, asks how it stands past any cache, and stops it", async () => {
    replies.push(json({ id: "j1" }, 202), json({ id: "j1", running: true }), json({ id: "j1", running: false }));
    const input = { prompt: "A tired lighthouse keeper", kind: "character" as const, existing: {}, model_id: null, client_id: "c1" };
    await expect(data.characters.assist.start(input)).resolves.toEqual({ id: "j1" });
    await data.characters.assist.state("j/1");
    await data.characters.assist.stop("j1");
    expect(calls.map((c) => [c.url, c.init.method ?? "GET", c.init.cache])).toEqual([
      ["api/characters/assist", "POST", undefined],
      ["api/characters/assist/j%2F1", "GET", "no-store"],
      ["api/characters/assist/j1", "DELETE", undefined],
    ]);
    expect(JSON.parse(calls[0].init.body as string)).toEqual(input);
  });

  test("services and their AIs are each read and written at their own address", async () => {
    replies.push(...Array.from({ length: 9 }, () => json({})));
    replies.splice(2, 1, new Response(null, { status: 204 }));
    replies.splice(6, 1, new Response(null, { status: 204 }));
    const sources = data.connections!;
    await sources.services.list();
    await sources.services.update("s/1", { name: "Home" });
    await sources.services.remove("s1");
    await sources.models.list();
    await sources.models.create({ service: { id: "s1" }, models: [{ model: "a/b" }] });
    await sources.models.update("m/1", { is_default: true });
    await sources.models.remove("m1");
    await sources.models.refresh("m1");
    await sources.models.benchmark("m1");
    expect(calls.map((c) => [c.url, c.init.method ?? "GET"])).toEqual([
      ["api/connections", "GET"],
      ["api/connections/s%2F1", "PUT"],
      ["api/connections/s1", "DELETE"],
      ["api/models", "GET"],
      ["api/models", "POST"],
      ["api/models/m%2F1", "PUT"],
      ["api/models/m1", "DELETE"],
      ["api/models/m1/refresh", "POST"],
      ["api/models/m1/benchmark", "POST"],
    ]);
    expect(JSON.parse(calls[4].init.body as string)).toEqual({ service: { id: "s1" }, models: [{ model: "a/b" }] });
    expect(JSON.parse(calls[7].init.body as string)).toEqual({ fresh: false });
  });

  test("the ways of playing are each read and written at their own address", async () => {
    await data.ways.list();
    await data.ways.update("w/1", { history_limit: 40, name: "Long nights" });
    await data.ways.copy("balanced", "Mine too");
    await data.ways.remove("w1");
    await data.ways.reset("light");
    await data.ways.setDefault("immersive");
    expect(calls.map((c) => [c.url, c.init.method ?? "GET"])).toEqual([
      ["api/ways", "GET"],
      ["api/ways/w%2F1", "PUT"],
      ["api/ways", "POST"],
      ["api/ways/w1", "DELETE"],
      ["api/ways/light/reset", "POST"],
      ["api/ways/default", "PUT"],
    ]);
    expect(JSON.parse(calls[1].init.body as string)).toEqual({ history_limit: 40, name: "Long nights" });
    expect(JSON.parse(calls[2].init.body as string)).toEqual({ from: "balanced", name: "Mine too" });
    expect(JSON.parse(calls[5].init.body as string)).toEqual({ id: "immersive" });
  });

  test("a conversation's outlook is asked past any cache, whole or for its current pair alone", async () => {
    await data.conversations.outlook("v/1");
    await data.conversations.outlook("v1", { only: "current" });
    expect(calls.map((c) => [c.url, c.init.cache])).toEqual([
      ["api/conversations/v%2F1/outlook", "no-store"],
      ["api/conversations/v1/outlook?only=current", "no-store"],
    ]);
  });

  test("spending is asked in the device's days, past any cache, each at its own address", async () => {
    const { tz, tzo } = zoneOfDevice();
    const zone = `tz=${encodeURIComponent(tz)}&tzo=${tzo}`;
    const csv = new Response("id\n", {
      headers: { "Content-Disposition": 'attachment; filename="evermind-spending-2026-11-26.csv"' },
    });
    replies.push(json({}), json({}), json({}), csv, json({}), json({}), json({}));
    const spending = data.spending!;
    await spending.summary({ from: "2026-11-01", to: "2026-11-26", model: "m/1" });
    await spending.detail({ cut: "card", key: "", to: "2026-11-26" });
    await spending.total({ conversation: "v1", days: "all" });
    const file = await spending.exportCsv({});
    await spending.clear({ before: "2026-11-01", dryRun: true });
    await spending.clear({ dryRun: false });
    await spending.forget("card", "c/1");
    expect(calls.map((c) => [c.url, c.init.method ?? "GET", c.init.cache])).toEqual([
      [`api/spending?from=2026-11-01&to=2026-11-26&model=m%2F1&${zone}`, "GET", "no-store"],
      [`api/spending/detail?cut=card&key=&to=2026-11-26&${zone}`, "GET", "no-store"],
      [`api/spending/total?conversation=v1&days=all&${zone}`, "GET", "no-store"],
      [`api/spending/export.csv?${zone}`, "GET", undefined],
      [`api/spending?before=2026-11-01&dry_run=1&${zone}`, "DELETE", undefined],
      [`api/spending?${zone}`, "DELETE", undefined],
      ["api/spending/forget", "POST", undefined],
    ]);
    expect(file.filename).toBe("evermind-spending-2026-11-26.csv");
    expect(await file.blob.text()).toBe("id\n");
    expect(JSON.parse(calls[6].init.body as string)).toEqual({ cut: "card", key: "c/1" });
  });

  test("a device that names no zone sends its offset alone, which the server reads", async () => {
    // The server refuses an empty zone name ("tz=" is 422), so no name means no tz at all.
    const options = Intl.DateTimeFormat.prototype.resolvedOptions;
    const unnamed = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions")
      .mockImplementation(function (this: Intl.DateTimeFormat) {
        return { ...options.call(this), timeZone: undefined } as unknown as Intl.ResolvedDateTimeFormatOptions;
      });
    try {
      const { tzo } = zoneOfDevice();
      await data.spending!.summary({ to: "2026-11-26" });
      expect(calls.map((c) => c.url)).toEqual([`api/spending?to=2026-11-26&tzo=${tzo}`]);
    } finally {
      unnamed.mockRestore();
    }
  });

  test("an export for a sheet asks for it with its decimal mark, in the device's days", async () => {
    const { tz, tzo } = zoneOfDevice();
    const zone = `tz=${encodeURIComponent(tz)}&tzo=${tzo}`;
    replies.push(new Response("id\r\n"), new Response("id\r\n"));
    await data.spending!.exportCsv({ from: "2026-11-01", to: "2026-11-30" }, { decimal: "comma" });
    await data.spending!.exportCsv({}, { decimal: "point" });
    expect(calls.map((c) => c.url)).toEqual([
      `api/spending/export.csv?from=2026-11-01&to=2026-11-30&sheet=1&decimal=comma&${zone}`,
      `api/spending/export.csv?sheet=1&decimal=point&${zone}`,
    ]);
  });

  test("an export the server names no file for is saved under Evermind's own name", async () => {
    replies.push(new Response("id\n"));
    const file = await data.spending!.exportCsv({});
    expect(file.filename).toBe("evermind-spending.csv");
  });

  test("a deletion that forgets the name says so, and one that keeps it sends nothing more", async () => {
    replies.push(...Array.from({ length: 4 }, () => new Response(null, { status: 204 })));
    await data.conversations.remove("v/1", { forgetName: true });
    await data.conversations.remove("v1");
    await data.characters.remove("c/1", { forgetName: true });
    await data.characters.remove("c1", { forgetName: false });
    expect(calls.map((c) => [c.url, c.init.method])).toEqual([
      ["api/conversations/v%2F1?forget_name=1", "DELETE"],
      ["api/conversations/v1", "DELETE"],
      ["api/characters/c%2F1?forget_name=1", "DELETE"],
      ["api/characters/c1", "DELETE"],
    ]);
  });

  test("a size observed is sent to its ai", async () => {
    await data.connections!.models.observed("m/1", 8_192);
    expect(calls[0]).toMatchObject({ url: "api/models/m%2F1/observed", init: { method: "POST" } });
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ tokens: 8_192 });
  });

  test("a read again past the server's cache says so", async () => {
    await data.connections!.models.refresh("m1", { fresh: true });
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ fresh: true });
  });

  test("a probe sends the service as the page holds it, and the signal it was given", async () => {
    const { signal } = new AbortController();
    const draft = { provider: "openai-compatible" as const, base_url: "http://192.168.1.20:1234/v1" };
    await data.connections!.probe(draft, { fresh: true, asking: { signal } });
    expect(calls[0]).toMatchObject({ url: "api/connections/probe", init: { method: "POST" } });
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ ...draft, fresh: true });
    expect(calls[0].init.signal).toBe(signal);
  });

  test("asks for the card a character was read from", async () => {
    replies.push(json(null), json({ text: "{}", format: "json", other_text: null, read: {}, read_at: "t" }));
    await expect(data.characters.card("c1")).resolves.toBeNull();
    await data.characters.card("c/2");
    expect(calls.map((c) => [c.url, c.init.method ?? "GET"])).toEqual([
      ["api/characters/c1/card", "GET"], ["api/characters/c%2F2/card", "GET"],
    ]);
  });

  test("asks which cards were read from a file of this text, the text in the body", async () => {
    const found = [{ id: "c1", name: "Vane", created_at: "2026-12-01T10:00:00+00:00" }];
    replies.push(json(found));
    await expect(data.characters.sameCard('{"name": "Vane"}')).resolves.toEqual(found);
    expect(calls[0]).toMatchObject({ url: "api/characters/same-card", init: { method: "POST" } });
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ text: '{"name": "Vane"}' });
  });

  test("asks for the light list of cards", async () => {
    await data.characters.tiles();
    expect(calls[0].url).toBe("api/characters?fields=card");
  });

  test("asks for a search, its words encoded", async () => {
    replies.push(json(["c1"]));
    await expect(data.characters.search("a&b")).resolves.toEqual(["c1"]);
    expect(calls[0].url).toBe("api/characters/search?q=a%26b");
    expect(calls[0].init.cache).toBe("no-store");
  });

  test("a search gives up in its own time", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("fetch", (_url: unknown, init: RequestInit = {}) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      }));
      const asked = data.characters.search("elf", { within: 500 }).catch((e) => e);
      await vi.advanceTimersByTimeAsync(500);
      expect(await asked).toMatchObject({ kind: "network" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("sends the two copies of a portrait with the name of the portrait they come from", async () => {
    replies.push(json({ id: "c1" }));
    const sizes = {
      from: "api/media/0123456789abcdef0123456789abcdef.png",
      grid: new Blob(["g"], { type: "image/webp" }),
      backdrop: new Blob(["b"], { type: "image/jpeg" }),
    };
    await data.characters.saveSizes("c/1", sizes);
    expect(calls[0]).toMatchObject({ url: "api/characters/c%2F1/avatar/sizes", init: { method: "POST" } });
    const form = calls[0].init.body as FormData;
    expect([...form.keys()].sort()).toEqual(["backdrop", "grid", "portrait"]);
    expect(form.get("portrait")).toBe("0123456789abcdef0123456789abcdef.png");
    expect((form.get("grid") as File).name).toBe("grid.webp");
    expect((form.get("backdrop") as File).name).toBe("backdrop.jpg");
    expect(new Headers(calls[0].init.headers).has("Content-Type")).toBe(false);
  });

  test("a portrait changed meanwhile is no error", async () => {
    const sizes = { from: "x/a.png", grid: new Blob(["g"]), backdrop: new Blob(["b"]) };
    replies.push(json({ error: "The portrait changed.", kind: "portrait_changed" }, 409), json({ error: "No.", kind: "not_found" }, 404));
    await expect(data.characters.saveSizes("c1", sizes)).resolves.toBeNull();
    await expect(data.characters.saveSizes("c1", sizes)).rejects.toMatchObject({ kind: "not_found" });
  });

  test("a change sent as the page closes asks to outlive it", async () => {
    await data.conversations.update("v1", { backdrop_strength: 0.5 }, { outlivePage: true });
    await data.conversations.update("v1", { backdrop_strength: 0.5 });
    expect(calls[0]).toMatchObject({ url: "api/conversations/v1", init: { method: "PATCH", keepalive: true } });
    expect(calls[1].init.keepalive).toBeUndefined();
    for (const call of calls) {
      expect(JSON.parse(call.init.body as string)).toEqual({ backdrop_strength: 0.5 });
      expect(new Headers(call.init.headers).get("Content-Type")).toBe("application/json");
    }
  });

  test("a file or a copy is given up with its signal", async () => {
    const { signal } = new AbortController();
    replies.push(new Response(new Uint8Array([1]), { headers: { "Content-Type": "image/png" } }), json({ id: "c1" }));
    await data.file("api/media/a.png", { signal });
    await data.characters.saveSizes("c1", { from: "a.png", grid: new Blob(["g"]), backdrop: new Blob(["b"]) }, { signal });
    expect(calls[0].init.signal).toBe(signal);
    expect(calls[1].init.signal).toBe(signal);
  });

  test("an image read back is a file of the type the server gave", async () => {
    replies.push(new Response(new Uint8Array([0xff, 0xd8]), { headers: { "Content-Type": "image/jpeg" } }));
    const file = await data.file("api/media/a.jpg");
    expect([calls[0].url, file.type, file.size]).toEqual(["api/media/a.jpg", "image/jpeg", 2]);
  });
});

describe("what comes back", () => {
  test("204 is nothing", async () => {
    replies.push(new Response(null, { status: 204 }));
    await expect(data.characters.remove("c1")).resolves.toBeUndefined();
  });

  test("a server's error keeps its words and details, and a wait counted in seconds", async () => {
    replies.push(
      json({ error: "Character not found.", kind: "not_found", resource: "character" }, 404, { "Retry-After": "120" }),
      json({ error: "Down" }, 503, { "Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT" }),
    );
    const failure = await failureOf();
    expect(failure).toBeInstanceOf(DataError);
    expect(failure).toMatchObject({
      message: "Character not found.", kind: "not_found", resource: "character", status: 404, retryAfter: 120,
    });
    expect(await failureOf()).toMatchObject({ message: "Down", kind: undefined, status: 503, retryAfter: undefined });
  });

  test("a validation error keeps FastAPI's detail", async () => {
    const detail = [{ loc: ["body", "name"], msg: "Field required" }];
    replies.push(json({ detail }, 422));
    expect(await failureOf()).toMatchObject({ message: JSON.stringify(detail), status: 422, kind: undefined });
  });

  test("a refusal keeps the numbers its sentence is made of, and nothing that is not one", async () => {
    replies.push(
      json({ detail: [], kind: "text_too_long", params: { limit: 200, length: 201, odd: { a: 1 } } }, 422),
      json({ error: "No.", kind: "brief_too_long", params: "nonsense" }, 422),
    );
    const failure = await failureOf();
    expect(failure.kind).toBe("text_too_long");
    // Whole, not a partial match: what is not a number must be gone, not merely beside them.
    expect(failure.params).toEqual({ limit: 200, length: 201 });
    expect((await failureOf()).params).toBeUndefined();
  });

  test("a model server's own word for withholding an answer is kept, as text and short", async () => {
    replies.push(
      json({ error: "Withheld.", kind: "model_withheld", reason: "content_filter" }, 502),
      json({ error: "Withheld.", kind: "model_withheld", reason: { odd: 1 } }, 502),
      json({ error: "Withheld.", kind: "model_withheld", reason: "x".repeat(500) }, 502),
    );
    expect((await failureOf()).reason).toBe("content_filter");
    expect((await failureOf()).reason).toBeUndefined();
    expect((await failureOf()).reason).toHaveLength(60);
  });

  test.each([
    ["HTML from a proxy", new Response("<html>Bad gateway</html>", { status: 502 }), 502],
    ["an empty answer", new Response("", { status: 500 }), 500],
    ["JSON with nothing to say", json({}, 503), 503],
  ])("%s is an HTTP error with its status", async (_name, response, status) => {
    replies.push(response);
    expect(await failureOf()).toMatchObject({ kind: "http_error", status, message: `HTTP ${status}` });
  });

  test("no answer at all is a network error, offline when the browser knows it, and an abort stays an abort", async () => {
    const dropped = new TypeError("Failed to fetch");
    const aborted = new DOMException("Aborted", "AbortError");
    replies.push(dropped, dropped, aborted);
    expect(await failureOf()).toMatchObject({ kind: "network", cause: dropped, status: undefined });
    vi.stubGlobal("navigator", { onLine: false });
    expect(await failureOf()).toMatchObject({ kind: "offline" });
    expect(await failureOf()).toBe(aborted);
  });
});

describe("a session that ended", () => {
  test("a locked answer tells the handler, on a stream too, then rejects", async () => {
    const handler = vi.fn();
    onLocked(handler);
    replies.push(json({ error: "Locked.", kind: "locked" }, 401), json({ error: "Locked.", kind: "locked" }, 401));
    expect(await failureOf()).toMatchObject({ kind: "locked", status: 401 });
    expect(await data.turns.follow("v1", () => {}).catch((e) => e)).toMatchObject({ kind: "locked" });
    expect(handler).toHaveBeenCalledTimes(2);
  });

  test("a wrong password does not", async () => {
    const handler = vi.fn();
    onLocked(handler);
    replies.push(json({ error: "Wrong password.", kind: "wrong_password" }, 401));
    expect(await data.access!.login("nope").catch((e) => e)).toMatchObject({ kind: "wrong_password" });
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("a stream of events", () => {
  async function follow(response: Response) {
    const events: TurnEvent[] = [];
    replies.push(response);
    const failure = await data.turns.follow("v1", (e) => events.push(e)).then(() => undefined, (e) => e);
    return { events, failure };
  }
  const hi = { delta: "Hi" };

  test("an event survives a chunk boundary", async () => {
    const { events } = await follow(chunked('data: {"delta":', '"Hi"}\n\nda', 'ta: {"delta":"Hi"}\n\n'));
    expect(events).toEqual([hi, hi]);
  });

  test("a character cut in two arrives whole", async () => {
    const bytes = new TextEncoder().encode('data: {"delta":"Zoé 紅"}\n\n');
    // Inside "é", which is two bytes, and inside "紅", which is three.
    const cuts = [bytes.indexOf(0xc3) + 1, bytes.indexOf(0xe7) + 1];
    const { events } = await follow(chunked(bytes.slice(0, cuts[0]), bytes.slice(cuts[0], cuts[1]), bytes.slice(cuts[1])));
    expect(events).toEqual([{ delta: "Zoé 紅" }]);
  });

  test("the last event counts without a closing blank line, and garbage is skipped", async () => {
    const { events } = await follow(chunked(': keep-alive\n\ndata: {oops\n\ndata: {"text":"He"}\n\ndata: {"end":true}'));
    expect(events).toEqual([{ text: "He" }, { end: true }]);
  });

  test("a body with nothing in it yields nothing", async () => {
    expect(await follow(new Response(""))).toEqual({ events: [], failure: undefined });
    expect(await follow(new Response(null))).toEqual({ events: [], failure: undefined });
  });

  test("a drop in the middle keeps what arrived and is a network error", async () => {
    const dropped = new TypeError("network error");
    let sent = false;
    const { events, failure } = await follow(new Response(new ReadableStream({
      pull(controller) {
        if (sent) throw dropped;
        sent = true;
        controller.enqueue(new TextEncoder().encode('data: {"delta":"Hi"}\n\n'));
      },
    })));
    expect(events).toEqual([hi]);
    expect(failure).toMatchObject({ kind: "network", cause: dropped });
  });

  test("an abort in the middle stays an abort", async () => {
    const aborted = new DOMException("Aborted", "AbortError");
    const { failure } = await follow(new Response(new ReadableStream({ pull() { throw aborted; } })));
    expect(failure).toBe(aborted);
  });

  test("a handler that throws rejects the following and lets the connection go", async () => {
    const bug = new Error("handler bug");
    let cancelled = false;
    replies.push(new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"delta":"Hi"}\n\n'));
      },
      cancel() {
        cancelled = true;
      },
    })));
    expect(await data.turns.follow("v1", () => { throw bug; }).catch((e) => e)).toBe(bug);
    // Left open, the server would go on writing to a page that has stopped listening.
    expect(cancelled).toBe(true);
  });
});

/** A server that answers once it is let, or never, and sees a request given up on. */
function answering() {
  let answer = () => {};
  const given: AbortSignal[] = [];
  vi.stubGlobal("fetch", (_input: RequestInfo | URL, init: RequestInit = {}) => {
    given.push(init.signal!);
    return new Promise<Response>((resolve, reject) => {
      answer = () => resolve(json({ running: false, outcome: null, revision: 1 }));
      const givenUp = () => reject(new DOMException("Aborted", "AbortError"));
      if (init.signal?.aborted) givenUp();
      init.signal?.addEventListener("abort", givenUp);
    });
  });
  return { given, answer: () => answer() };
}

describe("patience", () => {
  test("a question whose answer has not begun in time is given up on, as unanswered", async () => {
    const server = answering();
    const questions = [
      data.turns.state("v1", { within: 20 }), data.turns.stop("v1", { within: 20 }),
      data.characters.assist.state("j1", { within: 20 }),
    ];
    for (const asked of questions) {
      expect(await asked.catch((e) => e)).toMatchObject({ name: "DataError", kind: "network" });
    }
    expect(server.given.map((signal) => signal.aborted), "they are left hanging on a connection").toEqual([true, true, true]);
  });

  test("is for the answer to begin, not for all of it to arrive", async () => {
    const encoder = new TextEncoder();
    vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init: RequestInit = {}) => new Response(new ReadableStream({
      async start(controller) {
        // As a browser does: giving up on a request breaks a body still on its way.
        init.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
        controller.enqueue(encoder.encode('{"id": "v1", '));
        await new Promise((resolve) => setTimeout(resolve, 60));
        controller.enqueue(encoder.encode('"title": "Long"}'));
        controller.close();
      },
    })));
    await expect(data.conversations.get("v1", { within: 20 })).resolves.toEqual({ id: "v1", title: "Long" });
  });

  test("a question its asker gives up on stays given up on", async () => {
    const server = answering();
    const asker = new AbortController();
    const asked = data.conversations.get("v1", { signal: asker.signal, within: 10_000 });
    asker.abort();
    await expect(asked).rejects.toHaveProperty("name", "AbortError");
    await expect(data.turns.state("v1", { signal: asker.signal, within: 10_000 })).rejects.toHaveProperty("name", "AbortError");
    expect(server.given.map((signal) => signal.aborted)).toEqual([true, true]);
  });

  test("an answer in time is the answer", async () => {
    const server = answering();
    const asked = data.turns.stop("v1", { within: 10_000 });
    server.answer();
    await expect(asked).resolves.toEqual({ running: false, outcome: null, revision: 1 });
  });
});
