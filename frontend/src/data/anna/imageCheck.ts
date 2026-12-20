import { DataError } from "../errors";

/** As the server: 15 MiB, with the same two kinds of refusal. */
export const MAX_UPLOAD = 15 * 1024 * 1024;

const TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

/** Whether the bytes begin as those of their type do, of the three types kept: what is said of them is
 *  the sender's word. The server asks the same of an image before it keeps it (`matches_type`), and
 *  refuses the whole of an export that holds another. */
export function isOfItsType(bytes: Uint8Array, type: string): type is "image/png" | "image/jpeg" | "image/webp" {
  const at = (from: number, ...held: number[]) => held.every((byte, n) => bytes[from + n] === byte);
  if (type === "image/png") return at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
  if (type === "image/jpeg") return at(0, 0xff, 0xd8, 0xff);
  // "RIFF", the size, "WEBP".
  return type === "image/webp" && at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50);
}

/** The refusals of the server's upload, by the declared type first and then the size, like it.
 *  Apart from `media.ts` so the stand-in in `fake/media.ts` can use it while `media.ts` is
 *  replaced by it in a test: a module and its replacement must not import each other. */
export function checkImage(file: File): void {
  if (!TYPES.has(file.type)) {
    throw new DataError("Unsupported image format (PNG, JPEG or WebP).", { kind: "unsupported_image", status: 400 });
  }
  if (file.size > MAX_UPLOAD) {
    throw new DataError("File too large (15 MB max).", { kind: "file_too_large", status: 413 });
  }
}
