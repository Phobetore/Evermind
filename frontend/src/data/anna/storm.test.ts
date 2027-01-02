import { afterAll, afterEach, expect, it, vi } from "vitest";
import { check, storm, type Links } from "./fake/storm";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** 80 seeds in the ordinary suite, which they keep under a minute; `STORM_SEEDS=1250` plays more,
 *  for twenty minutes at most, `STORM_FROM` names the first, to play them in parts, and
 *  `STORM_LINKS=fast` gives every window a fast link, where odd seeds otherwise play slow ones. */
const ENOUGH = 80;
const SEEDS = Number(process.env.STORM_SEEDS) || ENOUGH;
const FROM = Number(process.env.STORM_FROM) || 1;
const LINKS: Links = process.env.STORM_LINKS === "fast" ? "fast" : "half";
const STEPS = 60;
const MOST = 20 * 60_000;

let first: number | null = null;
let played = 0;
/** Seeds left unplayed because the twenty minutes ran out. */
let cut = 0;
const seen = { owed: 0, inside: 0, runs: 0, takeovers: 0, passes: 0, repeated: 0, echoed: 0, named: 0, acted: 0, echoesShown: 0, dear: 0, thought: 0, noMore: 0, standIn: 0, stopped: 0, lost: 0, foreseen: 0, reread: 0 };
/** What the calls left in Spending, and in how many seeds. */
const COUNTED = ["calls", "lines", "doubles", "clears", "cleared", "full", "condensed", "held", "withCalls", "added", "reported", "energy", "said", "saidLate", "unsaid"] as const;
const spending = { doubleSeeds: 0, ...(Object.fromEntries(COUNTED.map((key) => [key, 0])) as Record<(typeof COUNTED)[number], number>) };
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
    + `${seen.echoed} of more of a reply that first said it again, ${seen.echoesShown} shown to another window as they said it; `
    + `${seen.named} that began with the character's name, ${seen.acted} of more of a reply that went on with its action\n`);
  process.stdout.write(`storm: ${seen.dear} replies refused for their price in the stream and asked no more, ${seen.thought} told that they only thought, ${seen.noMore} that another try would not help; `
    + `${seen.standIn} asked of the model that stands in for one gone from the list; ${seen.stopped} that set off no pass of a memory that had stopped; `
    + `${seen.lost} passes lost with their page, and counted\n`);
  process.stdout.write(`storm: ${seen.foreseen} replies judged by what they were said to take, ${seen.reread} of them read again in part\n`);
  process.stdout.write(`storm: ${spending.calls} calls to a model, ${spending.lines} with a line in Spending as the storm settled, for ${spending.energy.toFixed(1)} Energy, `
    + `${spending.cleared} cleared by ${spending.clears} clears, ${spending.full} writes refused by a full storage, ${spending.condensed} condensations, `
    + `${spending.doubles} ended twice at once (${spending.doubleSeeds} seeds); let through: ${told(excused)}\n`);
  process.stdout.write(`storm: ${spending.said} turns at what the host said they took, ${spending.saidLate} of them stopped by the person; `
    + `${spending.unsaid} worked out though it said it, to a page that did not hear it\n`);
  process.stdout.write(`storm: ${spending.held} totals of a conversation held by a window, ${spending.withCalls} with calls in them, ${spending.added} with one added since they were `
    + `read, ${spending.reported} at an amount the host said; off by what it never heard of: ${told(unheard)}\n`);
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
    seen.dear += checked.dear;
    seen.thought += checked.thought;
    seen.noMore += checked.noMore;
    seen.standIn += checked.standIn;
    seen.stopped += checked.stopped;
    seen.lost += checked.lost;
    seen.foreseen += checked.foreseen;
    seen.reread += checked.reread;
    seen.echoed += checked.echoed;
    seen.named += checked.named;
    seen.acted += checked.acted;
    seen.echoesShown += checked.echoesShown;
    const its = checked.spending;
    for (const key of COUNTED) spending[key] += its[key];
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

// A rule that no seed could break would be held by nothing. Asked of as many as the ordinary suite plays: a
// seed or two played alone rarely land a pass inside a cut.
it.skipIf(SEEDS < ENOUGH)("some seed lands a pass of the memory inside a cut, takes a reply over, pays a pass, stops a reply for its repeat, joins more of a reply that said it again, shows one to another window, takes a name off the head of one, goes on with the action one stopped inside, is refused one for its price, says of one that it only thought, and of another that no more room is to be had, asks the model that stands in for one gone from the list, leaves a memory that failed too often stopped, counts a pass lost with its page, judges a reply by what it was said to take, one that read again what its model had just read among them, clears Spending, condenses a memory, and holds what a conversation has cost, with a call added at an amount the host said, and has a turn, and one stopped, at what the host said it took", () => {
  if (played < SEEDS) return;
  expect(seen.inside).toBeGreaterThan(0);
  expect(seen.takeovers).toBeGreaterThan(0);
  expect(seen.passes).toBeGreaterThan(0);
  expect(seen.repeated).toBeGreaterThan(0);
  expect(seen.echoed).toBeGreaterThan(0);
  expect(seen.named).toBeGreaterThan(0);
  expect(seen.acted).toBeGreaterThan(0);
  expect(seen.echoesShown).toBeGreaterThan(0);
  expect(seen.dear).toBeGreaterThan(0);
  expect(seen.thought).toBeGreaterThan(0);
  expect(seen.noMore).toBeGreaterThan(0);
  expect(seen.standIn).toBeGreaterThan(0);
  expect(seen.stopped).toBeGreaterThan(0);
  expect(seen.lost).toBeGreaterThan(0);
  expect(seen.foreseen).toBeGreaterThan(0);
  expect(seen.reread).toBeGreaterThan(0);
  expect(spending.energy).toBeGreaterThan(0);
  expect(spending.cleared).toBeGreaterThan(0);
  expect(spending.full).toBeGreaterThan(0);
  expect(spending.condensed).toBeGreaterThan(0);
  expect(spending.reported).toBeGreaterThan(0);
  expect(spending.said).toBeGreaterThan(0);
  expect(spending.saidLate).toBeGreaterThan(0);
});
