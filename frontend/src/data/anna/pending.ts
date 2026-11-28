import type { DataSource, DeviceStore } from "../contract";
import { DataError } from "../errors";

// What this edition does not do yet, one space at a time. Each task that brings a space takes
// it from its own module instead, by changing one import line in index.ts.

/** What this edition cannot do yet, said the same way everywhere. */
export const unavailable = async (): Promise<never> => {
  throw new DataError("Not in this build yet.", { kind: "unavailable" });
};

/** Kept for the life of the page only, until the platform's storage holds it. */
function memoryDevice(): DeviceStore {
  const kept = new Map<string, string>();
  return {
    ready: Promise.resolve(),
    suggestedLocale: null,
    get: (key) => kept.get(key) ?? null,
    set: (key, value) => void kept.set(key, value),
    remove: (key) => void kept.delete(key),
    keys: (prefix) => [...kept.keys()].filter((key) => key.startsWith(prefix)),
    // Nothing else shares this memory, so nothing ever changes it from elsewhere.
    onChange: () => () => {},
  };
}

export const characters: DataSource["characters"] = {
  list: unavailable,
  tiles: unavailable,
  search: unavailable,
  get: unavailable,
  create: unavailable,
  update: unavailable,
  card: unavailable,
  remove: unavailable,
  uploadAvatar: unavailable,
  saveSizes: unavailable,
  assist: { start: unavailable, state: unavailable, stop: unavailable },
};

export const personas: DataSource["personas"] = {
  list: unavailable,
  create: unavailable,
  update: unavailable,
  remove: unavailable,
  uploadAvatar: unavailable,
};

export const conversations: DataSource["conversations"] = {
  list: unavailable,
  get: unavailable,
  withoutMessages: unavailable,
  create: unavailable,
  update: unavailable,
  remove: unavailable,
  setWallpaper: unavailable,
  clearWallpaper: unavailable,
  outlook: unavailable,
};

export const messages: DataSource["messages"] = {
  update: unavailable,
  branch: unavailable,
  removeFrom: unavailable,
};

export const memories: DataSource["memories"] = {
  list: unavailable,
  create: unavailable,
  update: unavailable,
  remove: unavailable,
  extract: unavailable,
  consolidate: unavailable,
};

export const turns: DataSource["turns"] = {
  start: unavailable,
  follow: unavailable,
  stop: unavailable,
  state: unavailable,
  impersonate: unavailable,
};

export const library: DataSource["library"] = {
  list: unavailable,
  // An address asks for nothing; reading it with `file` is what fails.
  avatarUrl: () => "",
};

export const settings: DataSource["settings"] = { get: unavailable, update: unavailable };

export const ways: DataSource["ways"] = {
  list: unavailable,
  update: unavailable,
  copy: unavailable,
  remove: unavailable,
  reset: unavailable,
  setDefault: unavailable,
};

export const file: DataSource["file"] = unavailable;

export const device: DeviceStore = memoryDevice();

/** Nothing is left behind to clear while nothing is written. */
export function startSweep(): void {}
