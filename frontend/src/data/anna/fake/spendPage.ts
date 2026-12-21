import { vi } from "vitest";
import { dayOf } from "../spendingRules";
import { ENERGY, type DayMeta, type DayRoot, type Line } from "../spendLines";
import { FakeHost, type Call, type FakeStore, type Link } from "./store";

/** A page that keeps the lines of Spending: its own modules, so that nothing one page keeps in memory
 *  reaches another, and its own host; none of the rest of the app, which costs more to load than a whole
 *  run of these. Its modules are imported before any other page opens. `full`: the most a key of hers may
 *  weigh. */
export async function openPage(store: FakeStore, options: { skew?: number; link?: Link | null; full?: number } = {}) {
  vi.resetModules();
  if (options.full === undefined) vi.doUnmock("../spendLines");
  else vi.doMock("../spendLines", async (original) => ({ ...(await original<typeof import("../spendLines")>()), DAY_MOST: options.full }));
  const page = await import("../host");
  const kv = await import("../kv");
  const clock = await import("../clock");
  const spend = await import("../spendStore");
  const host = new FakeHost(store, options);
  page.useHost(host);
  const calls: { call: Call; key: string }[] = [];
  const p = { host, kv, clock, spend, calls, before: null as ((call: Call, key: string) => void | Promise<void>) | null };
  host.beforeCall = async (call, key) => {
    calls.push({ call, key });
    await p.before?.(call, key);
  };
  return p;
}
export type Page = Awaited<ReturnType<typeof openPage>>;

/** An instant as a line writes it. */
export const instant = (ms: number) => new Date(ms).toISOString().replace("Z", "+00:00");

/** A call as its page puts it down: a reply, unless told otherwise. */
export function begun(id: string, some: Partial<Line> = {}, at = Date.now()): Line {
  const started_at = some.started_at ?? instant(at);
  return {
    id, started_at, server_at: null, ended_at: null, day: dayOf(started_at, Intl.DateTimeFormat().resolvedOptions().timeZone), purpose: "reply",
    attempt: 0, outcome: "running", conversation_id: "convo-1", conversation_title: "At the inn", card_id: "card-1", card_name: "Serana",
    card_kind: "character", job_id: null, message_id: null, variant: null, model_id: "model-1", model_name: "Aurore", model_asked: "model-1",
    model_served: null, tokens_in: 1_000, tokens_out: 0, tokens_reasoning: null, tokens_source: "estimated", price_in: 250, price_out: 500,
    price_source: "read", cost: null, cost_source: "none", currency: ENERGY, cut: false, usage_raw: null, ...some,
  };
}

/** The same call once it ended, for a quarter of an Energy. */
export const over = (line: Line, some: Partial<Line> = {}): Line => ({
  ...line, ended_at: instant(Date.parse(line.started_at) + 9_000), outcome: "whole", model_served: line.model_id, tokens_out: 100,
  tokens_source: "server", cost: 0.25, cost_source: "computed", ...some,
});

/** What differs between two answers of Spending: any count or word at all, and how far apart the amounts are. */
export function apart(a: unknown, b: unknown, path = ""): { path: string; by: number }[] {
  if (Object.is(a, b)) return [];
  if (typeof a === "number" && typeof b === "number" && (!Number.isInteger(a) || !Number.isInteger(b))) return [{ path, by: Math.abs(a - b) }];
  if (a && b && typeof a === "object" && typeof b === "object") {
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((key) => apart((a as never)[key], (b as never)[key], `${path}.${key}`));
  }
  return [{ path, by: Infinity }];
}

/** What the storage holds of Spending, with no page in between: each key, its lines and its sums. */
export async function kept(store: FakeStore): Promise<{ key: string; root: DayRoot; meta: DayMeta }[]> {
  const out: { key: string; root: DayRoot; meta: DayMeta }[] = [];
  const { storage } = new FakeHost(store);
  for (let cursor: string | undefined; ;) {
    const page = await storage.list({ prefix: "spend/", cursor, limit: 500 });
    for (const item of page.items) out.push({ key: item.key, root: store.peek(item.key) as DayRoot, meta: item.metadata as DayMeta });
    if (!page.next_cursor) return out;
    cursor = page.next_cursor;
  }
}
