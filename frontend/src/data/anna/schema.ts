import { DataError } from "../errors";
import { readBeforeOpening, updateBeforeOpening } from "./kv";

/** The version of the way this edition keeps things. A store written by a later one is left alone. */
export const SCHEMA = 1;

/** Where each thing is kept. A root is changed by one conditional update; everything under it is
 *  written once, under a name no other write uses. Numbers are padded so that keys sort in order. */
export const keys = {
  schema: "meta/schema",
  clock: "meta/clock",
  swept: "meta/swept",
  settings: "set/app",
  device: "dev/all",
  character: (id: string) => `char/${id}`,
  persona: (id: string) => `per/${id}`,
  lore: (id: string, set: string, n: number) => `lore/${id}/${set}/${String(n).padStart(2, "0")}`,
  card: (id: string, set: string, n: number) => `card/${id}/${set}/${String(n).padStart(2, "0")}`,
  notes: (id: string, set: string, n: number) => `notes/${id}/${set}/${String(n).padStart(2, "0")}`,
  media: (id: string) => `media/${id}`,
  story: (id: string) => `c/${id}`,
  page: (id: string, name: string) => `m/${id}/${name}`,
  memory: (id: string) => `f/${id}`,
  summary: (id: string, position: number, tag: string) =>
    `fs/${id}/${String(position).padStart(8, "0")}-${tag}`,
  /** The facts and the lines of a memory too many for its root, in slices of a set it names. */
  memorySlice: (id: string, set: string, n: number) => `ff/${id}/${set}/${String(n).padStart(2, "0")}`,
  /** The versions of a message kept apart from it, one or a pack of them: the name a message gives
   *  it starts with its position, so that its owner is found without reading the whole story. */
  variant: (id: string, name: string) => `v/${id}/${name}`,
  greetings: (id: string, set: string, n: number) => `greet/${id}/${set}/${String(n).padStart(2, "0")}`,
  turn: (id: string) => `t/${id}`,
  /** A stop asked by another page for the turn of `t/{id}`: a key of its own, so that asking never
   *  races the page that rewrites the root at every beat. */
  turnStop: (id: string) => `t/${id}/stop`,
  /** A card being written by the assistant, rewritten by the page writing it as a turn's root is. */
  assist: (id: string) => `t/assist/${id}`,
  /** A stop asked by another page for that card, in a key of its own for the same reason. */
  assistStop: (id: string) => `t/assist/${id}/stop`,
  /** What the person had written when the card began, written once in slices of a set its root names. */
  assistPart: (id: string, set: string, n: number) => `ta/${id}/${set}/${String(n).padStart(2, "0")}`,
  /** What the page learned of a model the host served, by the name the host gave it: a model, not
   *  an AI, as this edition has none. */
  hostModel: (name: string) => `hm/${name}`,
  /** What one page's calls to models cost on one day: `w` is drawn by that page, the only one that ever
   *  creates the key. */
  spendDay: (day: string, w: string) => `spend/${day}/${w}`,
  /** Since when this edition counts what calls cost. */
  spending: "meta/spending",
};

/** What is written once, under a name of its own, and never changed: a slice, an image, a page of
 *  a story, a summary. No page keeps one once it has read it. */
export const isLeaf = (key: string): boolean => /^(lore|card|notes|greet|media|m|fs|ff|v|ta)\//.test(key);

type Device = Record<string, { v: string; t: number }>;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown) => typeof value === "string";
const isInteger = (value: unknown) => typeof value === "number" && Number.isInteger(value);
const isList = (value: unknown) => Array.isArray(value);

/** The least each root must hold to be read at all, by its key. Nothing more is checked here: what
 *  a reader needs beyond it, it checks itself. */
