import { describe, expect, it } from "vitest";
import { translatorFor } from "@/i18n/variant";
import { replyWith } from "./energy";
import { energyLeft, redoInAll, replyInAll } from "./energySaid";

describe("what is left, as the page says it", () => {
  it("is rounded down, so that it never looks like enough for what it is not", () => {
    const said: [number, string][] = [
      [0, "0"], [-1, "0"], [0.004, "0"], [0.05, "0.05"], [0.199, "0.19"], [0.29, "0.29"], [1.5, "1.50"], [9.999, "9.99"], [10, "10"], [12.99, "12"], [983.42, "983"], [1_204.5, "1,204"],
    ];
    for (const [value, text] of said) expect(energyLeft(value, "en", translatorFor("en", "anna")), String(value)).toBe(`${text}\u00a0Energy`);
    expect(energyLeft(0.199, "fr", translatorFor("fr", "anna"))).toBe("0,19\u00a0Energy");
  });
});

describe("a reply with all it sets off", () => {
  const typing = { price: 0.0001, ratio: 1, room: 1_000, story: 0 };
  const none = { likely: 0, most: 0 };
  const ahead = { reply: { likely: 0.2, most: 0.4 }, typing, memory: null, pen: none, remember: null, condense: null };

  it("counts the update of the memory where the reply sets one off, and what is typed", () => {
    expect(replyInAll(ahead)).toEqual(ahead.reply);
    expect(replyInAll({ ...ahead, memory: { likely: 0.18, most: 0.5 } })).toEqual({ likely: 0.38, most: 0.9 });
    const typed = "x".repeat(700);
    expect(replyInAll(ahead, typed)).toEqual(replyWith(ahead, typed));
    expect(replyInAll(ahead, typed).likely).toBeGreaterThan(0.2);
  });

  it("is less for the last one written again, whose prompt its model may have just read, and as much where nothing says so", () => {
    expect(redoInAll(ahead)).toEqual(ahead.reply);
    const redo = { likely: 0.05, most: 0.35 };
    expect(redoInAll({ ...ahead, redo })).toEqual(redo);
    const both = redoInAll({ ...ahead, redo, memory: { likely: 0.18, most: 0.5 } });
    expect(both.likely).toBeCloseTo(0.23, 9);
    expect(both.most).toBeCloseTo(0.85, 9);
  });
});
