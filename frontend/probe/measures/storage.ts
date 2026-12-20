/** The storage's rules, measured again on the host as it is now, under `probe/s/` only, and the
 *  edition's own count of a value's size held against the host's for the characters JSON escapes.
 *  Every key it wrote is deleted before it answers. */
import { connect, type AnnaStorage } from "@/data/anna/host";
import { inBatches, MAX_VALUE, sizeOf } from "@/data/anna/kv";
import { listAll } from "../log";
import type { PlainStep } from "../steps";

export const UNDER = "probe/s/";
/** Rounds of three writes made together under one `if_match`. */
export const ROUNDS = 10;
/** Keys written for the listing: more than one page of the host's, fewer than its largest. */
const LISTED = 120;
/** What a segment of a key may hold, documented. */
const SEGMENT = 128;

const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code ?? null;

/** A write, accepted with the size the host counted, or refused with its code. */
async function tried(storage: AnnaStorage, key: string, value: unknown, more: { if_match?: string; metadata?: Record<string, unknown> } = {}) {
  try {
    const { size_bytes, etag } = await storage.set({ key: UNDER + key, value, ...more });
    return { accepted: true as const, size_bytes, etag };
  } catch (error) {
    return { accepted: false as const, code: codeOf(error) };
  }
}

/** What a row shows of a write: its etag is the host's business. */
const shown = (got: Awaited<ReturnType<typeof tried>>) =>
  got.accepted ? { accepted: true, size_bytes: got.size_bytes } : { accepted: false, code: got.code };

const sizes = async (storage: AnnaStorage) => {
  const values: [string, unknown][] = [
    ["1,000 a", "a".repeat(1_000)],
    ["1,000 é", "é".repeat(1_000)],
    ["1,000 日", "日".repeat(1_000)],
    ["1,000 emoji", "\u{1F600}".repeat(1_000)],
    ["100 keys", Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, i]))],
  ];
  const out = [];
  for (const [what, value] of values) {
    const got = await tried(storage, "size", value);
    out.push({ what, size_bytes: got.accepted ? got.size_bytes : null, sizeOf: sizeOf(value) });
  }
  return out;
};

/** Values at the limit and one byte over it: two bytes a character, then one. */
const limit = async (storage: AnnaStorage) => {
  const values: [string, string][] = [
    ["131,071 é", "é".repeat(131_071)],
    ["131,072 é", "é".repeat(131_072)],
    ["262,142 a", "a".repeat(262_142)],
    ["262,143 a", "a".repeat(262_143)],
  ];
  const out = [];
  for (const [what, value] of values) out.push({ what, sizeOf: sizeOf(value), ...shown(await tried(storage, "limit", value)) });
  return out;
};

/** Three writes under the same etag, sent together: how many of them won, each round. */
const ifMatch = async (storage: AnnaStorage) => {
  const winners: number[] = [];
  const codes = new Set<unknown>();
  for (let round = 0; round < ROUNDS; round++) {
    const first = await tried(storage, "if-match", { round });
    if (!first.accepted) throw new Error("The write the rounds start from was refused.");
    const three = await Promise.all(["a", "b", "c"].map((who) => tried(storage, "if-match", { round, who }, { if_match: first.etag })));
    winners.push(three.filter((got) => got.accepted).length);
    for (const got of three) if (!got.accepted) codes.add(got.code);
  }
  return { rounds: ROUNDS, winners, codes: [...codes] };
};

const conditionalDelete = async (storage: AnnaStorage) => {
  const key = UNDER + "delete";
  const written = await tried(storage, "delete", { n: 1 });
  if (!written.accepted) throw new Error("The key to delete was refused.");
  const refusal = (work: Promise<unknown>) => work.then(() => null, codeOf);
  const wrongEtag = await refusal(storage.delete({ key, if_match: "0".repeat(32) }));
  const keptAfterWrong = (await storage.get({ key })).exists;
  const rightEtag = (await refusal(storage.delete({ key, if_match: written.etag }))) === null && !(await storage.get({ key })).exists;
  const absent = await refusal(storage.delete({ key }));
  return { wrongEtag, keptAfterWrong, rightEtag, absent };
};

