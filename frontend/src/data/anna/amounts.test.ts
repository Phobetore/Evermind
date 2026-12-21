import { describe, expect, test } from "vitest";
import { Sum, sumUp, type Exact } from "./amounts";
import { prng } from "./fake/storm";

/** What calls cost at prices with decimals, from a seed: a few, or a year of them. */
function drawn(seed: number): number[] {
  const rng = prng(seed);
  const prices = [[0.0295, 0.4375], [129, 405], [0.5, 1.5], [12.5, 62.35]].slice(Math.floor(rng() * 4));
  return Array.from({ length: seed % 10 ? 3 + Math.floor(rng() * 200) : 20_000 }, () => {
    const [read, wrote] = prices[Math.floor(rng() * prices.length)];
    return (Math.floor(1 + rng() * 6_000) * read + Math.floor(rng() * 900) * wrote) / 1e6;
  });
}

// Every amount here is a whole number of these.
const FINE = 2 ** 120;
const trueSum = (amounts: number[]) => Number(amounts.reduce((sum, amount) => sum + BigInt(amount * FINE), 0n)) / FINE;
const plain = (amounts: number[]) => amounts.reduce((sum, amount) => sum + amount, 0);

describe("amounts added up", () => {
  test("come to the true sum, to the nearest number, where a plain sum does not", () => {
    let off = 0;
    for (let seed = 1; seed <= 100; seed++) {
      const amounts = drawn(seed);
      expect(sumUp(amounts), `seed ${seed}`).toBe(trueSum(amounts));
      if (plain(amounts) !== trueSum(amounts)) off++;
    }
    expect(off).toBeGreaterThan(50);
  });

  test("come to the same in whatever order they are read", () => {
    for (let seed = 1; seed <= 100; seed++) {
      const amounts = drawn(seed);
      const order = prng(-seed);
      const shuffled = amounts.map((amount) => [order(), amount]).sort(([a], [b]) => a - b).map(([, amount]) => amount);
      expect(sumUp(shuffled), `seed ${seed}`).toBe(sumUp(amounts));
      expect(sumUp([...amounts].sort((a, b) => a - b)), `seed ${seed}`).toBe(sumUp([...amounts].sort((a, b) => b - a)));
    }
  });

  test("come to the same once some were added up apart and kept, where rounded sums of them do not", () => {
    let off = 0;
    for (let seed = 1; seed <= 100; seed++) {
      const amounts = drawn(seed);
      const keys: Exact[] = [];
      for (let from = 0; from < amounts.length; from += 7) {
        const key = new Sum();
        for (const amount of amounts.slice(from, from + 7)) key.add(amount);
        keys.push(JSON.parse(JSON.stringify(key.exact)));
      }
      const all = new Sum();
      for (const key of keys) all.addExact(key);
      expect(all.total, `seed ${seed}`).toBe(trueSum(amounts));
      if (sumUp(keys.map(([sum]) => sum)) !== trueSum(amounts)) off++;
    }
    expect(off).toBeGreaterThan(0);
  });

  test("come to nothing when there is none", () => {
    expect(sumUp([])).toBe(0);
  });
});
