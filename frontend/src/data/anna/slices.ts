import { MAX_VALUE, sizeOf } from "./kv";

/** A piece of a text too large for one value: `f` names the field it belongs to, `s` holds it. */
export type Slice = { f: string; s: string };

const isHigh = (unit: number) => unit >= 0xd800 && unit <= 0xdbff;
const isLow = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff;

/** What one character costs in a value: the UTF-8 bytes JSON.stringify writes for it. `character`
 *  is one code point, or one lone half of a pair, which JSON writes as an escape. */
export function cost(character: string): number {
  const unit = character.charCodeAt(0);
  if (character.length === 2) return 4;
  if (unit === 0x22 || unit === 0x5c) return 2;
  if (unit === 0x08 || unit === 0x0c || unit === 0x0a || unit === 0x0d || unit === 0x09) return 2;
  if (unit < 0x20) return 6;
  if (unit < 0x80) return 1;
  if (unit < 0x800) return 2;
  if (isHigh(unit) || isLow(unit)) return 6;
  return 3;
}

/** The fields, one after the other in the order given, in slices each filled up to what one value
 *  may hold, as measured: a character that would take a slice one byte past it opens the next one.
 *  A text is walked by code points, so an emoji is never cut in two; two fields never share a
 *  slice, and every field has at least one, an empty one too, so that joining only follows the
 *  order. There is no limit on the size of a text nor on the number of slices: only the storage's
 *  own room stops them. */
export function cut(fields: [f: string, text: string][]): Slice[] {
  const out: Slice[] = [];
  for (const [f, text] of fields) {
    const empty = sizeOf({ f, s: "" });
    let start = 0;
    let size = empty;
    let i = 0;
    while (i < text.length) {
      const unit = text.charCodeAt(i);
      const width = isHigh(unit) && isLow(text.charCodeAt(i + 1)) ? 2 : 1;
      const weight = cost(text.slice(i, i + width));
      if (size + weight > MAX_VALUE && i > start) {
        out.push({ f, s: text.slice(start, i) });
        start = i;
        size = empty;
      }
      size += weight;
      i += width;
    }
    out.push({ f, s: text.slice(start) });
  }
  return out;
}

/** Each field put back together from its slices, in the order they come. */
export function join(slices: Slice[]): Map<string, string> {
  const parts = new Map<string, string[]>();
  for (const { f, s } of slices) {
    const list = parts.get(f);
    if (list) list.push(s);
    else parts.set(f, [s]);
  }
  return new Map([...parts].map(([f, list]) => [f, list.join("")]));
}

/** SHA-256 of bytes, or of a text's in UTF-8, in hexadecimal: a shorter print would, once in a few
 *  billion, take another card for the same one, and the new one would be lost. */
export async function hashOf(what: string | Uint8Array): Promise<string> {
  const bytes = typeof what === "string" ? new TextEncoder().encode(what) : what;
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
