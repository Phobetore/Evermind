import { expect, test } from "vitest";
import { isBlind, type Landing } from "./doubles";

/** An end a page put under a key of its own, having looked where the other's goes some time before. */
const end = (page: string, at: number, looked: number | null, seq: number, some: Partial<Landing> = {}): Landing => ({
  key: `spend/2026-11-10/${page}`, page, seq, at, alone: () => true,
  looks: looked === null ? [] : [{ prefix: "spend/2026-11-10/", seq: seq - 1, at: looked }], ...some,
});

test.each<[string, Landing[], boolean]>([
  ["each before the other's line was there, one of them just before she wrote", [end("a", 60_000, 1_000, 8), end("b", 62_000, 58_000, 9, { looks: [{ prefix: "spend/", seq: 7, at: 58_000 }] })], true],
  ["and none of them just before she wrote", [end("a", 60_000, 1_000, 8), end("b", 62_000, 50_000, 9, { looks: [{ prefix: "spend/", seq: 7, at: 50_000 }] })], false],
  ["which her link took some time to carry, left out", [end("a", 60_000, 1_000, 8), end("b", 62_000, 50_000, 9, { looks: [{ prefix: "spend/", seq: 7, at: 50_000 }], carried: () => 8_000 })], true],
  ["but by one who saw the other's line", [end("a", 60_000, 59_000, 8), end("b", 62_000, 61_000, 10)], false],
  ["but by one who never looked", [end("a", 60_000, 59_000, 8), end("b", 62_000, null, 10)], false],
  ["by one page alone", [end("a", 60_000, 59_000, 8), end("a", 61_000, 58_000, 9, { key: "spend/2026-11-10/other", looks: [{ prefix: "spend/", seq: 6, at: 58_000 }] })], false],
])("two ends of a call are let through when two pages put them down %s: %#", (_, ends, through) => {
  expect(isBlind(ends)).toBe(through);
});
