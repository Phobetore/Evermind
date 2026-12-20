import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { isTaken, LINE_MAX, outsideOf, OUTSIDE_MAX, PLAIN_MAX, type ExportEnd, type ExportHeader, type ExportPersona, type ExportRecord } from "../exportFormat";
import { translate } from "@/i18n/translate";
import { describeError } from "@/lib/errors";
import { header as firstLine } from "../exportFormat.fixture";
import type { ExportProgress, PreparedExport } from "../types";
import { CHUNK, ExportFiles, PART_MAX, PIECE } from "./exportFile";
import { fits } from "./exportLines";
import { GONE, anew, card, fact, facts, message, picture, read, scene, taken, told, turns, windowOn } from "./fake/exports";
import { FakeStore } from "./fake/store";

// The files of an export: their parts, their ends, what they are made of and what stops them.

const FIRST: Omit<ExportHeader, "part"> = {
  format: "evermind-export", version: 1, export: "e".repeat(32), store: "5".repeat(32), edition: "anna", created_at: "2026-12-05T21:04:09+00:00",
};
const page = readFileSync(new URL("../../../../docs/EXPORT-FORMAT.md", import.meta.url), "utf8");
const NONE = { settings: 0, image: 0, persona: 0, character: 0, conversation: 0, message: 0, fact: 0, summary: 0 };

/** A line of about `size` bytes. */
const lineOf = (n: number, size = 300): ExportPersona => ({
  kind: "persona", id: `p${n}`, name: "Alex", description: "d".repeat(size), avatar: null, created_at: FIRST.created_at, updated_at: FIRST.created_at,
});

/** A line as long as a card's can be, where a persona is one value of a storage. */
const longOf = (text: string) => ({ ...lineOf(1), kind: "character", description: text }) as unknown as ExportRecord;

