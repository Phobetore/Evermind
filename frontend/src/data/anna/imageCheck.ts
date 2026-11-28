import { DataError } from "../errors";

/** As the server: 15 MiB, with the same two kinds of refusal (relevé 02 §8). */
export const MAX_UPLOAD = 15 * 1024 * 1024;

const TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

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
