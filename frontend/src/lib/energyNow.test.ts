import type { EnergyAhead } from "@/types";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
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

test("as the page opens, nothing is known, and an edition that says nothing of it never knows", async () => {
  const held = energyNow();
  expect(held.known()).toBe(false);
  held.take(null);
  expect(held.known()).toBe(false);
});
