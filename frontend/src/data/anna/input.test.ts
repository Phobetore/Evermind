import { describe, expect, test } from "vitest";
import { HALF_CHARACTER, NOT_FINITE, NOT_WHOLE, atMost, checkWritable, refused, wholeNumber } from "./input";

describe("what a request may hold", () => {
  test("a lone surrogate is refused at any depth, keys included, with the server's sentence", () => {
    for (const value of ["\ud800", ["ok", { a: ["\udc00"] }], { "\ud800": 1 }]) {
      expect(() => checkWritable(value)).toThrow(
        expect.objectContaining({ status: 422, message: HALF_CHARACTER }),
      );
    }
  });

  test("half of an emoji at the end of a text is refused", () => {
    expect(() => checkWritable("a\ud83d")).toThrow(
      expect.objectContaining({ status: 422, message: HALF_CHARACTER }),
    );
  });

  test("a whole emoji, and values without text, pass", () => {
    for (const value of ["😀", { a: [1, true, null] }, []]) {
      expect(checkWritable(value)).toBeUndefined();
    }
  });
});

describe("whole numbers", () => {
  test("a fraction is refused with pydantic's sentence", () => {
    for (const value of [0.5, 24.5]) {
      expect(() => wholeNumber(value)).toThrow(
        expect.objectContaining({ status: 422, message: NOT_WHOLE }),
      );
    }
  });

  test("NaN and the infinities are refused as numbers that are not finite", () => {
    for (const value of [NaN, Infinity, -Infinity]) {
      expect(() => wholeNumber(value)).toThrow(
        expect.objectContaining({ status: 422, message: NOT_FINITE }),
      );
    }
  });

  test("minus zero is written zero, and a whole number is kept as it is", () => {
    expect(Object.is(wholeNumber(-0), 0)).toBe(true);
    expect(wholeNumber(2)).toBe(2);
    expect(wholeNumber(2 ** 53 - 1)).toBe(2 ** 53 - 1);
  });
});

describe("lengths", () => {
  test("a text over its length is refused with pydantic's sentence, counted in characters as Python counts them", () => {
    expect(() => atMost("a".repeat(3), 2)).toThrow(
      expect.objectContaining({ status: 422, message: "String should have at most 2 characters" }),
    );
    expect(atMost("\u{1F600}\u{1F600}", 2)).toBeUndefined();
  });
});

test("a refusal is the DataError a 422 gives in the self-hosted source", () => {
  const error = refused(NOT_WHOLE);
  expect(error).toMatchObject({ name: "DataError", status: 422, message: NOT_WHOLE });
  expect(error.kind).toBeUndefined();
});