/** These lines made into files, then read again. */
async function made(lines: ExportRecord[], options?: ConstructorParameters<typeof ExportFiles>[1]) {
  const files = new ExportFiles(FIRST, options);
  for (const line of lines) await files.take(line);
  const parts = await files.close({ ...NONE, persona: lines.length });
  return { parts, read: await Promise.all(parts.map(read)) };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the parts", () => {
  test("an export that fits in one is one file, named by its day, compressed, between its first line and its end", async () => {
    const lines = [lineOf(1), lineOf(2)];
    const { parts, read: [part] } = await made(lines);
    expect(parts.map(({ filename, bytes, blob }) => [filename, bytes, blob.type])).toEqual([
      [expect.stringMatching(/^evermind-2026-12-0[56]\.evermind$/), parts[0].blob.size, "application/octet-stream"],
    ]);
    expect(part.zipped).toBe(true);
    expect(firstLine(part.header)).toBe(true);
    expect(part.header).toEqual({ ...FIRST, part: 1 });
    expect(part.lines).toEqual(lines);
    expect(part.end).toEqual({ kind: "end", part: 1, last: true, records: 2, counts: { ...NONE, persona: 2 } });
  });

  test("a larger one comes in numbered parts, none of them over the bound nor closed before it must, and the last counts it whole", async () => {
    const partMax = 4_000;
    const lines = Array.from({ length: 60 }, (_, n) => lineOf(n, (n * 137) % 900));
    const { parts, read } = await made(lines, { partMax });
    expect(parts.length).toBeGreaterThan(5);
    expect(parts.map((p) => p.filename.replace(/^evermind-\d{4}-\d\d-\d\d/, ""))).toEqual(parts.map((_, n) => `-${n + 1}of${parts.length}.evermind`));
    expect(read.map((p) => p.header)).toEqual(read.map((_, n) => ({ ...FIRST, part: n + 1 })));
    expect(read.flatMap((p) => p.lines)).toEqual(lines);
    const last = read.length - 1;
    expect(read.map((p) => p.end)).toEqual(read.map((p, n): ExportEnd => ({
      kind: "end", part: n + 1, last: n === last, records: p.lines.length, ...(n === last ? { counts: { ...NONE, persona: 60 } } : {}),
    })));
    for (const [n, part] of read.entries()) {
      // With the first line of the next one, and the longest end there can be, it would have passed it.
      if (n < last) expect(part.size + read[n + 1].first + 400, `part ${n + 1}`).toBeGreaterThan(partMax);
    }
  });

  test("the first line and the last count in what a part holds, as full as it is", async () => {
    const lines = Array.from({ length: 12 }, (_, n) => lineOf(n, 100));
    for (let partMax = 1_500; partMax < 2_000; partMax += 20) {
      for (const part of (await made(lines, { partMax })).read) expect(part.size, `${partMax}`).toBeLessThanOrEqual(partMax);
    }
  });

  test("a line larger than a part has one to itself, whole, wherever it comes", async () => {
    for (const at of [0, 2, 4]) {
      const lines = Array.from({ length: 5 }, (_, n) => lineOf(n, n === at ? 300_000 : 10));
      const { read } = await made(lines, { partMax: 4_000 });
      const holding = read.find((p) => p.lines.some((l) => l.kind === "persona" && l.id === `p${at}`))!;
      expect(holding.lines).toEqual([lines[at]]);
      expect(read.flatMap((p) => p.lines)).toEqual(lines);
    }
    // One just under the bound too: its part passes it, by its first line and its last.
    const alone = JSON.stringify(lineOf(1, 4_000)).length + 1;
    const { read } = await made([lineOf(0), lineOf(1, 4_000), lineOf(2)], { partMax: alone });
    expect(read.map((p) => p.lines.length)).toEqual([1, 1, 1]);
    expect(read[1].size).toBeGreaterThan(alone);
    expect(read[1].size).toBeLessThan(alone + 500);
  });

  test("a part and a line are bounded as the page says", () => {
    expect(page).toContain(`A part is closed before its lines pass ${PART_MAX / 1024 / 1024} MiB`);
    const said = page.replace(/\s+/g, " ");
    expect(LINE_MAX).toBe(PART_MAX);
    expect(said).toContain(`**A line holds at most ${LINE_MAX.toLocaleString("en-US")} bytes**`);
    expect(said).toContain(`a line holds at most ${PLAIN_MAX.toLocaleString("en-US")} bytes**`);
    expect(Object.keys(OUTSIDE_MAX).sort()).toEqual(["character", "fact", "message"]);
    expect(said).toContain(`${OUTSIDE_MAX.message.toLocaleString("en-US")} bytes for a message or a fact, and ${OUTSIDE_MAX.character.toLocaleString("en-US")} for a character`);
  });

  test("what is outside the texts of a line is counted, whatever they hold", () => {
    for (const held of [[], "a", '"', "\\", '\\"', ["\\\\", 1, "[{,", { '"\\': ["é\n", null] }, "\\"], { a: true, b: "" }]) {
      const json = JSON.stringify(held);
      expect(outsideOf(json), json).toBe(json.replace(/"(?:[^"\\]|\\.)*"/g, "").length);
    }
  });

  test("a line no reader takes is known for one, and never written: long by anything but its texts, or of a kind that has no long text", async () => {
    const taking = async (held: object, taken: boolean) => {
      const record = held as ExportRecord;
      expect(fits(record)).toBe(taken);
      const wrote = new ExportFiles(FIRST).take(record);
      await (taken ? wrote : expect(wrote).rejects.toThrow(`A line of the kind ${record.kind} is too long for a file.`));
    };
    const fact = { kind: "fact", content: "", earlier_corrections: [] as number[] };
    const room = PLAIN_MAX - outsideOf(JSON.stringify(fact));
    await taking({ ...fact, earlier_corrections: Array.from({ length: (room + 1) / 2 }, () => 1), content: "long ".repeat(10) }, true);
    await taking({ ...fact, earlier_corrections: Array.from({ length: (room + 3) / 2 }, () => 1) }, false);
    await taking({ ...fact, content: '"[1,2]"'.repeat(PLAIN_MAX / 4) }, true);
    const persona = lineOf(1, PLAIN_MAX - JSON.stringify(lineOf(1, 0)).length);
    expect(JSON.stringify(persona)).toHaveLength(PLAIN_MAX);
    await taking(persona, true);
    await taking({ ...persona, name: `${persona.name}a` }, false);
    for (const kind of ["character", "message", "fact"] as const) {
      expect([isTaken(kind, "{}", LINE_MAX), isTaken(kind, "{}", LINE_MAX + 1)], kind).toEqual([true, false]);
    }
  });

  test("a line is measured as it is written, half a character as the sign put in its place, and one no browser can hold is too long", () => {
    const halves = lineOf(1);
    halves.description = "\ud800".repeat(PLAIN_MAX / 4);
    expect(JSON.stringify(halves).length).toBeGreaterThan(PLAIN_MAX);
    expect(fits(halves)).toBe(true);
    const long = longOf("a".repeat(PLAIN_MAX));
    expect(fits(long)).toBe(true);
    const write = vi.spyOn(JSON, "stringify").mockImplementation(() => {
      throw new RangeError("Invalid string length");
    });
    expect(fits(long)).toBe(false);
    // Most are told by the lengths of their texts alone.
    write.mockClear();
    expect(fits(lineOf(1, 100_000))).toBe(true);
    expect(write).not.toHaveBeenCalled();
  });

  test("a browser that cannot compress writes the same lines plain", async () => {
    const lines = Array.from({ length: 20 }, (_, n) => ({ ...lineOf(n, 40_000), name: "Zoë 🌊\u2028" }));
    const zipped = await made(lines, { partMax: 300_000 });
    vi.stubGlobal("CompressionStream", undefined);
    const plain = await made(lines, { partMax: 300_000 });
    expect(zipped.read.map((p) => p.zipped)).toEqual(zipped.read.map(() => true));
    expect(plain.read.map((p) => p.zipped)).toEqual(zipped.read.map(() => false));
    expect(plain.read.map((p) => p.text)).toEqual(zipped.read.map((p) => p.text));
  });
});