const listing = async (storage: AnnaStorage) => {
  const prefix = UNDER + "list/";
  const keys = Array.from({ length: LISTED }, (_, i) => `${prefix}${String(LISTED - i).padStart(3, "0")}`);
  await inBatches(keys.map((key) => () => storage.set({ key, value: { n: key } })));
  const first = await storage.list({ prefix });
  const most = await storage.list({ prefix, limit: 500 });
  const listed = most.items.map((item) => item.key);
  return {
    keys: LISTED, firstPage: first.items.length, nextCursor: first.next_cursor !== null, at500: most.items.length,
    sorted: listed.join("\n") === [...listed].sort().join("\n"),
  };
};

const keyOrder = async (storage: AnnaStorage) => {
  await tried(storage, "order", { object: { z: 1, a: 2, m: 3 }, array: [3, 1, 2] });
  const back = (await storage.get({ key: UNDER + "order" })).value as { object: object; array: number[] };
  return { objectOrderKept: Object.keys(back.object).join() === "z,a,m", arrayOrderKept: back.array.join() === "3,1,2" };
};

const metadata = async (storage: AnnaStorage) => {
  const key = UNDER + "meta";
  const listed = async () => (await storage.list({ prefix: key })).items.find((item) => item.key === key)?.metadata ?? null;
  await tried(storage, "meta", { n: 1 }, { metadata: { probe: "kept" } });
  const withThem = await listed();
  await tried(storage, "meta", { n: 1 });
  return { withThem, afterAWriteWithout: await listed() };
};

const segments = async (storage: AnnaStorage) => {
  const out = [];
  for (const length of [SEGMENT, SEGMENT + 1]) out.push({ length, ...shownSegment(await tried(storage, "x".repeat(length), { n: 1 })) });
  return out;
};
const shownSegment = (got: Awaited<ReturnType<typeof tried>>) => (got.accepted ? { accepted: true } : { accepted: false, code: got.code });

/** The characters JSON writes as two bytes or six, each filling a value to the limit, the rest made
 *  up with letters; then one more of it. */
const ESCAPED: [string, string][] = [["quote", '"'], ["backslash", "\\"], ["newline", "\n"], ["U+0001", "\u0001"]];

export function filledWith(char: string, name: string): { f: string; s: string } {
  const each = sizeOf(char) - 2;
  const room = MAX_VALUE - sizeOf({ f: name, s: "" });
  const count = Math.floor(room / each);
  return { f: name, s: char.repeat(count) + "a".repeat(room - count * each) };
}

const escapes = async (storage: AnnaStorage) => {
  const out = [];
  for (const [name, char] of ESCAPED) {
    const value = filledWith(char, name);
    const over = { f: name, s: value.s + char };
    out.push({
      char: name, sizeOf: sizeOf(value), ...shown(await tried(storage, "escape", value)),
      over: { sizeOf: sizeOf(over), ...shown(await tried(storage, "escape", over)) },
    });
  }
  return out;
};

/** Whatever is under `probe/s/`, deleted; what is left after. */
async function cleared(storage: AnnaStorage): Promise<number> {
  const keys = (await listAll(storage, UNDER)).map((item) => item.key);
  await inBatches(keys.map((key) => () => storage.delete({ key }).catch(() => undefined)));
  return (await listAll(storage, UNDER)).length;
}

export const storageStep: PlainStep = {
  name: "storage",
  run: async () => {
    const { storage } = await connect();
    try {
      const found = {
        sizes: await sizes(storage), limit: await limit(storage), ifMatch: await ifMatch(storage),
        conditionalDelete: await conditionalDelete(storage), listing: await listing(storage), keyOrder: await keyOrder(storage),
        metadata: await metadata(storage), segments: await segments(storage), escapes: await escapes(storage),
      };
      return { ...found, left: await cleared(storage) };
    } finally {
      // Left by a measure that failed half way: nothing stays.
      await cleared(storage).catch(() => undefined);
    }
  },
};
