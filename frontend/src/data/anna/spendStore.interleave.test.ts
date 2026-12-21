import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { spendStorm } from "./fake/spendStorm";

/** 200 seeds in the ordinary suite, which they keep under thirty seconds; `SPEND_SEEDS=5000` plays more,
 *  and `SPEND_FROM` names the first. */
const SEEDS = Number(process.env.SPEND_SEEDS) || 200;
const FROM = Number(process.env.SPEND_FROM) || 1;

const zoneBefore = process.env.TZ;
beforeAll(() => void (process.env.TZ = "Europe/Paris"));
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const seen = { calls: 0, takeovers: 0, doubles: 0, cleared: 0, full: 0, late: 0, hung: 0 };
// Written straight out: the runner keeps quiet what a test that passes prints on the console.
afterAll(() => {
  if (zoneBefore === undefined) delete process.env.TZ;
  else process.env.TZ = zoneBefore;
  process.stdout.write(`spending storm: ${SEEDS} seeds, ${seen.calls} calls, ${seen.takeovers} taken over, ${seen.cleared} cleared, ${seen.full} clears on a full storage, `
    + `${seen.late} writes that landed once given up, ${seen.hung} after twenty minutes, ${seen.doubles} calls ended twice at once\n`);
});

it("the same seed plays the same storm", async () => {
  const said: string[][] = [[], []];
  for (const lines of said) {
    await spendStorm(7, (line) => lines.push(line));
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
  expect(said[0].length).toBeGreaterThan(20);
  expect(said[1]).toEqual(said[0]);
});

it.for(Array.from({ length: SEEDS }, (_, n) => FROM + n))("no line of Spending is lost, counted twice or added up wrong in the storm of seed %i", { timeout: 60_000 }, async (seed) => {
  const { violations, ...told } = await spendStorm(seed);
  for (const key of Object.keys(seen) as (keyof typeof seen)[]) seen[key] += told[key];
  expect(violations).toEqual([]);
});

// A rule no seed could break would be held by nothing.
it.skipIf(SEEDS < 200)("the storms take calls over, clear some, and let writes land once given up", () => {
  expect(seen.takeovers).toBeGreaterThan(100);
  expect(seen.cleared).toBeGreaterThan(100);
  expect(seen.full).toBeGreaterThan(40);
  expect(seen.late).toBeGreaterThan(20);
  expect(seen.hung).toBeGreaterThan(5);
});