describe("what they are made of", () => {
  test("no large piece is compressed at once nor kept as it is, however long a line, and the page has its turn after each", async () => {
    const kept: number[] = [];
    const Whole = globalThis.Blob;
    vi.stubGlobal("Blob", class extends Whole {
      constructor(of: BlobPart[] = [], options?: BlobPropertyBag) {
        super(of, options);
        kept.push(...(of.every((piece) => !(piece instanceof Whole)) ? [this.size] : []));
      }
    });
    let turn = 0;
    const compressed: { size: number; turn: number }[] = [];
    const Zip = globalThis.CompressionStream;
    vi.stubGlobal("CompressionStream", class {
      readable: ReadableStream;
      writable: WritableStream;
      constructor(format: CompressionFormat) {
        const zip = new Zip(format);
        const seen = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
          transform(piece, out) {
            compressed.push({ size: piece.length, turn });
            out.enqueue(piece);
          },
        });
        this.writable = seen.writable;
        this.readable = seen.readable.pipeThrough(zip);
      }
    });
    const run = { on: true };
    const tick = () => {
      turn++;
      if (run.on) setImmediate(tick);
    };
    setImmediate(tick);
    // What does not shrink: compressed, it is still more than one piece kept.
    const noise = randomBytes(1_200_000).toString("base64");
    const { read } = await made([longOf(noise), ...Array.from({ length: 900 }, (_, n) => lineOf(n + 2))]);
    run.on = false;
    expect(read[0].lines[0]).toMatchObject({ description: noise });
    expect([PIECE, CHUNK]).toEqual([65_536, 1_048_576]);
    expect(Math.max(...compressed.map((c) => c.size))).toBe(PIECE);
    expect(Math.max(...kept)).toBeLessThanOrEqual(CHUNK);
    expect(kept.length).toBeGreaterThan(1);
    expect(kept.length).toBeLessThan(5);
    expect(new Set(compressed.map((c) => c.turn)).size).toBe(compressed.length);
  });

});

describe("the day in their names", () => {
  const zone = process.env.TZ;
  afterEach(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });

  // It is the one the person reads on their device, at the moment the platform's clock dates the export.
  test.each([
    ["Europe/Paris", "2026-12-05T22:59:59+00:00", "2026-12-05"],
    ["Europe/Paris", "2026-12-05T23:00:00+00:00", "2026-12-06"],
    ["America/Los_Angeles", "2026-12-06T07:59:59+00:00", "2026-12-05"],
    ["America/Los_Angeles", "2027-01-01T08:00:00+00:00", "2027-01-01"],
  ])("in %s at %s, it is %s", async (TZ, created_at, day) => {
    process.env.TZ = TZ;
    const files = new ExportFiles({ ...FIRST, created_at });
    await files.take(lineOf(1));
    expect((await files.close(NONE))[0].filename).toBe(`evermind-${day}.evermind`);
  });
});

