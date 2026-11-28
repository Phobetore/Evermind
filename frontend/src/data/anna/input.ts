import { isWritable } from "@/engine/text";
import { DataError } from "../errors";

// What a request may not hold, refused here and nowhere else in this edition. The server's
// columns and pydantic schemas keep these out of what the engine reads; here nothing else
// would, so every write checks what it was handed before it writes anything.

/** The sentence of the `_writable` validator of `Input` (backend/app/models/schemas.py), as it is. */
export const HALF_CHARACTER = "half of a character, such as a broken emoji, cannot be stored";
/** Pydantic's sentences for a whole number: a fraction (`int_from_float`), a number that is not finite (`finite_number`). */
export const NOT_WHOLE = "Input should be a valid integer, got a number with a fractional part";
export const NOT_FINITE = "Input should be a finite number";

/** A write refused as the self-hosted source hands back a 422: a status, and no kind. */
export function refused(sentence: string): DataError {
  return new DataError(sentence, { status: 422 });
}

/** Throws refused(HALF_CHARACTER) when a text in `value`, at any depth of arrays and objects,
 *  object keys included, holds a lone surrogate, as the server's `_texts` looks at them. */
export function checkWritable(value: unknown): void {
  if (typeof value === "string") {
    if (!isWritable(value)) throw refused(HALF_CHARACTER);
  } else if (Array.isArray(value)) {
    for (const item of value) checkWritable(item);
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      checkWritable(key);
      checkWritable(item);
    }
  }
}

/** Characters as Python counts them: code points, not UTF-16 units. */
const lengthOf = (text: string) => {
  let count = 0;
  for (const char of text) {
    void char;
    count++;
  }
  return count;
};

/** A text refused for its length, as the server words it: its kind, the bound and the length of
 *  the text as it was sent, so that the interface says the numbers. */
export function tooLong(limit: number, sent: string): DataError {
  const s = limit === 1 ? "" : "s";
  return new DataError(`String should have at most ${limit} character${s}`, {
    status: 422, kind: "text_too_long", params: { limit, length: lengthOf(sent) },
  });
}

export function tooShort(limit: number, sent: string): DataError {
  const s = limit === 1 ? "" : "s";
  return new DataError(`String should have at least ${limit} character${s}`, {
    status: 422, kind: "text_too_short", params: { limit, length: lengthOf(sent) },
  });
}

/** `Field(min_length=least, max_length=most)` on `text`; `sent`, what the length is told of, is
 *  the text before any stripping, as the server tells it. */
export function lengthWithin(text: string, least: number, most: number, sent = text): void {
  const length = lengthOf(text);
  if (length < least) throw tooShort(least, sent);
  if (length > most) throw tooLong(most, sent);
}

/** Throws pydantic's refusal of `Field(max_length=max)` when `text` holds more than `max`
 *  characters. */
export function atMost(text: string, max: number): void {
  lengthWithin(text, 0, max);
}

/** The number as it is written: -0 becomes 0. A fraction is refused(NOT_WHOLE); NaN or an
 *  infinity, refused(NOT_FINITE). JSON would have made these null and 0 on their way to the
 *  server; here the value reaches the engine as it was handed, so it is settled first. */
export function wholeNumber(value: number): number {
  if (!Number.isFinite(value)) throw refused(NOT_FINITE);
  if (!Number.isInteger(value)) throw refused(NOT_WHOLE);
  return value === 0 ? 0 : value;
}

/** `Field(ge=0, le=1)` on a float (a backdrop's strength, a way's share), as pydantic words its
 *  refusals. */
export function shareField(value: unknown): number {
  if (typeof value !== "number") throw refused("Input should be a valid number");
  if (!Number.isFinite(value)) throw refused(NOT_FINITE);
  if (value < 0) throw refused("Input should be greater than or equal to 0");
  if (value > 1) throw refused("Input should be less than or equal to 1");
  return value;
}
