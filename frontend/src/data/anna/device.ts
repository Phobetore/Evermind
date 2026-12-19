import type { DeviceStore } from "../contract";
import { DataError } from "../errors";
import { connect, type AnnaHost } from "./host";
import { sizeOf, update } from "./kv";
import { keys, openedDevice } from "./schema";

// What the person finds again from one device to the next: drafts, a message on its way, the chosen
// language, and the display of each kind of screen. It all lives in one root, `dev/all`, which this file alone changes, one write at a time.
// The page reads from memory; the storage is only written to, and read once, when it opens.

type Entry = { v: string; t: number };
type Entries = Record<string, Entry>;
/** The values this window may have put in the root, by name. */
type Seen = ReadonlyMap<string, ReadonlySet<string>>;

const SENDING = "evermind:sending:";
const DRAFT = "evermind:draft:";

/** A change waits this long for a quiet moment, so that typing makes one write and not one per key. */
const QUIET = 800;
/** The root stays under this, well below what one value may hold, so that other windows can still
 *  add to it. */
const MOST = 200_000;
/** After a write refused because the storage is full, the waits before each new try: the person may
 *  delete something to make room and reload without typing again, and nothing else would write what
 *  waits. The last wait repeats for as long as the storage stays full and the page is shown. */
const AGAIN = [10_000, 30_000, 60_000];

/** The root as it should be once `wanted` is in it, small enough to keep. What gives way, in this
 *  order: the drafts, oldest first, down to the last one if it takes that; then, only when the root
 *  is still too big without a single draft, the biggest messages on their way that this window is
 *  writing (it keeps them in memory, and tries again at the next write). A message on its way never
 *  makes room for a draft, since losing a message already sent is worse than losing a draft: one of
 *  nearly 200 KB leaves the drafts next to no room, and holds them back for as long as it waits. A
 *  message already in the root is not this window's to take out: when this window's new one does
 *  not fit, the root keeps what it held for that name. A draft that gave way is out of the root,
 *  its earlier text too. The page that typed it still has it in memory, and writes it again only
 *  with its next change to it: nothing brings it back when room frees up. `seen` is what this
 *  window may have put under each name: a removal only takes out one of those, never what another
 *  window has written since. */
function fitted(now: Entries, wanted: Map<string, Entry | null>, seen: Seen): Entries {
  const next: Entries = { ...now };
  for (const [name, entry] of wanted) {
    if (entry) next[name] = entry;
    else if (!now[name] || seen.get(name)?.has(now[name].v)) delete next[name];
  }
  if (sizeOf(next) <= MOST) return next;

  const rest: Entries = {};
  for (const name of Object.keys(next)) if (!name.startsWith(DRAFT)) rest[name] = next[name];
  const mine = Object.keys(rest)
    .filter((name) => name.startsWith(SENDING) && wanted.get(name))
    .sort((a, b) => sizeOf(rest[b]) - sizeOf(rest[a]));
  for (const name of mine) {
    if (sizeOf(rest) <= MOST) break;
    if (now[name]) rest[name] = now[name];
    else delete rest[name];
  }
  // The newest drafts that fit come back, so that the oldest are the ones to go.
  const drafts = Object.keys(next)
    .filter((name) => name.startsWith(DRAFT))
    .sort((a, b) => next[b].t - next[a].t);
  for (const name of drafts) {
    rest[name] = next[name];
    if (sizeOf(rest) > MOST) {
      delete rest[name];
      break;
    }
  }
  return rest;
}

