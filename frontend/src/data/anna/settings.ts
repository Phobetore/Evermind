/** The settings, in `set/app.values`: only what was set, the rest read at its default. */
import type { Settings } from "@/types";
import type { DataSource } from "../contract";
import { DataError } from "../errors";
import { flagField, textField } from "./characters";
import { checkWritable } from "./input";
import * as kv from "./kv";
import { keys } from "./schema";

/** `set/app`, which personas.ts, ways.ts and prompt.ts read and change too. `store`: what names this
 *  storage in the files exported from it, from the first of them on (export.ts). */
export type App = { values: Record<string, unknown>; default_persona: string | null; store?: string };

/** The server's `DEFAULTS` (backend/app/repositories/settings.py), but for the ways of playing,
 *  kept in the same root by ways.ts and never read or written here. */
const DEFAULTS: Settings = {
  global_instructions: "",
  auto_memory: true,
  update_check: true,
};

/** Each setting checked as `SettingsIn` checks it. */
const CHECKS: { [K in keyof Settings]: (value: unknown) => Settings[K] } = {
  global_instructions: textField,
  auto_memory: flagField,
  update_check: flagField,
};

/** As for a card: room under a value for the list of writes `kv` adds. */
const MAX_SETTINGS = 250_000;

const known = (key: string): key is keyof Settings => Object.hasOwn(DEFAULTS, key);

/** The root as it will be written, refused when over what it may hold. Measured here, on the
 *  fresh value: left to the storage, the refusal would name nothing. */
export function checkSize<T>(next: T): T {
  if (kv.sizeOf(next) > MAX_SETTINGS) {
    throw new DataError("Too large to be kept.", { kind: "value_too_large", resource: "settings" });
  }
  return next;
}

/** The defaults, with what was set over them; a key this version does not know is ignored. */
function merged(values: Record<string, unknown>): Settings {
  const out: Record<string, unknown> = { ...DEFAULTS };
  for (const [key, value] of Object.entries(values)) if (known(key) && value !== undefined) out[key] = value;
  return out as unknown as Settings;
}

async function get(): Promise<Settings> {
  return merged((await kv.read<App>(keys.settings))?.value.values ?? {});
}

/** Unknown keys and nulls say nothing; one value refused refuses them all, before anything is written.
 *  `reply_length`, `history_limit` and `passage_budget` are unknown keys here, on purpose: the server
 *  refuses them (410) to tell a page older than the ways to reload, but this edition's store ships
 *  inside its page, so no older page ever writes to it, and nothing is left to tell. */
async function update(input: Partial<Settings>): Promise<Settings> {
  checkWritable(input);
  const changes: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (known(key) && value !== undefined && value !== null) changes[key] = CHECKS[key](value);
  }
  const done = await kv.update<App>(keys.settings, (app) => {
    if (!app) return undefined;
    return checkSize({ ...app, values: { ...app.values, ...changes } });
  });
  return merged((done.after ?? done.before)?.values ?? {});
}

export const settings: DataSource["settings"] = { get, update };
