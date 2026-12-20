/** The pictures of an export: each read once, whatever names it, and its line given once, before the
 *  first line that names it. */
import type { ExportImage } from "../exportFormat";
import { isOfItsType } from "./imageCheck";
import type * as kv from "./kv";
import { fromDataUrl, toBase64, whole, type Stored } from "./media";
import { hashOf } from "./slices";

const kindOf = (error: unknown) => (error as { kind?: unknown } | null)?.kind;

/** Whether what was read is a value this edition does not know the shape of, or names what no key can, or
 *  more than a page can hold. */
export const unreadable = (error: unknown): boolean =>
  kindOf(error) === "schema" || (error as { code?: unknown } | null)?.code === "invalid_path" || error instanceof RangeError;

/** A picture a root names: the name it is kept under, its id in the file, and its line for as long as
 *  it is not given. All null for a root that names none; only the name, for one that is missing. */
export type Picture = { name: string | null; id: string | null; line: ExportImage | null };

/** Base64 as one encoding of some bytes has it, once its length is a multiple of four: with its padding,
 *  nothing in between, and no bit past the last byte. A browser reads more than that; a reader refuses
 *  the whole file for it. */
const STRICT = /^[A-Za-z0-9+/]*(?:[AQgw]==|[AEIMQUYcgkosw048]=)?$/;

/** An image as it is kept, whole, named by its bytes; null when it is not there, or is none a reader
 *  takes. */
async function lineOf(name: string, asking: kv.Reading): Promise<ExportImage | null> {
  try {
    const url = await whole(name, asking);
    if (!url) return null;
    const { type, bytes } = fromDataUrl(url);
    if (!isOfItsType(bytes, type)) return null;
    const data = url.slice(url.indexOf(",") + 1);
    return { kind: "image", id: await hashOf(bytes), type, data: data.length % 4 === 0 && STRICT.test(data) ? data : toBase64(bytes) };
  } catch (error) {
    if (unreadable(error) || kindOf(error) === "unsupported_image") return null;
    throw error;
  }
}

export class Pictures {
  /** By the name each is kept under: its line until it is given, its id alone after. */
  private readonly known = new Map<string, Promise<Pick<Picture, "id" | "line">>>();
  /** The ids given: two pictures kept apart, as a branch's backdrop is from its source's, are one. */
  private readonly given = new Set<string>();
  private readonly absent = new Set<string>();

  /** How many of those named were not there. */
  get missing(): number {
    return this.absent.size;
  }

  private async of(stored: Stored | null | undefined, asking: kv.Reading): Promise<Picture> {
    const name = typeof stored?.media === "string" && stored.media ? stored.media : null;
    if (!name) return { name: null, id: null, line: null };
    let read = this.known.get(name);
    if (!read) {
      this.known.set(name, (read = lineOf(name, asking).then((line) => ({ id: line?.id ?? null, line }))));
      // One the storage gave no answer for is asked for again by who comes back for it.
      read.catch(() => this.known.delete(name));
    }
    return { name, ...(await read) };
  }

  /** What `read` gives, with the picture its root names. When that picture is not there, all of it is
   *  read once more: another window may have put another in its place, or taken the whole away. */
  async with<T>(
    asking: kv.Reading, read: (asking: kv.Reading) => Promise<T | null>, named: (got: T) => Stored | null | undefined,
  ): Promise<{ got: T; picture: Picture } | null> {
    for (let pass = 0; ; pass++) {
      const got = await read(asking);
      if (!got) return null;
      const picture = await this.of(named(got), asking);
      if (picture.id || !picture.name || pass === 1) return { got, picture };
    }
  }

  /** A picture of what is left out of the file: nothing of it is held for it. One something else names is
   *  read again for that. */
  leave({ name, line }: Picture): void {
    if (name && line) this.known.delete(name);
  }

  /** The id of a picture in the file, its line given first when it was not. */
  async give({ name, id, line }: Picture, give: (line: ExportImage) => Promise<void>): Promise<string | null> {
    if (name && !id) this.absent.add(name);
    if (!name || !id) return null;
    if (line && !this.given.has(id)) {
      this.given.add(id);
      await give(line);
    }
    this.known.set(name, Promise.resolve({ id, line: null }));
    return id;
  }
}