const ROOTS: [match: (key: string) => boolean, shape: (value: Record<string, unknown>, key: string) => boolean][] = [
  [(key) => key === keys.schema, (v) => typeof v.version === "number"],
  [(key) => key === keys.clock, (v) => isString(v.n)],
  [(key) => key === keys.swept, (v) => (v.last === undefined || isString(v.last)) && (v.started === undefined || isString(v.started))],
  [(key) => key === keys.spending, (v) => isString(v.since)],
  [(key) => key === keys.settings, (v) => isObject(v.values) && (v.default_persona === null || isString(v.default_persona))],
  [(key) => key === keys.device, (v) => Object.values(v).every((d) => isObject(d) && isString(d.v) && typeof d.t === "number")],
  [(key) => /^char\/[^/]+$/.test(key), (v) => v.deleting === true || (isString(v.id) && isString(v.name))],
  [(key) => /^per\/[^/]+$/.test(key), (v) => isString(v.id) && isString(v.name)],
  [
    (key) => /^c\/[^/]+$/.test(key),
    (v) => isString(v.id) && isString(v.character_id) && isList(v.pages) && isList(v.tail) &&
      isInteger(v.last_position) && isList(v.recent),
  ],
  [(key) => /^f\/[^/]+$/.test(key), (v) => isList(v.facts) && isList(v.rows) && isInteger(v.position) && isString(v.summary)],
  [(key) => /^t\/[^/]+$/.test(key), (v) => (v.turn === null || isObject(v.turn)) && (v.last === null || isObject(v.last))],
  [(key) => /^t\/[^/]+\/stop$/.test(key), (v) => isString(v.reply)],
  [(key) => /^t\/assist\/[^/]+$/.test(key), (v) => (v.client_id === null || isString(v.client_id)) && isString(v.page) && isString(v.text) &&
    typeof v.done === "boolean"],
  [(key) => /^v\/[^/]+\/[^/]+$/.test(key), (v) => isString(v.m) && isObject(v.v) &&
    Object.values(v.v).every((kept) => isObject(kept) && isString(kept.t))],
  // Each of its lines too: they are added up together, and one that is none would spoil the sums of all.
  [
    (key) => /^spend\/[^/]+\/[^/]+$/.test(key),
    (v, key) => v.day === key.split("/")[1] && isString(v.w) && isList(v.taken) && isObject(v.lines) && Object.values(v.lines).every((line) =>
      isObject(line) && [line.id, line.started_at, line.day, line.purpose, line.outcome, line.model_id].every(isString) &&
      [line.tokens_in, line.tokens_out].every((count) => typeof count === "number")),
  ],
  [(key) => key.startsWith("hm/"), (v) => v.token_ratio === undefined || v.token_ratio === null || typeof v.token_ratio === "number"],
];

/** The least shape of what a key holds, seen without `_ops`. A key outside the table (a leaf) is
 *  well formed when it is an object. */
export function wellFormed(key: string, value: unknown): boolean {
  if (!isObject(value)) return false;
  const root = ROOTS.find(([match]) => match(key));
  return root ? root[1](value, key) : true;
}

let opening: Promise<Device> | null = null;

/** Reads the three keys of the opening at once; a version this edition does not know stops
 *  everything before anything is written. Then creates those that are missing, the version last:
 *  an opening stopped half way is finished by the next one, which still finds no version. */
function open(): Promise<Device> {
  if (opening) return opening;
  const started = (async () => {
    const [schema, settings, device] = await Promise.all([
      readBeforeOpening<{ version: number }>(keys.schema),
      readBeforeOpening(keys.settings),
      readBeforeOpening<Device>(keys.device),
    ]);
    if (schema && schema.value.version !== SCHEMA) {
      throw new DataError(`This storage was written by schema ${schema.value.version}.`, { kind: "schema" });
    }
    if (!settings) {
      await updateBeforeOpening(keys.settings, (now) => (now ? undefined : { values: {}, default_persona: null }), {
        create: true,
      });
    }
    let kept = device?.value ?? null;
    if (!device) {
      const made = await updateBeforeOpening<Device>(keys.device, (now) => (now ? undefined : {}), { create: true });
      kept = made.after ?? made.before;
    }
    if (!schema) {
      await updateBeforeOpening(keys.schema, (now) => (now ? undefined : { version: SCHEMA }), { create: true });
    }
    return kept ?? {};
  })();
  // A failure is not kept: the next call tries again, and a version still unknown stops it again.
  started.catch(() => {
    if (opening === started) opening = null;
  });
  opening = started;
  return started;
}

/** Settled once the storage is known to be this edition's, and its opening keys exist. */
export async function opened(): Promise<void> {
  await open();
}

/** `dev/all` as the opening read or created it, so that the device asks for nothing more. */
export function openedDevice(): Promise<Device> {
  return open();
}
