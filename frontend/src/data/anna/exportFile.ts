/** An export as the files a person downloads (docs/EXPORT-FORMAT.md): its lines in one part, or in as
 *  many as they need, compressed as they come. Nothing of the lines stays in the page but what is
 *  compressed, and that in Blobs, which a browser can keep outside of it. */
import type { DataSource } from "../contract";
import { DataError } from "../errors";
import { isTaken, line, LINE_MAX, type ExportEnd, type ExportHeader, type ExportRecord } from "../exportFormat";
import type { ExportProgress, PreparedExport } from "../types";
import { breath, collect, header } from "./export";

/** The most a part holds before it is compressed. Provisional: what a phone takes is still to be
 *  measured. */
export const PART_MAX = 64 * 1024 * 1024;
/** The most one piece of a part holds, as it is kept. */
export const CHUNK = 1024 * 1024;
/** How much is compressed at once, before the page is given its turn: a browser compresses in the
 *  page's own thread, 3 ms for this much on a PC and 20 on a phone six times slower. */
export const PIECE = 64 * 1024;

const encoder = new TextEncoder();
const bytesOf = (value: Parameters<typeof line>[0]) => encoder.encode(line(value));

const MOST = Number.MAX_SAFE_INTEGER;
/** The longest last line there can be, which a part keeps room for. */
const END_MAX = bytesOf({
  kind: "end", part: MOST, last: false, records: MOST,
  counts: { settings: MOST, image: MOST, persona: MOST, character: MOST, conversation: MOST, message: MOST, fact: MOST, summary: MOST },
}).length;

/** What to shorten, by the names the interface has sentences for. */
const TOO_LONG: Partial<Record<ExportRecord["kind"], string>> = { character: "card", message: "message", conversation: "conversation", persona: "persona" };

/** The line, in UTF-8. A browser holds no text past some 500 million characters, nor a reader a line past
 *  its bounds, or past `most` bytes: the export then stops, as a file without that line would say nothing
 *  of it. */
function written(record: ExportRecord, most: number): Uint8Array {
  try {
    const json = JSON.stringify(record);
    const bytes = encoder.encode(`${json}\n`);
    const size = bytes.length - 1;
    if (size <= most && isTaken(record.kind, json, size)) return bytes;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
  throw new DataError("A line is too long to be exported.", { kind: "value_too_large", resource: TOO_LONG[record.kind] });
}

/** Pieces as they come out of the compression, kept in Blobs. */
function into(blobs: Blob[]): UnderlyingSink<Uint8Array<ArrayBuffer>> {
  let held: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  const keep = () => {
    if (size) blobs.push(new Blob(held));
    held = [];
    size = 0;
  };
  return {
    write(piece) {
      if (size + piece.length > CHUNK) keep();
      held.push(piece);
      size += piece.length;
    },
    close: keep,
  };
}

/** A part being written. */
class Part {
  /** The lines between its first and its last. */
  records = 0;
  /** What it weighs before it is compressed. */
  bytes = 0;
  private piece = new Uint8Array(PIECE);
  private filled = 0;
  private readonly blobs: Blob[] = [];
  private readonly writer: WritableStreamDefaultWriter<BufferSource>;
  private readonly kept: Promise<void>;

  constructor(private readonly signal: AbortSignal | undefined) {
    const { readable, writable } = typeof CompressionStream === "function"
      ? new CompressionStream("gzip") : new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>();
    this.writer = (writable as WritableStream<BufferSource>).getWriter();
    this.kept = readable.pipeTo(new WritableStream(into(this.blobs)));
    // What breaks it is told to who writes next.
    this.kept.catch(() => {});
  }

  async write(bytes: Uint8Array): Promise<void> {
    this.bytes += bytes.length;
    for (let at = 0; at < bytes.length;) {
      const some = bytes.subarray(at, at + PIECE - this.filled);
      this.piece.set(some, this.filled);
      this.filled += some.length;
      at += some.length;
      if (this.filled === PIECE) await this.flush();
    }
  }

  private async flush(): Promise<void> {
    this.signal?.throwIfAborted();
    const piece = this.piece.subarray(0, this.filled);
    // Another, as where nothing is compressed this one is what is kept.
    this.piece = new Uint8Array(PIECE);
    this.filled = 0;
    await this.writer.write(piece);
    await breath();
  }

  async close(): Promise<Blob> {
    if (this.filled) await this.flush();
    await this.writer.close();
    await this.kept;
    this.signal?.throwIfAborted();
    // Of no type a browser would open, or give another name for.
    return new Blob(this.blobs, { type: "application/octet-stream" });
  }

  /** Ends the compression under way, which the browser would otherwise keep waiting for more. */
  drop(): void {
    void this.writer.abort();
  }
}

/** The files of an export, its lines given one by one. `first`: what their first lines say. `signal`
 *  stops the writing with its reason. */
export class ExportFiles {
  private readonly done: Blob[] = [];
  private part: Part | null = null;
  private readonly partMax: number;
  private readonly lineMax: number;
  private readonly signal: AbortSignal | undefined;

  constructor(private readonly first: Omit<ExportHeader, "part">, options: { signal?: AbortSignal; partMax?: number; lineMax?: number } = {}) {
    this.partMax = options.partMax ?? PART_MAX;
    this.lineMax = options.lineMax ?? LINE_MAX;
    this.signal = options.signal;
  }

  /** The next line. One larger than a part has a part to itself: none is ever cut. */
  async take(record: ExportRecord): Promise<void> {
    const bytes = written(record, this.lineMax);
    if (this.part && this.part.bytes + bytes.length + END_MAX > this.partMax) await this.end({ last: false });
    const part = await this.open();
    part.records++;
    await part.write(bytes);
  }

  /** The files, once every line was given. `counts`: how many there were of each kind. */
  async close(counts: ExportEnd["counts"]): Promise<PreparedExport["parts"]> {
    await this.end({ last: true, counts });
    const name = `evermind-${dayOf(this.first.created_at)}`;
    const of = this.done.length;
    return this.done.map((blob, n) => ({ blob, filename: of === 1 ? `${name}.evermind` : `${name}-${n + 1}of${of}.evermind`, bytes: blob.size }));
  }

  /** For an export that stops before its end. */
  drop(): void {
    this.part?.drop();
  }

  private async open(): Promise<Part> {
    if (!this.part) {
      this.part = new Part(this.signal);
      await this.part.write(bytesOf({ ...this.first, part: this.done.length + 1 }));
    }
    return this.part;
  }

  private async end({ last, ...counted }: Pick<ExportEnd, "last" | "counts">): Promise<void> {
    const part = await this.open();
    await part.write(bytesOf({ kind: "end", part: this.done.length + 1, last, records: part.records, ...counted }));
    this.done.push(await part.close());
    this.part = null;
  }
}

/** The day it is where the person is, at that moment. */
function dayOf(at: string): string {
  const date = new Date(at);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
}

async function prepare(onProgress: (at: ExportProgress) => void, signal: AbortSignal): Promise<PreparedExport> {
  const files = new ExportFiles(await header(signal), { signal });
  try {
    const report = await collect((record) => files.take(record), onProgress, signal);
    return { ...report, parts: await files.close(report.counts) };
  } catch (error) {
    files.drop();
    throw error;
  }
}

export const backup: DataSource["backup"] = { prepare };
