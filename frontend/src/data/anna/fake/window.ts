import { vi } from "vitest";
import type { DataSource } from "../../contract";
import { FakeHost, type FakeStore, type Link } from "./store";

/** A whole window on this server: its own graph of modules, so nothing one window keeps in memory
 *  reaches another, and its own FakeHost. A window's other modules are imported right after this,
 *  before any other window opens, so that they are its own. `window`: the id of a window opened
 *  again, as a reload does, which keeps its sessions at the host; `skew`: how far this device's
 *  clock is ahead of the server's; `link`: a slow link. */
export async function openWindow(
  store: FakeStore,
  options: { window?: string; skew?: number; link?: Link } = {},
): Promise<{ data: DataSource; host: FakeHost }> {
  vi.resetModules();
  // Each window a device of its own: the locks some versions of Node lend are for one browser's, and
  // do not go by a test's clock.
  Object.defineProperty(globalThis.navigator, "locks", { value: undefined, configurable: true });
  // Reached through its module: the linter would take the bare name for a React hook.
  const page = await import("../host");
  const { data } = await import("../index");
  const host = new FakeHost(store, options);
  store.model.reopened(host.id);
  page.useHost(host);
  return { data, host };
}
