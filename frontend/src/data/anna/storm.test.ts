import { afterAll, afterEach, expect, it, vi } from "vitest";
import { check, storm } from "./fake/storm";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** 200 seeds in the ordinary suite, which they keep under a minute; `STORM_SEEDS=5000` plays more,
 *  for twenty minutes at most, and `STORM_FROM` names the first, to play them in parts. */
const SEEDS = Number(process.env.STORM_SEEDS) || 200;
const FROM = Number(process.env.STORM_FROM) || 1;
const STEPS = 60;
const MOST = 20 * 60_000;

let first: number | null = null;
let played = 0;
let mended = 0;

afterAll(() => {
  if (played < SEEDS) console.log(`storm: ${played} of ${SEEDS} seeds played in twenty minutes`);
  console.log(`storm: ${mended} conversations had a memory pass land inside a cut, read after their next opening`);
});

it("the same seed plays the same storm", async () => {
  const once = await storm(7, STEPS);
  const ops = (result: typeof once) => result.ops.map((o) => `${o.kind}:${o.status}:${o.start}:${o.end}`);
  const one = { store: once.store.dump(), ops: ops(once) };
  vi.restoreAllMocks();
  vi.useRealTimers();
  const twice = await storm(7, STEPS);
  expect({ store: twice.store.dump(), ops: ops(twice) }).toEqual(one);
}, 60_000);

const seeds = Array.from({ length: SEEDS }, (_, i) => FROM + i);

it.for(seeds)("the storm of seed %i keeps every invariant", { timeout: 120_000 }, async (seed, context) => {
  first ??= Date.now();
  if (Date.now() - first > MOST) context.skip();
  try {
    mended += (await check(await storm(seed, STEPS))).mended;
  } finally {
    played++;
  }
});