function makeDevice(): DeviceStore {
  const memory = new Map<string, string>();
  const stamps = new Map<string, number>();
  /** What this window may have put in the root under each name, to tell its own value there from
   *  one another window wrote since: the value it last loaded or wrote and, beside it, every value
   *  it has sent since in a write that got no answer. The next one that lands leaves only its own. */
  const seen = new Map<string, Set<string>>();
  /** Counts the changes made, to know whether any came while a write was in flight. */
  let changes = 0;
  /** Names changed since the last write began. */
  const marked = new Set<string>();
  /** Messages on their way that did not fit, kept in memory and offered again at each write. */
  const leftOut = new Set<string>();
  /** Names changed before the storage was read: what the storage holds does not replace them. */
  const touched = new Set<string>();
  let loaded = false;
  let host: AnnaHost | null = null;
  let opening: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let urgent = false;
  let writing: Promise<void> | null = null;
  let listening = false;
  /** Writes refused for a full storage since the last change: the next wait is read from `AGAIN`. */
  let refusals = 0;

  /** Reads the root as the opening left it, and asks for nothing more. Started by whoever needs it
   *  first, not when the file loads: a window has no host before its page gives it one. */
  const open = (): Promise<void> => {
    if (opening) return opening;
    opening = (async () => {
      const stored = await openedDevice();
      host = await connect();
      for (const [name, entry] of Object.entries(stored)) {
        seen.set(name, new Set([entry.v]));
        if (!touched.has(name)) {
          memory.set(name, entry.v);
          stamps.set(name, entry.t);
        }
      }
      loaded = true;
      touched.clear();
    })();
    // Whoever reads `ready` sees the failure; this keeps it from also being unhandled when nobody does.
    opening.catch(() => {});
    return opening;
  };

  /** One write at a time: what changes during one goes in the next. */
  const begin = () => {
    if (writing) return;
    if (marked.size === 0) {
      urgent = false;
      return;
    }
    clearTimeout(timer);
    timer = undefined;
    const names = [...new Set([...marked, ...leftOut])];
    marked.clear();
    urgent = false;
    // Taken now, before anything is awaited: a change made after this goes in the next write.
    const wanted = new Map<string, Entry | null>(
      names.map((name) => [name, memory.has(name) ? { v: memory.get(name)!, t: stamps.get(name) ?? Date.now() } : null]),
    );
    const mark = changes;
    let failed = false;
    writing = (async () => {
      try {
        await open();
        const done = await update<Entries>(keys.device, (now) => fitted(now ?? {}, wanted, seen));
        refusals = 0;
        // A root deleted elsewhere is not brought back: what it held stays in memory.
        if (done.after) {
          for (const name of names) {
            const entry = wanted.get(name);
            if (!entry) seen.delete(name);
            else if (done.after[name]?.v === entry.v) seen.set(name, new Set([entry.v]));
            if (name.startsWith(SENDING) && entry && done.after[name]?.v !== entry.v) leftOut.add(name);
            else leftOut.delete(name);
          }
        }
      } catch (error) {
        // Nothing is lost: the names wait for the next change, or for the next try when the storage
        // was full, and memory has the values.
        failed = true;
        for (const name of names) marked.add(name);
        // Any other failure keeps waiting for the next change.
        refusals = error instanceof DataError && error.kind === "storage_full" ? refusals + 1 : 0;
        // No answer is not a refusal: what this write sent may be in the root all the same. Each
        // value is kept beside what was there before, since nobody knows which of the two the root
        // holds, and this window can then take either out. An opening that failed sent nothing.
        if (loaded && error instanceof DataError && error.kind === "network") {
          for (const [name, entry] of wanted) {
            if (!entry) continue;
            const mine = seen.get(name);
            if (mine) mine.add(entry.v);
            else seen.set(name, new Set([entry.v]));
          }
        }
      }
    })().finally(() => {
      writing = null;
      // A failed write waits for the next change, and a change made during it is that change.
      if (failed ? changes !== mark : marked.size) schedule();
      else if (failed) again();
    });
  };

  const hidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

  /** A write refused for a full storage is tried again on its own while the page is shown: a hidden
   *  page has written what waits already, and may never come back. */
  function again() {
    if (refusals === 0 || marked.size === 0 || writing || timer !== undefined || hidden()) return;
    timer = setTimeout(() => {
      timer = undefined;
      begin();
    }, AGAIN[Math.min(refusals, AGAIN.length) - 1]);
  }

  function schedule() {
    clearTimeout(timer);
    timer = undefined;
    if (urgent) {
      begin();
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      begin();
    }, QUIET);
  }

  /** A page that is hidden may never come back: what waits is written at once. */
  function listen() {
    if (listening || typeof document === "undefined") return;
    listening = true;
    const page = document;
    page.addEventListener("visibilitychange", () => {
      if (page.visibilityState !== "hidden") {
        again();
        return;
      }
      if (marked.size === 0) return;
      urgent = true;
      schedule();
    });
  }

  function change(name: string, value: string | null) {
    if (!loaded) touched.add(name);
    changes++;
    refusals = 0;
    if (value === null) {
      memory.delete(name);
      stamps.delete(name);
      leftOut.delete(name);
    } else {
      memory.set(name, value);
      stamps.set(name, Date.now());
    }
    marked.add(name);
    listen();
    // A message on its way is what a lost page would lose; a draft can wait for the typing to stop.
    if (name.startsWith(SENDING)) urgent = true;
    schedule();
  }

  return {
    get ready() {
      return open();
    },
    get suggestedLocale() {
      return host?.locale ?? null;
    },
    // The person's phone and computer read the same root: what fits one screen is kept per kind.
    sharedAcrossDevices: true,
    get: (name) => memory.get(name) ?? null,
    set: (name, value) => change(name, value),
    remove: (name) => change(name, null),
    keys: (prefix) => [...memory.keys()].filter((name) => name.startsWith(prefix)),
    // Every window writes its own names and reads the others' only when it opens.
    onChange: () => () => {},
  };
}

export const device: DeviceStore = makeDevice();
