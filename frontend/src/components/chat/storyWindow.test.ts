import type { Message } from "@/types";
import { describe, expect, test } from "vitest";
import { DRAWN, around, fromStart, lastDrawn, rangeOf, withEarlier, withLater } from "./storyWindow";

/** A story of `count` messages whose positions start at `first`, as a branch's or a cut story's may. */
function story(count: number, first = 0): Message[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `m${first + i}`, conversation_id: "c", role: i % 2 ? "user" : "assistant", content: `Message ${first + i}`,
    variants: [`Message ${first + i}`], active_index: 0, position: first + i, meta: {}, created_at: "",
  }));
}

const long = story(201);

describe("a story opened with nothing asked", () => {
  test("draws its last hundred messages, and follows its end", () => {
    expect(rangeOf(long, { first: null, last: null })).toEqual({ from: 101, to: 201, atEnd: true, held: false });
  });

  test("a short one is drawn whole", () => {
    expect(rangeOf(story(12), { first: null, last: null })).toEqual({ from: 0, to: 12, atEnd: true, held: false });
  });

  test("once its first message is held, one that comes after the end is drawn with the rest, and none goes from the top", () => {
    const held = { first: 101, last: null };
    expect(rangeOf(long, held)).toEqual({ from: 101, to: 201, atEnd: true, held: true });
    expect(rangeOf(story(203), held)).toEqual({ from: 101, to: 203, atEnd: true, held: true });
  });

  test("a first message the story no longer reaches, cut on another device, gives its last hundred again", () => {
    expect(rangeOf(story(60), { first: 101, last: null })).toEqual({ from: 0, to: 60, atEnd: true, held: false });
  });
});

describe("a window followed at the story's foot", () => {
  test("keeps to the last hundred messages as turns come", () => {
    const grown = { first: 101, last: null };
    expect(lastDrawn(story(207), grown)).toEqual({ first: 107, last: null });
    expect(rangeOf(story(207), lastDrawn(story(207), grown))).toEqual({ from: 107, to: 207, atEnd: true, held: true });
  });

  test("brought to the end from the start, drops the messages before the last hundred", () => {
    expect(lastDrawn(long, { first: 0, last: null })).toEqual({ first: 101, last: null });
  });

  test("of a hundred messages or fewer, or stopping before the end, is left as it is", () => {
    const held = { first: 101, last: null };
    expect(lastDrawn(long, held)).toBe(held);
    const start = fromStart(long);
    expect(lastDrawn(story(250), start)).toBe(start);
    const whole = { first: 0, last: null };
    expect(lastDrawn(story(40), whole)).toBe(whole);
  });
});

describe("a window that stops before the end", () => {
  const start = fromStart(long);

  test("Go to the start draws the first hundred messages, short of the end", () => {
    expect(start).toEqual({ first: 0, last: DRAWN - 1 });
    expect(rangeOf(long, start)).toEqual({ from: 0, to: 100, atEnd: false, held: true });
  });

  test("a message that comes after the story's end is not drawn into it", () => {
    expect(rangeOf(story(205), start)).toEqual({ from: 0, to: 100, atEnd: false, held: true });
  });

  test("the following messages come a hundred at a time, and the window follows the end once it reaches it", () => {
    const next = withLater(long, start);
    expect(next).toEqual({ first: 0, last: 199 });
    expect(rangeOf(long, next).atEnd).toBe(false);
    const last = withLater(long, next);
    expect(last).toEqual({ first: 0, last: null });
    expect(rangeOf(long, last)).toEqual({ from: 0, to: 201, atEnd: true, held: true });
  });

  test("the earlier messages come a hundred at a time, and keep where the window ends", () => {
    const middle = around(long, 150);
    expect(withEarlier(long, middle)).toEqual({ first: Math.max(0, middle.first! - DRAWN), last: middle.last });
    expect(withEarlier(long, { first: 30, last: 129 })).toEqual({ first: 0, last: 129 });
  });

  test("on a story of a hundred messages or fewer, the start is the whole of it, and it follows the end", () => {
    expect(fromStart(story(40))).toEqual({ first: 0, last: null });
  });

  test("a cut story whose end comes inside the window reaches its end", () => {
    expect(rangeOf(story(70), start)).toEqual({ from: 0, to: 70, atEnd: true, held: true });
  });

  test("a window whose every message went, others coming after them, draws those rather than nothing", () => {
    const after = [...story(50), ...story(100, 200)];
    expect(rangeOf(after, { first: 100, last: 150 })).toEqual({ from: 50, to: 150, atEnd: true, held: true });
  });
});

describe("a window around a message", () => {
  test("draws a hundred messages with it in their middle", () => {
    expect(around(long, 3)).toEqual({ first: 0, last: 99 });
    expect(around(long, 120)).toEqual({ first: 70, last: 169 });
  });

  test("near the end, the last hundred, following the end", () => {
    expect(around(long, 195)).toEqual({ first: 101, last: null });
  });

  test("by the positions, which a story may start past zero", () => {
    const branch = story(150, 1000);
    expect(around(branch, 10)).toEqual({ first: 1000, last: 1099 });
    expect(rangeOf(branch, around(branch, 10))).toEqual({ from: 0, to: 100, atEnd: false, held: true });
  });
});
