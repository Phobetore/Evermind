/** Each opening of the app, as the host saw it: which window it was (kept across a reload, or not),
 *  which page, in which language the host spoke, and when by the server's clock. */
import { connect } from "@/data/anna/host";
import { PAGE } from "@/data/anna/turnRoot";
import { listAll } from "./log";

export const OPENINGS = "probe/openings/";

export type Opening = { at: string | null; window: string | null; page: string; locale: string | null };

/** One key a page: two windows opening at once never write over each other. Its date is the time
 *  of the opening, by the server's clock. */
export async function noteOpening(): Promise<void> {
  const host = await connect();
  await host.storage.set({ key: OPENINGS + PAGE, value: { window: host.windowId, page: PAGE, locale: host.locale ?? null } });
}

export async function openings(): Promise<Opening[]> {
  const { storage } = await connect();
  const out: Opening[] = [];
  for (const item of await listAll(storage, OPENINGS)) {
    const got = await storage.get({ key: item.key });
    if (!got.exists) continue;
    const value = got.value as Partial<Omit<Opening, "at">>;
    out.push({ at: item.updated_at, window: value.window ?? null, page: String(value.page ?? ""), locale: value.locale ?? null });
  }
  return out;
}
