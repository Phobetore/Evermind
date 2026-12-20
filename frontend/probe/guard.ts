/** What a step of the probe may spend of the person's Energy. Nothing that calls a model leaves
 *  before its worst cost has been shown and confirmed, nor when it would take the session past its
 *  ceiling or leave the balance under a floor. What the session spent is read from the balance, so
 *  that what the edition spends between two steps counts too. */
import { pricesOf } from "@/data/anna/catalog";
import { connect, type AnnaHost, type Catalog } from "@/data/anna/host";
import { amount } from "@/data/anna/model";

/** The worst cost is the price of what is sent and of all that may be written, and half again:
 *  what a call is billed was never seen to match the catalogue's price exactly. */
export const MARGIN = 1.5;
/** Never leave less than this: the person's own use of the platform goes on after the probe. */
export const FLOOR = 200;
/** What a model may write when neither the call nor the catalogue bounds it. */
export const OUTPUT_UNSAID = 65_536;
/** A session's turn sends at least this: the host adds its own prompt to what the page sends. */
export const SESSION_INPUT_MIN = 2_000;
/** The one step that may pass the ceiling: it measures how the host refuses a call it could not pay
 *  for, which it does before any model is asked, so only when its worst cost is past what is left. */
export const PAST_CEILING = "quotaShape";
/** The session's ceiling, and the balance it was set at. */
export const BUDGET = "probe/budget";

/** One call a step makes: the model, the tokens it sends, the most it lets the model write. */
export type Spend = { model: string; input: number; maxTokens?: number; session?: boolean };
export type Budget = { ceiling: number; start: number };

/** The calls of a step: written out, or found on the host's list as it is read now, with what is
 *  typed beside its button; null when the list has no model for them. */
export type Spends = Spend[] | ((catalog: Catalog, input?: string) => Spend[] | null);

/** What a step is run with: the list it was judged on, the calls priced on it, what was typed, and
 *  whether it was let past the ceiling. It makes these calls and no others. */
export type Judged = { catalog: Catalog; spends: Spend[]; input?: string; past: boolean };

/** A step that calls a model. `ifServed`: for `quotaShape`, what it costs if the host serves it;
 *  that step goes unpriced when it is not let past, and its `run` must then send nothing. `input`:
 *  what may be typed beside its button. */
export type ModelStep = {
  name: string;
  spends: Spends;
  ifServed?: Spends;
  input?: string;
  run: (host: AnnaHost, judged: Judged) => Promise<Record<string, unknown>>;
};

export type Refusal = "no model" | "unpriced" | "no balance" | "no ceiling" | "ceiling" | "floor" | "not asked" | "changed" | "busy";
export type Verdict =
  | { go: true; worst: number; shown: number; balance: number; spent: number; past: boolean }
  | { go: false; why: Refusal; worst: number | null; balance: number | null; spent: number | null };
export type Asked = { step: ModelStep; verdict: Verdict; input?: string };

const callsOf = (spends: Spends, catalog: Catalog, input?: string): Spend[] | null =>
  typeof spends === "function" ? spends(catalog, input) : spends;

/** The worst cost of these calls on this list, in Energy; null when one of them is not priced by
 *  the token there. */
export function worstOf(catalog: Catalog, spends: Spend[]): number | null {
  let total = 0;
  for (const spend of spends) {
    const entry = catalog.models.find((model) => model.modelName === spend.model);
    if (!entry) return null;
    const { price_in, price_out } = pricesOf(entry.pricing);
    if (price_in === null || price_out === null) return null;
    const input = spend.session ? Math.max(spend.input, SESSION_INPUT_MIN) : spend.input;
    const output = spend.maxTokens ?? amount(entry.capabilities?.maxOutputTokens) ?? OUTPUT_UNSAID;
    total += (price_in * input + price_out * output) / 1_000_000;
  }
  return total * MARGIN;
}

/** Typed on the page, read on the platform's console: stands in for a balance the host does not say,
 *  for one model step only. It never moves by itself, so a second step judged on it would count
 *  nothing of what the first spent. */
let typed: number | null = null;

export function typeBalance(balance: number | null): void {
  typed = balance !== null && Number.isFinite(balance) && balance >= 0 ? balance : null;
}

/** The list of models and the balance, read now: never a list kept from before. `typed`: the
 *  balance is the one typed, the host saying none. */
async function read(host: AnnaHost): Promise<{ catalog: Catalog; balance: number | null; typed: boolean }> {
  const catalog = await host.llm.catalog();
  const said = amount(catalog.quota?.remainingCU);
  return { catalog, balance: said ?? typed, typed: said === null && typed !== null };
}

export async function balanceNow(): Promise<number | null> {
  return (await read(await connect())).balance;
}

/** What the host says is left, and what was typed for it: the probe's own reading of the balance. */
export async function balances(): Promise<{ said: number | null; typed: number | null }> {
  const catalog = await (await connect()).llm.catalog();
  return { said: amount(catalog.quota?.remainingCU), typed };
}

