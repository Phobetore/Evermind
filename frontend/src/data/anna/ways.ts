/** The ways of playing, as backend/app/repositories/ways.py keeps them: in the settings root
 *  `set/app`, under `values.play_styles` (the edits of a built-in way, and the ways a person made)
 *  and `values.default_play_style`, the server's own shape. Each change reads them again in the
 *  conditional update of that root and writes back only what it changes, so that two windows
 *  changing two ways keep both. */
import { BUILT_IN, FIELDS, levelOf, stylesOf, wayIds, wayOf, type PlayStyles } from "@/engine/ways";
import { pyStrip } from "@/engine/text";
import { oneLineText } from "@/lib/oneLineText";
import type { PlayOverrides, Way, WayFields, WayListed, Ways } from "@/types";
import type { DataSource } from "../contract";
import { DataError } from "../errors";
import { isId, oneOf, textField, wholeField } from "./characters";
import { checkWritable, lengthWithin, refused, shareField } from "./input";
import * as kv from "./kv";
import { keys } from "./schema";
import { checkSize, type App } from "./settings";
import * as story from "./story";

/** No search of meaning in this edition: a way's room for past passages is never used. */
export const PASSAGES_AVAILABLE = false;

type Styles = ReturnType<typeof stylesOf>;

const WHOLE = 2 ** 53 - 1;
const missing = () => new DataError("Way not found.", { kind: "not_found", resource: "way", status: 404 });
const builtIn = (message: string) => new DataError(message, { kind: "way_built_in", status: 409 });
const isBuiltIn = (id: string) => Object.hasOwn(BUILT_IN, id);

/** The ways and the one offered, from the settings as they are kept. The setting left out is
 *  "balanced", as the server's DEFAULTS give it. */
function read(values: Record<string, unknown>): { styles: Styles; defaultId: string | null } {
  const offered = Object.hasOwn(values, "default_play_style") ? values.default_play_style : "balanced";
  return { styles: stylesOf(values), defaultId: typeof offered === "string" ? offered : null };
}

const known = (styles: Styles, id: string) => isBuiltIn(id) || styles.custom.some((c) => c.id === id);

/** The way new conversations play: the one offered, else balanced when it is gone. */
const defaultOf = (styles: Styles, defaultId: string | null) => wayOf(styles as PlayStyles, null, defaultId).id;

async function values(): Promise<Record<string, unknown>> {
  return (await kv.read<App>(keys.settings))?.value.values ?? {};
}

/** The way a conversation made now plays: the one asked for, or the one offered when none is, or
 *  when the one asked for is gone (removed in another window since the page read it). */
export async function offered(id: string | null | undefined): Promise<string> {
  const { styles, defaultId } = read(await values());
  return typeof id === "string" && known(styles, id) ? id : defaultOf(styles, defaultId);
}

/** The way of that id, unadjusted, for a conversation that picks it; one not there is not found. */
export async function chosen(id: string): Promise<Way> {
  const { styles, defaultId } = read(await values());
  if (!known(styles, id)) throw missing();
  return wayOf(styles as PlayStyles, id, defaultId);
}

/** What a conversation keeps of its adjustments, without what equals the way's own value: null
 *  when nothing is left, so that the way changed later is followed whole (`_overrides_kept`). */
export async function overridesKept(overrides: PlayOverrides | null, playStyle: string): Promise<PlayOverrides | null> {
  if (!overrides) return null;
  const { styles, defaultId } = read(await values());
  const way = wayOf(styles as PlayStyles, playStyle, defaultId);
  const same: Record<string, unknown> = { history_limit: way.history_limit, reply_length: way.reply_length, reminders: levelOf(way) };
  const kept = Object.entries(overrides).filter(([key, value]) => value !== null && value !== undefined && value !== same[key]);
  return kept.length ? (Object.fromEntries(kept) as PlayOverrides) : null;
}

