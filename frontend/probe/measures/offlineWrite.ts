/** What a write meets with the network cut, as on a phone in a tunnel: the shape of its failure, which
 *  the storage cannot keep then. It is held in memory and kept under `probe/runs/` once the page hears
 *  the network is back. */
import { connect } from "@/data/anna/host";
import { note } from "../log";
import type { PlainStep } from "../steps";
import { refusalOf, type Refusal } from "./shared";

export const OFFLINE = "probe/offline";

type Failure = Refusal & { at: string; online: boolean | null };

/** The failures not kept yet: lost with the page, as nothing else could hold them. */
const pending: Failure[] = [];
let listening = false;

/** Keeps what failed, each at most once; what still cannot be kept waits for the next time. */
async function keepPending(): Promise<void> {
  for (const failure of pending.splice(0)) {
    if (!(await note({ step: "offlineWrite", state: "back online", failure }))) pending.push(failure);
  }
  // A write that failed only in its answer may have been kept: it goes too.
  const { storage } = await connect();
  await storage.delete({ key: OFFLINE }).catch(() => undefined);
}

function listen(): void {
  if (listening || typeof window === "undefined") return;
  listening = true;
  window.addEventListener("online", () => void keepPending().catch(() => undefined));
}

export const offlineWriteStep: PlainStep = {
  name: "offlineWrite",
  run: async () => {
    const host = await connect();
    const { storage } = host;
    const at = new Date(host.now()).toISOString();
    try {
      const { size_bytes } = await storage.set({ key: OFFLINE, value: { at } });
      await storage.delete({ key: OFFLINE });
      return { written: true, size_bytes };
    } catch (error) {
      const online = typeof navigator !== "undefined" && typeof navigator.onLine === "boolean" ? navigator.onLine : null;
      const failure = { ...refusalOf(error), at, online };
      pending.push(failure);
      listen();
      return { written: false, failure, kept: "until the network is back" };
    }
  },
};
