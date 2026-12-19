import { DataError } from "../errors";
import type { Asking } from "../types";
import * as kv from "./kv";
import { checkImage, MAX_UPLOAD } from "./imageCheck";
import { keys } from "./schema";

/** `media`: the id of media/{id}. `thumb`: a data: thumbnail, for a portrait only. */
export type Stored = { media: string; thumb?: string };

/** An image ready to be kept, named by nothing yet: `placed` draws its name in the change that
 *  writes it. `thumb` for a portrait only. */
export type Prepared = { value: { type: string; data: string }; thumb?: string };

export { MAX_UPLOAD, checkImage };

/** What one value of the storage may hold is 262,144 bytes of JSON; the picture is base64 inside it,
 *  a third bigger (about 240,000), so the picture itself stops here, which leaves room for the rest of
 *  the value. It is counted on the picture's bytes, not with `kv.sizeOf`, because base64 is exact. */
const MAX_KEPT = 180_000;
const MIN_THUMB_SIDE = 16;
const MAX_THUMB = 12_000;
const AVATAR_SIDE = 768;
const BACKDROP_WIDTH = 1600;
const THUMB_SIDE = 160;
const BACKGROUND = "#0f0d12";

/** The size with the same proportions whose longest side is at most `longest`; never larger than
 *  the image, never under one pixel. */
export function fit(width: number, height: number, longest: number): { width: number; height: number } {
  const scale = Math.min(1, longest / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** A percent-escaped body, byte by byte: `%XX` is that byte (an escaped image is binary, so
 *  `decodeURIComponent` would refuse or alter it), any other character is written as UTF-8. */
function unescaped(body: string): Uint8Array {
  const out: number[] = [];
  const encoder = new TextEncoder();
  for (let i = 0; i < body.length; ) {
    const hex = body[i] === "%" ? /^[0-9a-fA-F]{2}/.exec(body.slice(i + 1, i + 3)) : null;
    if (hex) {
      out.push(parseInt(hex[0], 16));
      i += 3;
    } else {
      const point = body.codePointAt(i)!;
      const char = String.fromCodePoint(point);
      out.push(...encoder.encode(char));
      i += char.length;
    }
  }
  return Uint8Array.from(out);
}

/** The bytes and the type of a data: address, base64 or escaped. */
export function fromDataUrl(url: string): { type: string; bytes: Uint8Array } {
  const match = /^data:([^,;]*)((?:;[^,;]*)*),([\s\S]*)$/.exec(url);
  if (!match) throw new DataError("Not a data: address.", { kind: "unsupported_image", status: 400 });
  const [, type, params, body] = match;
  let bytes: Uint8Array;
  if (params.split(";").includes("base64")) {
    let text: string;
    try {
      text = atob(body);
    } catch (cause) {
      // `atob` throws an error of its own kind on a body that is not base64: the caller is told as
      // for an address that is not a data: one, in a way the interface has a sentence for.
      throw new DataError("Not a readable data: address.", { kind: "unsupported_image", status: 400, cause });
    }
    // One by one: a function called for each character holds the page twenty times as long, and an
    // export reads every picture there is.
    bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  } else {
    bytes = unescaped(body);
  }
  return { type: type || "text/plain", bytes };
}

export function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/** The same image, to be kept under a name of its own, for a branch or a copy of a card. Null when
 *  the source is gone: the caller goes on without an image. */
export async function copyOf(stored: Stored): Promise<Prepared | null> {
  const kept = await kv.read<{ type: string; data: string }>(keys.media(stored.media));
  if (!kept) return null;
  const value = { type: kept.value.type, data: kept.value.data };
  return stored.thumb === undefined ? { value } : { value, thumb: stored.thumb };
}

/** What a root will name once `placed` has run, under a stand-in name as long as a real one: to
 *  weigh the root against its limit before the image is written. */
export function unnamed(prepared: Prepared): Stored {
  const media = "0".repeat(32);
  return prepared.thumb === undefined ? { media } : { media, thumb: prepared.thumb };
}

/** Called inside the change of a `kv.update`: draws a name, writes the image under it by `leaf`, and
 *  gives back what the root names. A name drawn before the update would be the same at every
 *  attempt, and one attempt that gives up could delete it from under the next, or a second call
 *  sent after a lost answer from under the root of the first. */
export async function placed(prepared: Prepared, leaf: kv.Leaf): Promise<Stored> {
  const media = kv.id32();
  await leaf(keys.media(media), prepared.value);
  return prepared.thumb === undefined ? { media } : { media, thumb: prepared.thumb };
}

/** The whole image as a data: address, or null when it is not there. `asking` bounds the read as it
 *  bounds the rest of the call that wants the image. */
export async function whole(media: string, asking?: kv.Reading): Promise<string | null> {
  const kept = await kv.read<{ type: string; data: string }>(keys.media(media), asking);
  return kept ? `data:${kept.value.type};base64,${kept.value.data}` : null;
}

/** A file from an address: a data: one is decoded here (the platform refuses `fetch` on it), one
 *  of the package is fetched. */
export async function asFile(url: string, asking?: Asking): Promise<File> {
  const signal = asking?.signal;
  signal?.throwIfAborted();
  if (url.startsWith("data:")) {
    const { type, bytes } = fromDataUrl(url);
    const extension = type.split("/")[1] ?? "bin";
    return new File([bytes as BlobPart], `image.${extension}`, { type });
  }
  // A file of the package, given up as the HTTP source gives one up: with the signal, which cuts
  // the reading of the body too, or as unanswered when nothing has begun within `within`.
  const stop = new AbortController();
  const cut = () => stop.abort(signal?.reason);
  signal?.addEventListener("abort", cut, { once: true });
  let late = false;
  const timer = asking?.within === undefined ? undefined : setTimeout(() => {
    late = true;
    stop.abort();
  }, asking.within);
  try {
    const response = await fetch(url, { signal: stop.signal });
    clearTimeout(timer);
    if (!response.ok) throw new DataError("File not found.", { kind: "not_found", resource: "file", status: response.status });
    const blob = await response.blob();
    return new File([blob], url.split("/").pop() || "image", { type: blob.type });
  } catch (error) {
    if (late) throw new DataError("No answer in time.", { kind: "network" });
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cut);
  }
}

// What follows needs a browser: the pixels are drawn in a canvas. It is proved in a real one.

type Encoded = { type: string; bytes: Uint8Array };

function draw(source: ImageBitmap, width: number, height: number, background: boolean): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new DataError("Cannot draw this image.", { kind: "unsupported_image", status: 400 });
  context.imageSmoothingQuality = "high";
  if (background) {
    context.fillStyle = BACKGROUND;
    context.fillRect(0, 0, width, height);
  }
  context.drawImage(source, 0, 0, width, height);
  return canvas;
}

