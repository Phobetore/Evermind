import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { RENEWED_BEFORE_MS } from "./energy";
import { stillSo, watchTerm } from "./useHolding";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
/** The page, on the screen or not, and the time its two clocks say. */
let page: EventTarget & { visibilityState: string };
let mono = 0;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2027, 0, 2, 3), toFake: ["setTimeout", "clearTimeout", "Date"] });
  mono = 0;
  vi.spyOn(performance, "now").mockImplementation(() => mono);
  page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("document", page);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Time goes by, for a page that is awake. */
const pass = (ms: number) => {
  for (let left = ms; left > 0; left -= SECOND) {
    mono += Math.min(left, SECOND);
    vi.advanceTimersByTime(Math.min(left, SECOND));
  }
};
const comeBack = () => page.dispatchEvent(new Event("visibilitychange"));

function watched(holds: number) {
  const on = { renew: vi.fn(), over: vi.fn() };
  return { ...on, term: watchTerm(holds, on) };
}

test("something said is so for as long as it was said to be, by whichever clock went on, and for good where nothing says", () => {
  const [forAWhile, always] = [stillSo(3 * MINUTE), stillSo()];
  pass(3 * MINUTE - SECOND);
  expect([forAWhile(), always()]).toEqual([true, true]);
  pass(SECOND);
  expect([forAWhile(), always()]).toEqual([false, true]);
  const slept = stillSo(3 * MINUTE);
  vi.setSystemTime(Date.now() + 20 * MINUTE);
  expect(slept()).toBe(false);
  const set = stillSo(3 * MINUTE);
  mono += 20 * MINUTE;
  expect(set()).toBe(false);
});

describe("a figure that is so for a while", () => {
  test("is worked out again shortly before its term, once, and is over at it where nothing took its place", () => {
    const { renew, over, term } = watched(3 * MINUTE);
    pass(3 * MINUTE - RENEWED_BEFORE_MS - SECOND);
    expect(renew).not.toHaveBeenCalled();
    pass(SECOND);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(over).not.toHaveBeenCalled();
    expect(term.isOver()).toBe(false);
    pass(RENEWED_BEFORE_MS);
    expect(over).toHaveBeenCalled();
    // The reading under way is not asked again over a slow link, which would begin it anew.
    expect(renew).toHaveBeenCalledTimes(1);
    expect(term.isOver()).toBe(true);
  });

  test("whose place another took is watched no more", () => {
    const { renew, over, term } = watched(MINUTE);
    term.stop();
    pass(2 * MINUTE);
    comeBack();
    expect(renew).not.toHaveBeenCalled();
    expect(over).not.toHaveBeenCalled();
  });

  test.each([["its timers and one clock stood still", 0], ["its other clock did, set back meanwhile", 20 * MINUTE]])("is over as a phone that slept is come back to, though %s, and before anything is asked for on it", (_, moved) => {
    for (const how of ["come back to", "pressed at once"]) {
      const { renew, over, term } = watched(3 * MINUTE);
      // Asleep for twenty minutes: no timer runs.
      if (moved) mono += moved;
      else vi.setSystemTime(Date.now() + 20 * MINUTE);
      if (how === "come back to") comeBack();
      else expect(term.isOver(), how).toBe(true);
      expect(over, how).toHaveBeenCalledTimes(1);
      expect(renew, how).toHaveBeenCalledTimes(1);
      term.stop();
    }
  });

  test("is looked at as the page is come back to, not as it is left, and not worked out again while it is so", () => {
    const { renew, over } = watched(3 * MINUTE);
    pass(MINUTE);
    comeBack();
    expect(renew).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + 5 * MINUTE);
    page.visibilityState = "hidden";
    comeBack();
    expect(over).not.toHaveBeenCalled();
    page.visibilityState = "visible";
    comeBack();
    expect(over).toHaveBeenCalledTimes(1);
  });
});
