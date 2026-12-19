/** The export of everything the person has here, where an edition makes one. It is the page's, not
 *  Settings': reading it all can take a quarter of an hour on a slow link, and the person goes and
 *  plays meanwhile. It goes on without them, and its files wait for as long as the page is open, or
 *  until they are done with them. One at a time. */
import { useSyncExternalStore } from "react";
import type { DataSource, ExportProgress, PreparedExport } from "@/data";
import { downloadBlob } from "@/lib/utils";

export type BackupSource = NonNullable<DataSource["backup"]>;

export type Backup =
  | { step: "start" }
  /** `at`: null until the first word of how far it is. */
  | { step: "reading"; at: ExportProgress | null }
  /** `asked`: the parts whose download was started, by their place. Whether one was then kept, the
   *  browser does not say. */
  | { step: "ready"; files: PreparedExport; asked: readonly number[] }
  | { step: "failed"; error: unknown };

// Replaced, never changed in place: React compares it by identity.
let current: Backup = { step: "start" };
let reading: AbortController | null = null;
const listeners = new Set<() => void>();

function become(next: Backup): void {
  current = next;
  for (const listener of [...listeners]) listener();
}

export const getBackup = (): Backup => current;

export function subscribeBackup(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Starts an export, unless one is being read. The files of the one before are let go first: the two
 *  together would weigh twice on a phone. */
export function prepareBackup(source: BackupSource): void {
  if (current.step !== "reading") void read(source);
}

async function read(source: BackupSource): Promise<void> {
  const mine = new AbortController();
  reading = mine;
  // Once it is stopped nothing more is heard of it, whatever it ends with: a storage that gives no
  // answer at that moment fails with an error of its own.
  const still = (next: Backup) => {
    if (!mine.signal.aborted) become(next);
  };
  become({ step: "reading", at: null });
  try {
    const files = await source.prepare((at) => still({ step: "reading", at }), mine.signal);
    still({ step: "ready", files, asked: [] });
  } catch (error) {
    still({ step: "failed", error });
  }
}

export function stopBackup(): void {
  if (current.step !== "reading") return;
  reading?.abort();
  become({ step: "start" });
}

/** Called from the person's tap, as a browser may refuse a download nobody asked for, and the second
 *  of two. */
export function downloadPart(index: number): void {
  if (current.step !== "ready" || !current.files.parts[index]) return;
  const { blob, filename } = current.files.parts[index];
  downloadBlob(blob, filename);
  if (!current.asked.includes(index)) become({ ...current, asked: [...current.asked, index] });
}

/** Lets the files go, which a phone keeps in its memory. */
export function dropBackup(): void {
  if (current.step === "ready") become({ step: "start" });
}

export function useBackup(): Backup {
  // The third reader is for a page drawn without a browser (a test): the same export.
  return useSyncExternalStore(subscribeBackup, getBackup, getBackup);
}
