/** The export of everything the person has here, where an edition makes one. It is the page's, not
 *  Settings': reading it all can take a quarter of an hour on a slow link, and the person goes and
 *  plays meanwhile. It goes on without them, and its files wait for as long as the page is open, or
 *  until they are done with them. One at a time. */
import { useSyncExternalStore } from "react";
import type { DataSource, ExportProgress, ExportReport } from "@/data";
import type { Translate } from "@/i18n/I18nProvider";
import { downloadBlob } from "@/lib/utils";

export type BackupSource = NonNullable<DataSource["backup"]>;

/** What an export has to say of itself and of each of its files, without what they hold. */
export type BackupFiles = ExportReport & { parts: { filename: string; bytes: number }[] };

export type Backup =
  | { step: "start" }
  /** `at`: null until the first word of how far it is. */
  | { step: "reading"; at: ExportProgress | null }
  /** `since`: when its reading began, by the clock of this device: what was written after may not be in
   *  it. `asked`: the parts whose download was started, by their place. Whether one was then kept, the
   *  browser does not say. */
  | { step: "ready"; files: BackupFiles; since: Date; asked: readonly number[] }
  | { step: "failed"; error: unknown };

/** The second press of a double tap comes within this. */
export const DOUBLE_TAP_MS = 500;

// Replaced, never changed in place: React compares it by identity.
let current: Backup = { step: "start" };
/** What the files hold, a phone's whole memory at times. Never in `current`: React keeps what it drew
 *  last for as long as its screen is there, and they would stay with it once let go. */
let blobs: readonly Blob[] = [];
let reading: AbortController | null = null;
let tapped = { index: -1, at: 0 };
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
  const since = new Date();
  blobs = [];
  become({ step: "reading", at: null });
  try {
    const { parts, ...report } = await source.prepare((at) => still({ step: "reading", at }), mine.signal);
    if (mine.signal.aborted) return;
    blobs = parts.map(({ blob }) => blob);
    become({ step: "ready", files: { ...report, parts: parts.map(({ filename, bytes }) => ({ filename, bytes })) }, since, asked: [] });
  } catch (error) {
    still({ step: "failed", error });
  }
}

/** What is asked before the files are let go, as the wait for them may have been long: the key of its
 *  sentence (`settings.export.*`), and what that counts. Those never asked for are lost. A download that
 *  was asked for may have brought nothing, which this page is never told: the person is the one to look. */
export function askedBefore({ files, asked }: Extract<Backup, { step: "ready" }>): { key: "lost" | "lostFile" | "look"; count: number } {
  const parts = files.parts.length;
  const never = parts - asked.length;
  if (never === 0) return { key: "look", count: parts };
  return { key: parts === 1 ? "lostFile" : "lost", count: never };
}

/** What a person is asked before `action` lets the files go: a question of them all, however many were asked
 *  for, and what is said under it. */
export function whatIsAsked(ready: Extract<Backup, { step: "ready" }>, action: "again" | "drop", t: Translate) {
  const { key, count } = askedBefore(ready);
  return { question: t(`settings.export.${action}Ask`, { count: ready.files.parts.length }), details: t(`settings.export.${key}`, { count }) };
}

export function stopBackup(): void {
  if (current.step !== "reading") return;
  reading?.abort();
  become({ step: "start" });
}

/** Called from the person's tap, as a browser may refuse a download nobody asked for, and the second
 *  of two. A double tap gives one file, as each weighs what it does. */
export function downloadPart(index: number): void {
  if (current.step !== "ready" || !blobs[index]) return;
  const now = performance.now();
  if (tapped.index === index && now - tapped.at < DOUBLE_TAP_MS) return;
  tapped = { index, at: now };
  downloadBlob(blobs[index], current.files.parts[index].filename);
  if (!current.asked.includes(index)) become({ ...current, asked: [...current.asked, index] });
}

/** Lets the files go. */
export function dropBackup(): void {
  if (current.step !== "ready") return;
  blobs = [];
  become({ step: "start" });
}

export function useBackup(): Backup {
  // The third reader is for a page drawn without a browser (a test): the same export.
  return useSyncExternalStore(subscribeBackup, getBackup, getBackup);
}
