import type { Script } from "../src/data/anna/fake/model";
import { sdkOf } from "../src/data/anna/fake/sdk";
import { FakeHost, FakeStore } from "../src/data/anna/fake/store";
import { AHEAD, KEEP, LOCALE, MODEL, STORE, WINDOW } from "./keys";

// The platform's SDK as this suite serves it, at the address the edition imports it from. The
// store and the host's models live in the page's localStorage: Anna keeps them on its servers,
// from one opening to the next, and a reload here must find them the same way. A turn runs by
// the host's clock, so one under way when the page went is found again where it would be.

const saved = localStorage.getItem(STORE);
const store = saved ? FakeStore.load(saved) : new FakeStore();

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

const ahead = written<number>(AHEAD);
if (typeof ahead === "number") store.ahead = ahead;
const keep = written<{ framesKeptMs?: number; sessionsKeptMs?: number; cancelLag?: number }>(KEEP);
if (keep) Object.assign(store.model, keep);
const scripts = written<{ run?: Script[]; complete?: Script[]; stream?: Script[]; fallback?: Script }>(MODEL);
if (scripts) {
  for (const kind of ["run", "complete", "stream"] as const) store.model.queue(kind, ...(scripts[kind] ?? []));
  if (scripts.fallback) store.model.fallback = scripts.fallback;
  // Taken once: a reload does not ask the same answers again.
  localStorage.removeItem(MODEL);
}

let windowId = sessionStorage.getItem(WINDOW);
if (!windowId) {
  windowId = `win_${Math.random().toString(36).slice(2)}`;
  sessionStorage.setItem(WINDOW, windowId);
}

const host = new FakeHost(store, { locale: localStorage.getItem(LOCALE) ?? undefined, window: windowId });
store.model.reopened(host.id);

const save = () => localStorage.setItem(STORE, store.dump());
save();

// Each call that changes something is kept as soon as it has had its effect, before its answer:
// a reload right after a click finds what the click wrote. A read of the frames counts towards
// their limit, so it is kept too.
host.afterCall = (call) => {
  if (call !== "get" && call !== "list") save();
};

// The window is going: its sessions die some time after, unless it is opened again. Noted on the
// store as the test may have changed it since this page last wrote it, not on this page's copy.
addEventListener("pagehide", () => {
  const current = localStorage.getItem(STORE);
  const kept = current ? FakeStore.load(current) : store;
  kept.model.closed(host.id, kept.now());
  localStorage.setItem(STORE, kept.dump());
});

/** What a test reaches from the page, to change the store under the edition. */
declare global {
  interface Window {
    evermindFake?: { store: FakeStore; host: FakeHost; save: () => void };
  }
}
window.evermindFake = { store, host, save };

export const AnnaAppRuntime = { connect: async () => sdkOf(host) };
