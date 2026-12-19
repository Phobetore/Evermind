/** The host's list of its models: what each takes of the person's Energy, and what is left of it.
 *  Read through one door, once an hour at most, and only by whoever asks. A list kept is given at
 *  once, and read again behind: only a page that has none waits for it. One that cannot be read
 *  fails nothing. */
import { isRecord } from "@/engine/llmJson";
import { connect, mono, type Catalog } from "./host";
import { amount } from "./model";

/** A list is read again after this long: prices rarely move, and reading them is one more trip. */
export const CATALOG_FRESH_MS = 60 * 60_000;
/** After a list that could not be read, none is asked for again before this: each call to a model
 *  would otherwise ask for it twice, of a host that has none to give. */
export const CATALOG_RETRY_MS = 60_000;
/** A list that does not come in this long counts as one that could not be read. */
export const CATALOG_WAIT_MS = 30_000;

/** What a model of the list takes, in Energy a million tokens, both null when the list does not
 *  price it so; and the name it shows. */
export type Listed = { price_in: number | null; price_out: number | null; name: string | null };
type List = { models: Map<string, Listed>; remainingCU: number | null };

let last: List | null = null;
/** When to read it again, by this page's monotonic clock. */
let due = -Infinity;
let reading: Promise<void> | null = null;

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

function listOf(got: Catalog): List {
  if (!isRecord(got) || !Array.isArray(got.models)) throw new Error("The host gave no list of models.");
  const models = new Map<string, Listed>();
  for (const entry of got.models as unknown[]) {
    if (!isRecord(entry) || typeof entry.modelName !== "string" || !entry.modelName) continue;
    const name = typeof entry.displayName === "string" && entry.displayName ? entry.displayName : null;
    models.set(entry.modelName, { ...pricesOf(entry.pricing), name });
  }
  return { models, remainingCU: isRecord(got.quota) ? amount(got.quota.remainingCU) : null };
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
  } catch {
    // What the list said last still stands.
  } finally {
    clearTimeout(timer);
    due = mono() + next;
  }
}

async function list(): Promise<List | null> {
  if (reading === null && mono() >= due) reading = read().finally(() => (reading = null));
  if (last === null) await reading;
  return last;
}

/** What the list says of the model the host served: found by its name, or by the part after its last
 *  slash, as a name served may carry its maker's. Null for one it does not name, or with no list. */
export async function priceOf(model: string): Promise<Listed | null> {
  const models = (await list())?.models;
  return models?.get(model) ?? models?.get(model.slice(model.lastIndexOf("/") + 1)) ?? null;
}

/** What is left of the person's Energy, as the list said when it was last read, which may be an hour
 *  ago, and more where the device slept; null when it did not say. */
export async function quotaOf(): Promise<{ remainingCU: number } | null> {
  const remainingCU = (await list())?.remainingCU ?? null;
  return remainingCU === null ? null : { remainingCU };
}
