import { vi } from "vitest";
import type { DataSource } from "../../contract";
import { FakeHost, type FakeStore } from "./store";

/** A whole window on this server: its own graph of modules, so nothing one window keeps in memory
 *  reaches another, and its own FakeHost. A window's other modules are imported right after this,
 *  before any other window opens, so that they are its own. */
export async function openWindow(store: FakeStore): Promise<{ data: DataSource; host: FakeHost }> {
  vi.resetModules();
  // Reached through its module: the linter would take the bare name for a React hook.
  const page = await import("../host");
  const { data } = await import("../index");
  const host = new FakeHost(store);
  page.useHost(host);
  return { data, host };
}
