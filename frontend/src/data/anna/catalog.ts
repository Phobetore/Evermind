/** The host's list of its models: what each takes of the person's Energy, reads and writes at most, which one is
 *  asked for, and what is left of that Energy. Read through one door, once an hour at most but for a balance asked for
 *  fresh, and only by whoever asks. A list kept is given at once, and read again behind: only a page that has none
 *  waits for it. One that cannot be read fails nothing: our model is then asked for, and foreseen, by what the list
 *  said of it once (`FALLBACK`). */
import { isRecord } from "@/engine/llmJson";
import { DataError } from "../errors";
import { FALLBACK, FALLBACK_AGAIN } from "./fallback";
import { connect, mono, type Catalog, type CatalogEntry } from "./host";
import { amount, count, DEFAULT_MODEL, HOST_WINDOW, type Limits } from "./model";

/** A list is read again after this long: prices rarely move, and reading them is one more trip. */
export const CATALOG_FRESH_MS = 60 * 60_000;
/** After a list that could not be read, none is asked for again before this: each call to a model
 *  would otherwise ask for it twice, of a host that has none to give. */
export const CATALOG_RETRY_MS = 60_000;
/** A list that does not come in this long counts as one that could not be read. */
export const CATALOG_WAIT_MS = 30_000;
/** What is left moves with each call to a model, where prices do not: asked for fresh, it is read again after this
 *  long, and never twice within it. */
export const BALANCE_FRESH_MS = 60_000;
/** How long an amount said ahead waits for its price: the page says that it is working it out meanwhile. */
export const FORECAST_WAIT_MS = 2_000;

/** What a model of the list takes, in Energy a million tokens, both null when the list does not
 *  price it so; the name it shows; and the most tokens it reads and writes, null when it does not say. */
export type Listed = {
  price_in: number | null; price_out: number | null; name: string | null; window: number | null; output: number | null;
};
/** Both halves of a price, in Energy a million tokens; and `price_again`, what is taken for a token the model has just read,
 *  which the list does not say: as much as any other while nothing does. */
export type Price = { price_in: number; price_out: number; price_again?: number };
/** `standIn`: the model asked for once ours has left the list; null when none can be. */
type List = { models: Map<string, Listed>; standIn: string | null; remainingCU: number | null };

let last: List | null = null;
/** When to read it again, and when it was last asked for, by this page's monotonic clock. */
let due = -Infinity;
let askedAt = -Infinity;
let reading: Promise<void> | null = null;

/** What was said of each model an action was foreseen for, since the list was last read: what a new one may move. */
const said = new Map<string, string>();
const saying = (model: string): string => JSON.stringify([askedNow(), limitsNow(model), priceFor(model)]);

const hearers = new Set<() => void>();

/** Told when a list read moves what was said of an action: one that comes late, after the price kept had been said, or one that
 *  changes the price, the model asked for or what it may be sent. Gives back what stops the telling. */
export function onPrices(hear: () => void): () => void {
  const own = () => hear();
  hearers.add(own);
  return () => void hearers.delete(own);
}

/** The prices of an entry, only when it says they are for a million tokens: a medium is priced by
 *  the image or by the second. One price alone prices nothing. */
export function pricesOf(pricing: unknown): Pick<Listed, "price_in" | "price_out"> {
  const none = { price_in: null, price_out: null };
  if (!isRecord(pricing)) return none;
  // Its unit named beside them, or over them: how the host writes it was never noted down.
  const beside = pricing.unit === "per_million_tokens" || pricing.per_million_tokens === true;
  const said = beside ? pricing : pricing.per_million_tokens;
  if (!isRecord(said)) return none;
  const price_in = amount(said.inputCU);
  const price_out = amount(said.outputCU);
  return price_in === null || price_out === null ? none : { price_in, price_out };
}

