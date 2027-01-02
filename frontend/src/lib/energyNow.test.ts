import type { EnergyAhead } from "@/types";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { energyNow } from "./energyNow";
import { HELD_MOST_MS } from "./useCounting";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const ahead = (likely: number) => ({ reply: { likely, most: likely * 2 } }) as EnergyAhead;

/** What a press is given, and when. */
function press(held: ReturnType<typeof energyNow>) {
  const got: (number | null)[] = [];
  void held.now().then((figures) => got.push(figures && figures.reply.likely));
  return got;
}

test("a press goes by what was last worked out, at once, for as long as nothing it reads has changed", async () => {
  const held = energyNow();
  held.take(ahead(1));
  expect(held.known()).toBe(true);
  const got = press(held);
  await vi.advanceTimersByTimeAsync(0);
  expect(got).toEqual([1]);
});

test("one made after a change waits for what is worked out from it, each of them, and never for longer than the buttons do", async () => {
  const held = energyNow();
  held.take(ahead(1));
  held.moved();
  expect(held.known()).toBe(false);
  const presses = [press(held), press(held)];
  await vi.advanceTimersByTimeAsync(5_000);
  expect(presses).toEqual([[], []]);
  held.take(ahead(2));
  await vi.advanceTimersByTimeAsync(0);
  expect(presses).toEqual([[2], [2]]);

  // From the change, not from the press, nor from another change made meanwhile.
  held.moved();
  await vi.advanceTimersByTimeAsync(10_000);
  held.moved();
  const late = press(held);
  await vi.advanceTimersByTimeAsync(HELD_MOST_MS - 10_000 - 1);
  expect(late).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(late).toEqual([null]);
  // Nobody can say by then: the next press is told so at once.
  await vi.advanceTimersByTimeAsync(60_000);
  const later = press(held);
  await vi.advanceTimersByTimeAsync(0);
  expect(later).toEqual([null]);
  held.take(ahead(3));
  const after = press(held);
  await vi.advanceTimersByTimeAsync(0);
  expect(after).toEqual([3]);
});

test("the end of one figure is not that of another that took its place", async () => {
  const held = energyNow();
  const before = ahead(1);
  held.take(before);
  held.take(ahead(2));
  held.moved(before);
  const got = press(held);
  await vi.advanceTimersByTimeAsync(0);
  expect(got).toEqual([2]);
  held.take(before);
  held.moved(before);
  expect(held.known()).toBe(false);
});

describe("a change on its way", () => {
  /** A change that is kept or refused when told to, and how many times it had what is taken worked out again. */
  function change(held: ReturnType<typeof energyNow>) {
    let end: { keep: () => void; refuse: () => void };
    const again = vi.fn();
    const landed = held.during(() => new Promise<string>((resolve, reject) => {
      end = { keep: () => resolve("kept"), refuse: () => reject(new Error("refused")) };
    }), again);
    return { ...end!, again, landed };
  }

  test("has nobody go by what was known before it, nor by what was read before it landed", async () => {
    const held = energyNow();
    held.take(ahead(1));
    const before = held.asOf();
    const { keep, landed, again } = change(held);
    expect(held.known()).toBe(false);
    expect(held.changing()).toBe(true);
    const got = press(held);
    // Read before it left, then while it is on its way.
    expect(held.take(ahead(1), before)).toBe(false);
    const meanwhile = held.asOf();
    expect(held.take(ahead(1), meanwhile)).toBe(false);
    keep();
    await expect(landed).resolves.toBe("kept");
    expect(held.changing()).toBe(false);
    expect(held.take(ahead(1), meanwhile)).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(got).toEqual([]);
    // Whoever made it has it worked out again once it is kept.
    expect(again).not.toHaveBeenCalled();
    expect(held.take(ahead(2), held.asOf())).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(got).toEqual([2]);
  });

  test("that is refused has it worked out again, as the one who made it knows it was", async () => {
    const held = energyNow();
    held.take(ahead(1));
    const { refuse, landed, again } = change(held);
    const caught = landed.catch((error: Error) => error.message);
    refuse();
    await expect(caught).resolves.toBe("refused");
    expect(again).toHaveBeenCalledTimes(1);
    expect(held.take(ahead(1))).toBe(true);
  });

  test("that is never answered is waited for as long as a press may be: it is worked out again then to be said, and no press goes by that, as it may still land", async () => {
    const held = energyNow();
    held.take(ahead(1));
    await vi.advanceTimersByTimeAsync(5_000);
    const { keep, landed, again } = change(held);
    const got = press(held);
    await vi.advanceTimersByTimeAsync(HELD_MOST_MS - 1);
    expect({ got, again: again.mock.calls.length, changing: held.changing() }).toEqual({ got: [], again: 0, changing: true });
    await vi.advanceTimersByTimeAsync(1);
    expect({ got, again: again.mock.calls.length, changing: held.changing() }).toEqual({ got: [null], again: 1, changing: false });
    const late = held.asOf();
    expect(held.take(ahead(1), late)).toBe(true);
    expect(held.known()).toBe(false);
    const later = press(held);
    await vi.advanceTimersByTimeAsync(0);
    expect(later).toEqual([null]);
    keep();
    await landed;
    expect(held.take(ahead(1), late)).toBe(false);
    expect(held.take(ahead(2))).toBe(true);
    expect(held.known()).toBe(true);
  });

  test("is over only once every other is", async () => {
    const held = energyNow();
    const [one, other] = [change(held), change(held)];
    one.keep();
    await one.landed;
    expect(held.changing()).toBe(true);
    expect(held.take(ahead(1))).toBe(false);
    other.keep();
    await other.landed;
    expect(held.take(ahead(1))).toBe(true);
  });
});

test("the minutes of a figure that end make no reading under way one of before a change", async () => {
  const held = energyNow();
  const before = ahead(1);
  held.take(before);
  const reading = held.asOf();
  held.moved(before);
  expect(held.take(ahead(2), reading)).toBe(true);
});

test("a press made once nobody could say any more waits a moment for what has just been asked for again", async () => {
  const held = energyNow();
  await vi.advanceTimersByTimeAsync(60_000);
  const got: unknown[] = [];
  void held.now(1_000).then((figures) => got.push(figures));
  await vi.advanceTimersByTimeAsync(999);
  expect(got).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(got).toEqual([null]);
});

test("as the page opens, nothing is known, and an edition that says nothing of it never knows", async () => {
  const held = energyNow();
  expect(held.known()).toBe(false);
  held.take(null);
  expect(held.known()).toBe(false);
});