/** WebP if the browser makes it; otherwise JPEG, with a background because JPEG has no transparency. */
function encode(source: ImageBitmap, width: number, height: number, quality: number): Encoded {
  const webp = draw(source, width, height, false).toDataURL("image/webp", quality);
  if (webp.startsWith("data:image/webp")) return fromDataUrl(webp);
  return fromDataUrl(draw(source, width, height, true).toDataURL("image/jpeg", quality));
}

function smaller(width: number, height: number, factor: number) {
  return { width: Math.max(1, Math.round(width * factor)), height: Math.max(1, Math.round(height * factor)) };
}

/** The picture reduced to the target, then shrunk by 15 % steps down to 60 % of it, and only then
 *  made less sharp, until it fits what one value may hold. */
function shrunk(source: ImageBitmap, target: { width: number; height: number }): Encoded | null {
  let factor = 1;
  let last = target;
  while (factor >= 0.6) {
    last = smaller(target.width, target.height, factor);
    const made = encode(source, last.width, last.height, 0.8);
    if (made.bytes.length <= MAX_KEPT) return made;
    factor *= 0.85;
  }
  // The loop above has just tried this size at 0.8: the qualities start one step under it.
  for (const quality of [0.7, 0.6, 0.5]) {
    const made = encode(source, last.width, last.height, quality);
    if (made.bytes.length <= MAX_KEPT) return made;
  }
  return null;
}

/** The thumbnail of a portrait: 160 px, then less sharp and smaller until its address is 12,000
 *  characters or fewer. A picture that still does not fit at 16 px is refused, never kept oversized:
 *  the thumbnail sits in the card's own root. */
function thumbnail(source: ImageBitmap): string {
  let { width, height } = fit(source.width, source.height, THUMB_SIDE);
  for (;;) {
    for (let quality = 0.8; quality >= 0.1; quality -= 0.1) {
      const encoded = encode(source, width, height, quality);
      const url = `data:${encoded.type};base64,${toBase64(encoded.bytes)}`;
      if (url.length <= MAX_THUMB) return url;
    }
    if (Math.max(width, height) <= MIN_THUMB_SIDE) {
      throw new DataError("Too large to be kept.", { kind: "value_too_large", resource: "portrait" });
    }
    ({ width, height } = smaller(width, height, 0.85));
  }
}

/** Checks the file as the server does, reduces it (an avatar to 768 px on its longest side, a
 *  backdrop to 1600 px wide); it names nothing. A portrait also gets a small thumbnail for lists. */
export async function prepare(file: File, kind: "avatar" | "backdrop"): Promise<Prepared> {
  checkImage(file);
  let source: ImageBitmap;
  try {
    source = await createImageBitmap(file);
  } catch (cause) {
    throw new DataError("Unsupported image format (PNG, JPEG or WebP).", { kind: "unsupported_image", status: 400, cause });
  }
  try {
    const target =
      kind === "avatar"
        ? fit(source.width, source.height, AVATAR_SIDE)
        : smaller(source.width, source.height, Math.min(1, BACKDROP_WIDTH / source.width));
    const made = shrunk(source, target);
    if (!made) {
      throw new DataError("Too large to be kept.", {
        kind: "value_too_large",
        // "portrait" is the sentence about an image too large, whatever the image is for.
        resource: "portrait",
      });
    }
    const value = { type: made.type, data: toBase64(made.bytes) };
    return kind === "avatar" ? { value, thumb: thumbnail(source) } : { value };
  } finally {
    source.close();
  }
}