/** The least a model that stands in for ours writes at once: an update of the memory is cut, and unreadable, in less. */
const LEAST_OUTPUT = 2_048;
/** A story is read far more than it is written: about fifteen tokens read for one written. */
const READ_FOR_ONE = 15;

/** A size the list says: a whole number, above 0. */
const sizeOf = (value: unknown) => count(value) || null;

/** Whether the list says that a model writes, and that its thinking stops when it is asked to: it would be paid for at
 *  every reply. The list marks two models that draw as writing text, and nothing in it says otherwise outright; what
 *  sets them apart is that they never think, where every one that writes can. So one that writes and never thinks
 *  would be passed over with them: it costs a choice, never the person's Energy. */
function onlyWrites({ serviceTypes, capabilities }: Partial<CatalogEntry>): boolean {
  const thinking = isRecord(capabilities) && isRecord(capabilities.thinking) ? capabilities.thinking : {};
  return Array.isArray(serviceTypes) && serviceTypes.length === 1 && serviceTypes[0] === "text"
    && thinking.supported === true && thinking.canDisable === true;
}

/** What a model takes for a story, to be weighed against another; null for one never asked for in place of ours: it reads
 *  or writes too little, or has no price, or a half of one at nothing, which may be a figure the list only left out. */
function weightOf(entry: Partial<CatalogEntry>, { price_in, price_out, window, output }: Listed): number | null {
  if (!price_in || !price_out || (window ?? 0) < HOST_WINDOW || (output ?? 0) < LEAST_OUTPUT || !onlyWrites(entry)) return null;
  return READ_FOR_ONE * price_in + price_out;
}

function listOf(got: Catalog): List {
  if (!isRecord(got) || !Array.isArray(got.models)) throw new Error("The host gave no list of models.");
  const models = new Map<string, Listed>();
  let standIn: { name: string; weight: number } | null = null;
  for (const entry of got.models as unknown[]) {
    if (!isRecord(entry) || typeof entry.modelName !== "string" || !entry.modelName) continue;
    const can = isRecord(entry.capabilities) ? entry.capabilities : {};
    const listed: Listed = {
      ...pricesOf(entry.pricing), name: typeof entry.displayName === "string" && entry.displayName ? entry.displayName : null,
      window: sizeOf(can.contextLength), output: sizeOf(can.maxOutputTokens),
    };
    models.set(entry.modelName, listed);
    const weight = weightOf(entry, listed);
    if (weight !== null && (standIn === null || weight < standIn.weight)) standIn = { name: entry.modelName, weight };
  }
  // A list that names no model says nothing of them: what the last one said of them still stands.
  const known = models.size > 0 || last === null ? { models, standIn: standIn?.name ?? null } : last;
  return { models: known.models, standIn: known.standIn, remainingCU: isRecord(got.quota) ? amount(got.quota.remainingCU) : null };
}

async function read(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let next = CATALOG_RETRY_MS;
  try {
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("The list of models did not come.")), CATALOG_WAIT_MS);
    });
    last = listOf(await Promise.race([connect().then((host) => host.llm.catalog()), late]));
    next = CATALOG_FRESH_MS;
    const moved = [...said].some(([model, before]) => saying(model) !== before);
    if (moved) {
      said.clear();
      for (const hear of [...hearers]) hear();
    }
  } catch {
    // What the list said last still stands.
  } finally {
    clearTimeout(timer);
    askedAt = mono();
    due = askedAt + next;
  }
}

const readAgain = () => (reading ??= read().finally(() => (reading = null)));

async function list(): Promise<List | null> {
  if (mono() >= due) void readAgain();
  if (last === null) await reading;
  return last;
}

/** A model in the list last read, by its name there, or by the part after its last slash, as a name served may carry its
 *  maker's. */
const inList = (model: string): Listed | null =>
  last?.models.get(model) ?? last?.models.get(model.slice(model.lastIndexOf("/") + 1)) ?? null;

