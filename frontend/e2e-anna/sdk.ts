import type { Script } from "../src/data/anna/fake/model";
import type { Catalog } from "../src/data/anna/host";
import { sdkOf } from "../src/data/anna/fake/sdk";
import { FakeHost, FakeStore } from "../src/data/anna/fake/store";
import { AHEAD, CATALOG, CLOSED, KEEP, LOCALE, MODEL, STORE, WINDOW } from "./keys";

// The platform's SDK as this suite serves it, at the address the edition imports it from. The
// store and the host's models live in the page's localStorage: Anna keeps them on its servers,
// from one opening to the next, and a reload here must find them the same way. A turn runs by
// the host's clock, so one under way when the page went is found again where it would be.
// Every tab of a test is a window on the same server: each call reads the store again before it
// has its effect, and writes it back after, one tab at a time, so that none writes over what
// another wrote.

const store = new FakeStore();

/** Runs `work` while no other tab reads the store to write it back. */
const alone = <T>(work: () => T): Promise<T> => navigator.locks.request(STORE, () => {
  // The windows that went since: a page that goes can wait for no one, and only leaves a word.
  const gone = Object.keys(localStorage).filter((key) => key.startsWith(CLOSED));
  if (gone.length) {
    store.pull();
    for (const key of gone) {
      store.model.closed(key.slice(CLOSED.length), Number(localStorage.getItem(key)));
      localStorage.removeItem(key);
    }
    store.push();
  }
  return work();
}) as Promise<T>;
store.shared = { read: () => localStorage.getItem(STORE), write: (dump) => localStorage.setItem(STORE, dump), alone };

/** Changes the store as the host would, with no tab in between. */
const change = (work: () => void) => alone(() => {
  store.pull();
  work();
  store.push();
});

/** A number or an object a test wrote, or nothing. */
function written<T>(key: string): T | null {
  const text = localStorage.getItem(key);
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

let windowId = sessionStorage.getItem(WINDOW);
if (!windowId) {
  windowId = `win_${Math.random().toString(36).slice(2)}`;
  sessionStorage.setItem(WINDOW, windowId);
}

const host = new FakeHost(store, { locale: localStorage.getItem(LOCALE) ?? undefined, window: windowId });

// What the tests set before this page opened. Each call that changes something is kept as soon as it
// has had its effect, before its answer (the store does it): a reload right after a click finds what
// the click wrote.
await change(() => {
  const ahead = written<number>(AHEAD);
  if (typeof ahead === "number") store.ahead = ahead;
  const keep = written<{
    framesKeptMs?: number; sessionsKeptMs?: number; sessionIdleMs?: number; sessionMaxMs?: number; cancelLag?: number;
  }>(KEEP);
  if (keep) Object.assign(store.model, keep);
  const catalog = written<Catalog>(CATALOG);
  if (catalog) store.model.setCatalog(catalog);
  const scripts = written<{ run?: Script[]; complete?: Script[]; stream?: Script[]; fallback?: Script }>(MODEL);
  if (scripts) {
    for (const kind of ["run", "complete", "stream"] as const) store.model.queue(kind, ...(scripts[kind] ?? []));
    if (scripts.fallback) store.model.fallback = scripts.fallback;
    // Taken once: a reload does not ask the same answers again.
    localStorage.removeItem(MODEL);
  }
  store.model.reopened(host.id);
});

// Another tab wrote: a turn this tab is reading may have been cancelled there.
addEventListener("storage", (event) => {
  if (event.key === STORE) store.pull();
});

// The window is going: its sessions die some time after, unless it is opened again.
addEventListener("pagehide", () => localStorage.setItem(CLOSED + host.id, String(store.now())));

/** What a test reaches from the page, to change the store under the edition. */
declare global {
  interface Window {
    evermindFake?: { store: FakeStore; host: FakeHost; change: (work: () => void) => Promise<void> };
  }
}
window.evermindFake = { store, host, change };

export const AnnaAppRuntime = { connect: async () => sdkOf(host) };
