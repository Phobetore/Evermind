import { describe, expect, test } from "vitest";
import { isWritable } from "@/engine/text";
import { MAX_VALUE, sizeOf } from "./kv";
import { cost, cut, join } from "./slices";

describe("cutting a text into slices", () => {
  test("the cost of every character is what JSON.stringify writes", () => {
    for (let unit = 0; unit <= 0xffff; unit++) {
      const character = String.fromCharCode(unit);
      // A string alone is written between its two quotes.
      expect(cost(character), `U+${unit.toString(16)}`).toBe(sizeOf(character) - 2);
    }
    expect(cost("😀")).toBe(sizeOf("😀") - 2);
    expect(cost("😀")).toBe(4);
  });

  test("a quote that would push a slice one byte over the cap starts the next slice", () => {
    const slices = cut([["text", "a".repeat(262_124) + '"']]);
    expect(slices).toHaveLength(2);
    expect(sizeOf(slices[0])).toBe(262_143);
    expect(slices[1]).toEqual({ f: "text", s: '"' });
  });

  test("a slice is filled up to the measured cap", () => {
    const slices = cut([["text", "a".repeat(262_125 * 2 + 1)]]);
    expect(slices.map((slice) => slice.s.length)).toEqual([262_125, 262_125, 1]);
    expect(sizeOf(slices[0])).toBe(MAX_VALUE);
  });

  test("no slice passes the cap, whatever its escapes", () => {
    const pieces = ['"', "\\", "\n", "\u0001", "é", "日", "😀", "a", "\t", "\u007f", " "];
    let text = "";
    for (let i = 0; text.length < 900_000; i++) text += pieces[(i * 7 + (i >> 3)) % pieces.length];
    const slices = cut([["text", text], ["read", text.slice(0, 300_000)]]);
    for (const slice of slices) expect(sizeOf(slice)).toBeLessThanOrEqual(MAX_VALUE);
    const whole = join(slices);
    expect(whole.get("text")).toBe(text);
    expect(whole.get("read")).toBe(text.slice(0, 300_000));
  });

  test("a surrogate pair is never cut in two", () => {
    // The pair would start one byte before the cap: it goes whole to the next slice.
    const text = "a".repeat(262_124) + "😀" + "b";
    const slices = cut([["text", text]]);
    expect(slices).toHaveLength(2);
    for (const slice of slices) expect(isWritable(slice.s)).toBe(true);
    expect(slices[1].s).toBe("😀b");
    expect(join(slices).get("text")).toBe(text);
  });

  test("fields follow each other in order, never two in a slice, and an empty one still has its slice", () => {
    const slices = cut([["text", "ab"], ["read", ""], ["other_text", "c"]]);
    expect(slices).toEqual([
      { f: "text", s: "ab" },
      { f: "read", s: "" },
      { f: "other_text", s: "c" },
    ]);
    expect([...join(slices)]).toEqual([["text", "ab"], ["read", ""], ["other_text", "c"]]);
  });
});