/** `PlayOverrides` checked as pydantic checks it; null, or a field null, adjusts nothing. */
export function overridesField(value: unknown): PlayOverrides | null {
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw refused("Input should be a valid dictionary or instance of PlayOverrides");
  const given = value as Record<string, unknown>;
  const out: PlayOverrides = {};
  if (given.history_limit !== undefined && given.history_limit !== null) out.history_limit = wholeField(given.history_limit, 0, WHOLE);
  if (given.reply_length !== undefined && given.reply_length !== null) out.reply_length = oneOf(given.reply_length, ["short", "medium", "long"]);
  if (given.reminders !== undefined && given.reminders !== null) {
    out.reminders = oneOf(given.reminders, ["essential", "normal", "rich", "all"]);
  }
  return out;
}

async function listing(): Promise<Ways> {
  const [kept, lines] = await Promise.all([values(), story.lines()]);
  const { styles, defaultId } = read(kept);
  const offeredId = defaultOf(styles, defaultId);
  const counts = new Map<string, number>();
  for (const line of lines) {
    // An id no longer known plays the way offered: it is counted there.
    const playing = story.wayOf(line).play_style;
    const id = known(styles, playing) ? playing : offeredId;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return {
    default: offeredId,
    passages_available: PASSAGES_AVAILABLE,
    ways: wayIds(styles).map((id) => ({ ...wayOf(styles as PlayStyles, id, null), conversations: counts.get(id) ?? 0 })),
  };
}

/** The way as listed after a change: another window may have removed it since, and then it is not
 *  found, as the server would answer a request made after that removal. */
async function listed(id: string): Promise<WayListed> {
  const way = (await listing()).ways.find((one) => one.id === id);
  if (!way) throw missing();
  return way;
}

/** A name as the server's `WayName` takes it: on one line, then as
 *  `StringConstraints(strip_whitespace=True, min_length=1, max_length=60)` takes it. */
function wayName(value: unknown): string {
  const sent = oneLineText(textField(value));
  const name = pyStrip(sent);
  // Measured stripped, told as it was sent, as the server tells it.
  lengthWithin(name, 1, 60, sent);
  return name;
}

/** What each field of `WayIn` takes: floors only, no maximum. */
const CHECKS: Record<(typeof FIELDS)[number], (value: unknown) => unknown> = {
  history_limit: (v) => wholeField(v, 0, WHOLE),
  reply_length: (v) => oneOf(v, ["short", "medium", "long"]),
  reply_room: (v) => wholeField(v, 1, WHOLE),
  facts_cap: (v) => wholeField(v, 0, WHOLE),
  max_facts: (v) => wholeField(v, 1, WHOLE),
  lore_cap: (v) => wholeField(v, 0, WHOLE),
  lore_share: shareField,
  passage_cap: (v) => wholeField(v, 0, WHOLE),
  passage_share: shareField,
};

/** `WayIn`, checked as the server checks it: only what is given, a null kept as "none" where the
 *  field has one; the three with no "none" refuse it. */
export function checkedWay(changes: Record<string, unknown>): Record<string, unknown> {
  checkWritable(changes);
  const out: Record<string, unknown> = {};
  for (const field of FIELDS) {
    if (!Object.hasOwn(changes, field) || changes[field] === undefined) continue;
    const value = changes[field];
    out[field] = value === null ? null : CHECKS[field](value);
  }
  if (Object.hasOwn(changes, "name") && changes.name !== undefined) out.name = changes.name === null ? null : wayName(changes.name);
  for (const key of ["history_limit", "reply_length", "name"]) {
    if (Object.hasOwn(out, key) && out[key] === null) throw refused(`Value error, ${key} cannot be null`);
  }
  return out;
}

/** The settings root changed in its own conditional update: `change` gets the ways as they are
 *  there now, and returns what to write, or undefined for nothing. */
async function changed(change: (now: { styles: Styles; defaultId: string | null }) => Record<string, unknown> | undefined) {
  await kv.update<App>(keys.settings, (app) => {
    if (!app) return undefined;
    const writes = change(read(app.values));
    if (writes === undefined) return undefined;
    return checkSize({ ...app, values: { ...app.values, ...writes } });
  });
}

async function update(id: string, changes: Partial<WayFields> & { name?: string }): Promise<WayListed> {
  const asked = checkedWay(changes as Record<string, unknown>);
  await changed(({ styles }) => {
    if (isBuiltIn(id)) {
      if (Object.hasOwn(asked, "name")) throw builtIn("A built-in way keeps its name.");
      const original = BUILT_IN[id] as unknown as Record<string, unknown>;
      const stored = styles.overrides[id];
      const merged: Record<string, unknown> = { ...(stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {}) };
      for (const field of FIELDS) if (Object.hasOwn(asked, field)) merged[field] = asked[field];
      const edits = Object.fromEntries(
        Object.entries(merged).filter(([field, value]) => (FIELDS as readonly string[]).includes(field) && value !== original[field]),
      );
      const overrides = { ...styles.overrides };
      if (Object.keys(edits).length) overrides[id] = edits;
      else delete overrides[id];
      return { play_styles: { ...styles, overrides } };
    }
    const at = styles.custom.findIndex((c) => c.id === id);
    if (at < 0) throw missing();
    const custom = [...styles.custom];
    custom[at] = { ...custom[at], ...asked };
    return { play_styles: { ...styles, custom } };
  });
  return listed(id);
}

async function copy(from: string, name: string): Promise<WayListed> {
  checkWritable(name);
  const kept = wayName(name);
  const made = kv.id32();
  await changed(({ styles, defaultId }) => {
    if (!known(styles, from)) throw missing();
    const source = wayOf(styles as PlayStyles, from, defaultId);
    const fields = Object.fromEntries(FIELDS.map((field) => [field, source[field]]));
    return { play_styles: { ...styles, custom: [...styles.custom, { id: made, name: kept, ...fields }] } };
  });
  return listed(made);
}

/** A way a person made, gone. The settings first: a conversation whose root is not moved after
 *  (a window closed half way) plays the way offered all the same, as one whose way is unknown. */
async function remove(id: string): Promise<{ moved: number; to: string }> {
  if (isBuiltIn(id)) throw builtIn("A built-in way cannot be removed.");
  let to = "balanced";
  await changed(({ styles, defaultId }) => {
    const custom = styles.custom.filter((c) => c.id !== id);
    if (custom.length === styles.custom.length) throw missing();
    const offeredId = defaultId === id ? "balanced" : defaultId;
    const after = { ...styles, custom };
    to = defaultOf(after, offeredId);
    return { play_styles: after, ...(defaultId === id ? { default_play_style: "balanced" } : {}) };
  });
  // The conversations that play it play the way offered, whole: what they adjusted of it goes.
  const playing = (await story.lines()).filter((line) => story.wayOf(line).play_style === id && isId(line.id));
  const moved = await kv.inBatches(playing.map((line) => async () => {
    let was = false;
    try {
      await story.patch(line.id, (fields) => {
        was = story.wayOf(fields).play_style === id;
        return was ? { ...fields, play_style: to, play_overrides: null } : fields;
      });
    } catch (error) {
      // Deleted meanwhile: nothing moved, whatever an attempt read before the deletion.
      if ((error as DataError).kind !== "not_found") throw error;
      return false;
    }
    return was;
  }));
  return { moved: moved.filter(Boolean).length, to };
}

/** A built-in way back to its own values; a way a person made has none to go back to. */
async function reset(id: string): Promise<WayListed> {
  await changed(({ styles }) => {
    if (!known(styles, id)) throw missing();
    if (!Object.hasOwn(styles.overrides, id)) return undefined;
    const overrides = { ...styles.overrides };
    delete overrides[id];
    return { play_styles: { ...styles, overrides } };
  });
  return listed(id);
}

async function setDefault(id: string): Promise<Ways> {
  await changed(({ styles }) => {
    if (!known(styles, id)) throw missing();
    return { default_play_style: id };
  });
  return listing();
}

export const ways: DataSource["ways"] = { list: listing, update, copy, remove, reset, setDefault };
