import { afterAll, afterEach, expect, it, vi } from "vitest";
import { check, storm, type Links } from "./fake/storm";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** 100 seeds in the ordinary suite, which they keep under a minute; `STORM_SEEDS=1250` plays more,
 *  for twenty minutes at most, `STORM_FROM` names the first, to play them in parts, and
 *  `STORM_LINKS=fast` gives every window a fast link, where odd seeds otherwise play slow ones. */
const SEEDS = Number(process.env.STORM_SEEDS) || 100;
const FROM = Number(process.env.STORM_FROM) || 1;
const LINKS: Links = process.env.STORM_LINKS === "fast" ? "fast" : "half";
const STEPS = 60;
const MOST = 20 * 60_000;

let first: number | null = null;
let played = 0;
/** Seeds left unplayed because the twenty minutes ran out. */
let cut = 0;
const seen = { owed: 0, inside: 0, runs: 0, takeovers: 0, passes: 0, repeated: 0, echoed: 0, echoesShown: 0, capped: 0, spent: 0 };
/** What the calls left in Spending, and in how many seeds. */
const spending = { calls: 0, doubles: 0, doubleSeeds: 0, clears: 0, cleared: 0, full: 0, held: 0, energy: 0 };
const excused = new Map<string, [calls: number, seeds: number]>();
const unheard = new Map<string, [totals: number, seeds: number]>();
const add = (to: Map<string, [number, number]>, some: ReadonlyMap<string, number>) => {
  for (const [why, n] of some) to.set(why, [(to.get(why)?.[0] ?? 0) + n, (to.get(why)?.[1] ?? 0) + 1]);
};
const told = (some: ReadonlyMap<string, [number, number]>) =>
  [...some].sort(([a], [b]) => (a < b ? -1 : 1)).map(([why, [n, its]]) => `${why} ${n} (${its} seeds)`).join(", ") || "none";

// Written straight out: the runner keeps quiet what a test that passes prints on the console.
afterAll(() => {
  if (cut) process.stdout.write(`storm: ${played} of ${SEEDS} seeds played in twenty minutes\n`);
  process.stdout.write(`storm: ${seen.inside} cuts had a memory pass land inside them, owed by the story they wrote; `
    + `${seen.owed} conversations owed it when the storm ended\n`);
  process.stdout.write(`storm: ${seen.runs} replies sent to the host, ${seen.takeovers} taken over by another page, `
    + `${seen.passes} passes of the memory paid\n`);
  process.stdout.write(`storm: ${seen.repeated} versions kept of a reply stopped for repeating itself, `
    + `${seen.echoed} of more of a reply that first said it again, ${seen.echoesShown} shown to another window as they said it\n`);
  process.stdout.write(`storm: ${seen.capped} replies refused for their price in the stream and asked once more under a ceiling, `
    + `${seen.spent} told that more Energy is needed\n`);
  process.stdout.write(`storm: ${spending.calls} calls in Spending, for ${spending.energy.toFixed(1)} Energy, ${spending.cleared} cleared by ${spending.clears} clears, `
    + `${spending.full} writes refused by a full storage, `
    + `${spending.doubles} ended twice at once (${spending.doubleSeeds} seeds); let through: ${told(excused)}\n`);
  process.stdout.write(`storm: ${spending.held} totals of a conversation held by a window, off by what it never heard of: ${told(unheard)}\n`);
});

it("the same seed plays the same storm", async () => {
  const once = await storm(7, STEPS, { links: LINKS });
  const ops = (result: typeof once) => result.ops.map((o) => `${o.kind}:${o.status}:${o.start}:${o.end}`);
  const one = { store: once.store.dump(), ops: ops(once) };
  vi.restoreAllMocks();
  vi.useRealTimers();
  const twice = await storm(7, STEPS, { links: LINKS });
  expect({ store: twice.store.dump(), ops: ops(twice) }).toEqual(one);
}, 60_000);

const seeds = Array.from({ length: SEEDS }, (_, i) => FROM + i);

it.for(seeds)("the storm of seed %i keeps every invariant", { timeout: 120_000 }, async (seed, context) => {
  first ??= Date.now();
  if (Date.now() - first > MOST) {
    cut++;
    context.skip();
  }
  try {
    const result = await storm(seed, STEPS, { links: LINKS });
    seen.inside += result.inside;
    const checked = await check(result);
    seen.owed += checked.owed;
    seen.runs += checked.runs;
    seen.takeovers += checked.takeovers;
    seen.passes += checked.passes;
    seen.repeated += checked.repeated;
    seen.capped += checked.capped;
    seen.spent += checked.spent;
    seen.echoed += checked.echoed;
    seen.echoesShown += checked.echoesShown;
    const its = checked.spending;
    for (const key of ["calls", "doubles", "clears", "cleared", "full", "held", "energy"] as const) spending[key] += its[key];
    if (its.doubles) spending.doubleSeeds++;
    add(excused, its.excused);
    add(unheard, its.unheard);
  } finally {
    played++;
  }
});

// After the seeds: a run cut short by its twenty minutes did not play what it was asked to, and is
// no pass.
it("every seed asked for was played", () => {
  expect(cut, "seeds left unplayed when the twenty minutes ran out").toBe(0);
});

// A rule that no seed could break would be held by nothing. Asked of a hundred seeds or more: a
// seed or two played alone rarely land a pass inside a cut.
it.skipIf(SEEDS < 100)("some seed lands a pass of the memory inside a cut, takes a reply over, pays a pass, stops a reply for its repeat, joins more of a reply that said it again, shows one to another window, asks one refused for its price once more, says more Energy is needed when it only thought, clears Spending and holds what a conversation has cost", () => {
  if (played < SEEDS) return;
  expect(seen.inside).toBeGreaterThan(0);
  expect(seen.takeovers).toBeGreaterThan(0);
  expect(seen.passes).toBeGreaterThan(0);
  expect(seen.repeated).toBeGreaterThan(0);
  expect(seen.echoed).toBeGreaterThan(0);
  expect(seen.echoesShown).toBeGreaterThan(0);
  expect(seen.capped).toBeGreaterThan(0);
  expect(seen.spent).toBeGreaterThan(0);
  expect(spending.energy).toBeGreaterThan(0);
  expect(spending.cleared).toBeGreaterThan(0);
  expect(spending.full).toBeGreaterThan(0);
  expect(spending.held).toBeGreaterThan(0);
});