describe("an export prepared", () => {
  test("everything kept is in the files, told with how far it is and what a person knows each thing by", async () => {
    const { w: writer, card: id } = await scene({ name: "Vane" });
    let w = writer;
    const persona = await w.data.personas.create({ name: "Alex", description: "", is_default: false });
    await w.data.characters.uploadAvatar(id, picture("Vane"));
    const lost = await w.data.characters.create(card({ name: "Ana", greeting: "h".repeat(140_000), alternate_greetings: ["h".repeat(140_000)] }));
    await w.s.drop((await w.s.keys(`greet/${lost.id}/`))[0]);
    const whole = await told(w, id, turns(w, 3), { title: "The docks" }, { facts: [fact(w, "One.")] });
    const broken = await told(w, id, turns(w, 1), { title: "A night" }, { facts: facts(w, 100) });
    await w.s.drop((await w.s.keys(`ff/${broken}/`))[0]);
    const unread = await told(w, lost.id, turns(w, 0), { title: "The tide" });
    await w.s.put(`c/${unread}`, { id: unread });
    const writing = await told(w, id, [message(w, 0)]);
    expect(await w.turnRoot.claim(writing, {
      client_id: null, mode: "send", reply_id: "r".repeat(32), base: { target: null, at: null, index: 0, answering: "u".repeat(32), answering_at: 1 },
      session: null, run_id: "1".repeat(32), stream_id: null, model: "m", names: { char: "Vane", user: "User" }, cut_at: [], partial: "She looks",
      beat: 0, page: w.turnRoot.PAGE, window: w.turnRoot.WINDOW(),
    })).toEqual({ claimed: true });

    // A page that has none of it in memory.
    w = await anew(w);
    const { lines, steps } = await taken(w);
    const seen: ExportProgress[] = [];
    const { parts, ...report } = await w.data.backup!.prepare((at) => void seen.push(at), new AbortController().signal);
    const [part] = await Promise.all(parts.map(read));
    expect(parts).toHaveLength(1);
    expect(part.lines).toEqual(lines);
    expect(seen).toEqual(steps);
    expect(part.end.counts).toEqual(report.counts);
    expect(report).toEqual({
      counts: { settings: 1, image: 1, persona: 1, character: 2, conversation: 3, message: 7, fact: 1, summary: 0 },
      incomplete: { characters: [{ id: lost.id, name: "Ana" }], conversations: [{ id: broken, title: "A night", character: "Vane" }] },
      unread: { personas: [], characters: [], conversations: [{ id: unread, title: "The tide", character: "Ana" }] },
      too_large: { characters: [], conversations: [], with_character: [] },
      images_missing: 0,
      writing: [{ id: writing, title: "", character: "Vane" }],
    } satisfies Omit<PreparedExport, "parts">);
    expect([whole, persona.id].every((name) => part.text.includes(name))).toBe(true);
    // The name of the storage, kept at the first one: a second export says the same.
    const again = await w.data.backup!.prepare(() => {}, new AbortController().signal);
    const { store, export: drawn } = (await read(again.parts[0])).header;
    expect([store, drawn === part.header.export]).toEqual([part.header.store, false]);
  });

  test("settings no line can hold, which only a storage written by hand has, stop it at once: it would have none to leave out", async () => {
    const { w, card: id } = await scene();
    await told(w, id, turns(w, 1));
    await w.data.settings.get();
    await w.s.edit<{ values: object }>("set/app", (app) => Object.assign(app.values, {
      play_styles: { overrides: {}, custom: Array.from({ length: 13_000 }, (_, n) => ({ id: `w${n}` })) },
    }));
    const fresh = await anew(w);
    const error = await fresh.data.backup!.prepare(() => {}, new AbortController().signal).then(() => null, (error: unknown) => error);
    const t = (key: string) => translate("en", key);
    // Told by the one sentence for what nobody foresaw, with nothing of how it is made.
    expect(describeError(error, t, t("settings.export.failed"))).toBe("The file could not be prepared.");
    expect(fresh.calls.filter(({ call, key }) => call === "get" && /^(per|char|c)\//.test(key))).toEqual([]);
  });

  test("it is the browser edition's alone: a self-hosted one keeps its data where the person can copy it", async () => {
    const { data } = await import("@/data/http/index");
    expect(data.backup).toBeUndefined();
    expect((await windowOn(new FakeStore())).data.backup).toBeDefined();
  });

  describe("stopped", () => {
    /** Every compression begun, whether it was given up, and how much went in. */
    let begun: { given: number; over: boolean }[];
    let closing: (() => void) | null;
    /** What breaks once so much went in: a write refused, or what comes out cut. */
    let breaks: { at: number; how: "write" | "read"; by: Error } | null;
    beforeEach(() => {
      begun = [];
      closing = null;
      breaks = null;
      vi.stubGlobal("CompressionStream", class {
        readable: ReadableStream;
        writable: WritableStream;
        constructor() {
          const one = { given: 0, over: false };
          begun.push(one);
          const pipe = new TransformStream<Uint8Array, Uint8Array>({
            transform(piece, out) {
              one.given += piece.length;
              if (breaks?.how === "read" && one.given > breaks.at) out.error(breaks.by);
              else out.enqueue(piece);
            },
          });
          this.readable = pipe.readable;
          const writer = pipe.writable.getWriter();
          this.writable = new WritableStream<Uint8Array>({
            write: (piece) => (breaks?.how === "write" && one.given > breaks.at ? Promise.reject(breaks.by) : writer.write(piece)),
            close: () => {
              closing?.();
              return writer.close();
            },
            abort: (reason) => {
              one.over = true;
              return writer.abort(reason);
            },
          });
        }
      });
    });

    test("it ends at once with the reason given, in the middle of a line, and nothing goes on", async () => {
      const why = new Error("Stopped.");
      const stop = new AbortController();
      const files = new ExportFiles(FIRST, { signal: stop.signal });
      const taking = files.take(longOf("d".repeat(40 * PIECE)));
      await vi.waitFor(() => expect(begun[0].given).toBeGreaterThan(3 * PIECE), { interval: 1 });
      stop.abort(why);
      await expect(taking).rejects.toBe(why);
      const given = begun[0].given;
      expect(given).toBeLessThan(40 * PIECE);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(begun[0].given).toBe(given);
    });

    test("wherever it is, the page is given nothing, and what was being written is let go", async () => {
      const { w, card: id } = await scene();
      for (let n = 0; n < 3; n++) await told(w, id, turns(w, 3).map((m) => ({ ...m, variants: ["p".repeat(90_000)] })));
      const why = new Error("Stopped.");
      // While the storage is named, then at each step of the reading, then as the last part is closed.
      const total = 4;
      for (let at = -1; at <= total; at++) {
        begun = [];
        const stop = new AbortController();
        if (at < 0) w.hook = (call, key) => (call === "list" && key === "meta/clock" ? void stop.abort(why) : undefined);
        const going = w.data.backup!.prepare(({ done }) => done === at && stop.abort(why), stop.signal);
        await expect(going, `at ${at}`).rejects.toBe(why);
        w.hook = null;
        expect(begun.map((one) => one.over), `at ${at}`).toEqual(begun.map(() => true));
        if (at > 1) expect(begun).toHaveLength(1);
      }
      w.calls.length = 0;
      await expect(w.data.backup!.prepare(() => {}, AbortSignal.abort(why))).rejects.toBe(why);
      expect(w.calls).toEqual([]);
    });

    test("in its last moment too", async () => {
      const { w } = await scene();
      const why = new Error("Stopped.");
      const stop = new AbortController();
      closing = () => stop.abort(why);
      await expect(w.data.backup!.prepare(() => {}, stop.signal)).rejects.toBe(why);
    });

    test.each(["write", "read", "close"] as const)("a compression that breaks stops it, and says what broke, with nothing left for nobody to hear: %s", async (how) => {
      const { w, card: id } = await scene();
      await told(w, id, turns(w, 7).map((m) => ({ ...m, variants: ["p".repeat(90_000)] })));
      const broken = new Error("No room left.");
      if (how === "close") {
        closing = () => {
          throw broken;
        };
      } else breaks = { at: 4 * PIECE, how, by: broken };
      const unheard: unknown[] = [];
      const hear = (reason: unknown) => void unheard.push(reason);
      process.on("unhandledRejection", hear);
      try {
        await expect(w.data.backup!.prepare(() => {}, new AbortController().signal)).rejects.toBe(broken);
        const given = begun[0].given;
        expect(given).toBeGreaterThan(4 * PIECE);
        const asked = w.calls.length;
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect([begun[0].given, w.calls.length, unheard]).toEqual([given, asked, []]);
      } finally {
        process.off("unhandledRejection", hear);
      }
    });

    test("so is it when a line fails: no file is given without the others", async () => {
      const { w, card: id } = await scene();
      await told(w, id, turns(w, 3).map((m) => ({ ...m, variants: ["p".repeat(90_000)] })));
      await told(w, GONE, turns(w, 0));
      const write = JSON.stringify;
      const broken = new Error("It cannot be written.");
      vi.spyOn(JSON, "stringify").mockImplementation((value: unknown) => {
        if ((value as { kind?: string; position?: number } | null)?.kind === "message" && (value as { position: number }).position === 2) throw broken;
        return write(value);
      });
      await expect(w.data.backup!.prepare(() => {}, new AbortController().signal)).rejects.toBe(broken);
      expect(begun.map((one) => one.over)).toEqual([true]);
    });
  });
});
