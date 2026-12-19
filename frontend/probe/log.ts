/** Where what a step found goes: never on the screen, which shows states only, but to the console,
 *  one JSON object a line, and under `probe/runs/`, where a session on a phone can be read again
 *  from the desktop. */
import { serverMs } from "@/data/anna/clock";
import { connect, type AnnaStorage } from "@/data/anna/host";
import { unique } from "@/data/anna/kv";

export const RUNS = "probe/runs/";
/** Written to learn the server's time from the date it gives the write, as the edition's own clock
 *  does under `meta/`, which the probe leaves to the edition. */
const CLOCK = "probe/clock";

/** Every key under the prefix, all pages of the listing. */
export async function listAll(storage: AnnaStorage, prefix: string) {
  const out: Awaited<ReturnType<AnnaStorage["list"]>>["items"] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await storage.list({ prefix, cursor, limit: 500 });
    out.push(...page.items);
    if (!page.next_cursor || page.items.length === 0) return out;
    cursor = page.next_cursor;
  }
}

/** The server's time now, in ms. */
export async function serverNowMs(storage: AnnaStorage): Promise<number> {
  await storage.set({ key: CLOCK, value: { n: unique() } });
  const line = (await storage.list({ prefix: CLOCK })).items.find((item) => item.key === CLOCK);
  const ms = serverMs(line?.updated_at);
  if (ms === null) throw new Error("The server gave no time.");
  return ms;
}

/** A record of the probe: to the console at once, then kept under `probe/runs/{server time}-{id}`.
 *  What cannot be kept is said in the console, and lost for nothing else. `keep: false`: the console
 *  only, for the step that has just emptied the storage, which its record would no longer leave empty.
 *  Whether it was kept. */
export async function note(record: Record<string, unknown>, { keep = true }: { keep?: boolean } = {}): Promise<boolean> {
  console.info("[probe]", JSON.stringify(record));
  if (!keep) return false;
  try {
    const { storage } = await connect();
    await storage.set({ key: `${RUNS}${await serverNowMs(storage)}-${unique()}`, value: record });
    return true;
  } catch (error) {
    console.info("[probe]", JSON.stringify({ step: record.step, kept: false, code: (error as { code?: unknown })?.code ?? null }));
    return false;
  }
}