/** What the list says of the model the host served. Null for one it does not name, or with no list: what was taken is
 *  told at no price rather than at one that is only likely. */
export async function priceOf(model: string): Promise<Listed | null> {
  await list();
  return inList(model);
}

/** The model to ask for now: ours, while the list holds it or none was read. Once it has left the list, the host would
 *  serve in its place the one the person prefers, then its own default, whatever they take: the cheapest that writes is
 *  asked for instead. Still ours by name when the list has none to stand in, for what is only said of it: nothing is then
 *  asked of any (`modelToAsk`). */
export function askedNow(): string {
  if (last === null || last.models.has(DEFAULT_MODEL)) return DEFAULT_MODEL;
  return last.standIn ?? DEFAULT_MODEL;
}

/** The same for a call about to leave, which is refused where the list holds neither ours nor one to stand in for it: the host
 *  would serve one of its own choosing, whatever it takes. The list is then read again at once, never twice in
 *  CATALOG_RETRY_MS, for who tries again. */
export function modelToAsk(): string {
  const model = askedNow();
  if (last === null || last.models.size === 0 || last.models.has(model)) return model;
  if (mono() - askedAt >= CATALOG_RETRY_MS) void readAgain();
  throw new DataError("The host's list holds no model this app may ask for.", { kind: "model_none_listed" });
}

/** What a model may be sent, by the list last read: what it reads, which only lowers what we count (`HOST_WINDOW`), and
 *  the most it writes, null when nobody says. */
export function limitsNow(model = askedNow()): Limits {
  const known = inList(model) ?? (model === DEFAULT_MODEL ? FALLBACK : null);
  return { window: Math.min(known?.window ?? HOST_WINDOW, HOST_WINDOW), output: known?.output ?? null };
}

const whole = (listed: Listed | null): Price | null =>
  (listed === null || listed.price_in === null || listed.price_out === null ? null : { price_in: listed.price_in, price_out: listed.price_out });

/** What is taken for a token a model has just read, of the price of one it reads, before a reply has shown it: as the host
 *  took for ours, by whichever name it is served; as much as any other for a model nothing is known of. */
export const againAtFirst = (model: string): number =>
  (model.slice(model.lastIndexOf("/") + 1) === DEFAULT_MODEL ? FALLBACK_AGAIN / FALLBACK.price_in : 1);

/** What the list last read says a model takes, null where it does not. */
export const listedPrice = (model: string): Price | null => whole(inList(model));

/** The price an action is foreseen at, for the model it will most likely be served by: the list's, as it was last read,
 *  else that of the model asked for, else the one kept. */
export function priceNow(model: string): Price {
  said.set(model, saying(model));
  return priceFor(model);
}
const priceFor = (model: string): Price =>
  whole(inList(model)) ?? whole(inList(askedNow())) ?? { price_in: FALLBACK.price_in, price_out: FALLBACK.price_out };

/** The same, for a page that may have no list yet: it is waited for, never past FORECAST_WAIT_MS, and not at all where
 *  nobody is to be held up for it (`waits`). */
export async function forecastPrice(model: string, waits = true): Promise<Price> {
  const coming = list();
  if (last === null && waits) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([coming, new Promise((resolve) => (timer = setTimeout(resolve, FORECAST_WAIT_MS)))]);
    clearTimeout(timer);
  }
  return priceNow(model);
}

/** What is left of the person's Energy, as the list said when it was last read, which may be an hour
 *  ago, and more where the device slept; null when it did not say. `fresh`: read again first when that was
 *  over a minute ago, and still what it said last when it cannot be. */
export async function quotaOf({ fresh = false }: { fresh?: boolean } = {}): Promise<{ remainingCU: number } | null> {
  if (fresh && mono() - askedAt >= BALANCE_FRESH_MS) void readAgain();
  await list();
  if (fresh) await reading;
  const remainingCU = last?.remainingCU ?? null;
  return remainingCU === null ? null : { remainingCU };
}