export async function budget(): Promise<Budget | null> {
  const got = await (await connect()).storage.get({ key: BUDGET });
  const value = got.exists ? (got.value as Partial<Budget> | null) : null;
  const ceiling = amount(value?.ceiling);
  const start = amount(value?.start);
  return ceiling === null || start === null ? null : { ceiling, start };
}

/** The ceiling of this session, from the balance now. Null when there is no balance to start from. */
export async function setCeiling(ceiling: number): Promise<Budget | null> {
  const host = await connect();
  const start = (await read(host)).balance;
  if (start === null || amount(ceiling) === null) return null;
  const set = { ceiling, start };
  await host.storage.set({ key: BUDGET, value: set });
  return set;
}

async function judge(host: AnnaHost, step: ModelStep, input?: string): Promise<{ verdict: Verdict; judged?: Judged; typed?: boolean }> {
  const { catalog, balance, typed: onTyped } = await read(host);
  const spends = callsOf(step.spends, catalog, input);
  const worst = spends === null ? null : worstOf(catalog, spends);
  const refused = (why: Refusal, spent: number | null = null) => ({ verdict: { go: false as const, why, worst, balance, spent } });
  if (spends === null) return refused("no model");
  if (worst === null) return refused("unpriced");
  if (balance === null) return refused("no balance");
  const set = await budget();
  if (set === null) return refused("no ceiling");
  const spent = set.start - balance;
  const ifServed = step.ifServed === undefined ? null : callsOf(step.ifServed, catalog, input);
  const allowedPast = step.name === PAST_CEILING && ifServed !== null;
  const past = allowedPast && worst > MARGIN * balance;
  const go = (shown: number) => ({
    verdict: { go: true as const, worst, shown, balance, spent, past },
    judged: { catalog, spends, ...(input === undefined ? {} : { input }), past },
    typed: onTyped,
  });
  // Within 1.5 times the balance the host could take it to the model: it is not run, so nothing is
  // priced, and it says it skipped.
  if (allowedPast && !past) return go(0);
  // Past the ceiling, what is held to it is what the step costs if the host does serve it.
  const shown = past ? worstOf(catalog, ifServed!) : worst;
  if (shown === null) return refused("unpriced", spent);
  if (balance - shown < FLOOR) return refused("floor", spent);
  if (spent + shown > set.ceiling) return refused("ceiling", spent);
  return go(shown);
}

/** What the first click priced: the calls, whether they were let past, and the cost shown. */
type Priced = { spends: Spend[]; past: boolean; shown: number };

/** Each step allowed by `ask`, with what it priced, until its confirmation: one confirmation each. */
const allowed = new WeakMap<Asked, Priced>();

const callKey = ({ model, input, maxTokens, session }: Spend) =>
  JSON.stringify([model, input, maxTokens ?? null, session ?? false]);

/** Whether the calls judged at the second click are those priced at the first, at no higher cost. */
const unchanged = (priced: Priced, now: Judged, shown: number) =>
  priced.past === now.past && shown <= priced.shown
  && priced.spends.length === now.spends.length && priced.spends.every((spend, i) => callKey(spend) === callKey(now.spends[i]));

/** The first click: the worst cost, judged against the balance now, with what is typed beside the
 *  button, which the confirmation keeps. Nothing is sent. */
export async function ask(step: ModelStep, input?: string): Promise<Asked> {
  const { verdict, judged } = await judge(await connect(), step, input);
  const asked = { step, verdict, ...(input === undefined ? {} : { input }) };
  if (verdict.go && judged) allowed.set(asked, { spends: judged.spends, past: judged.past, shown: verdict.shown });
  return asked;
}

/** A model step between its Confirm and the balance read after its run. What it spends shows in the
 *  balance only once it is over: a second step judged meanwhile would count none of it. */
let running = false;

/** The second click: judged again on the balance read just before, then run, then the balance read
 *  again. Only what `ask` allowed, once, and only the calls it priced at no more than it showed: a
 *  list that changed in between could pick another model, or price the same one higher. One step at
 *  a time; a balance typed by hand is spent by the step it lets run, whether it ends well or not. */
export async function confirm(asked: Asked): Promise<{ verdict: Verdict; result?: Record<string, unknown>; after?: number | null }> {
  const priced = allowed.get(asked);
  allowed.delete(asked);
  if (!priced) {
    return { verdict: { go: false, why: "not asked", worst: null, balance: null, spent: null } };
  }
  // Taken before anything is awaited: two Confirms pressed together cannot both find it free.
  if (running) return { verdict: { go: false, why: "busy", worst: null, balance: null, spent: null } };
  running = true;
  try {
    const host = await connect();
    const { verdict, judged, typed: onTyped } = await judge(host, asked.step, asked.input);
    if (!verdict.go || !judged) return { verdict };
    if (!unchanged(priced, judged, verdict.shown)) {
      return { verdict: { go: false, why: "changed", worst: verdict.worst, balance: verdict.balance, spent: verdict.spent } };
    }
    if (onTyped) typed = null;
    const result = await asked.step.run(host, judged);
    return { verdict, result, after: (await read(host)).balance };
  } finally {
    running = false;
  }
}
