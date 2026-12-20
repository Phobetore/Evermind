import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { ExportFiles } from "./exportFile";
import { anew, read, taken } from "./fake/exports";
import { seedEveryField } from "./fake/exportSeed";
import { viewOf } from "./fake/exportView";
import { FakeStore } from "./fake/store";

// The sample export both sides read (exportFormat.test.ts, backend/tests/test_export_format.py) is
// what the exporter writes of a storage with something in every field. Beside it is what this edition
// shows of that storage, at the same moment, which an import of the sample is held to
// (backend/tests/test_import_round_trip.py). EVERMIND_WRITE_EXPORTS=1 writes both again, once the format,
// what is kept, what is shown or what the model is asked has changed on purpose.

const beside = (name: string) => fileURLToPath(new URL(`../../../../backend/tests/exports/v1-every-field${name}`, import.meta.url));

/** Held to be what the file of that name has. */
function heldTo(name: string, text: string): void {
  if (process.env.EVERMIND_WRITE_EXPORTS === "1") writeFileSync(beside(name), text);
  expect(text).toBe(readFileSync(beside(name), "utf8"));
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** The same value at every run: each name drawn, by the rank it is first met at; and what a prompt
 *  weighed, which moves with any word of the prompts, numbered in its order. */
function steady() {
  const names = new Map<string, string>();
  const named = (name: string) => names.get(name) ?? names.set(name, `id-${names.size + 1}`).get(name)!;
  const numbered = (value: unknown, next = { n: 0 }): unknown => {
    if (typeof value === "number") return ++next.n;
    if (Array.isArray(value)) return value.map((inner) => numbered(inner, next));
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, numbered(inner, next)]));
  };
  // Not the names of the images, which are twice as long: they are the prints of their bytes.
  return <T>(value: T): T => JSON.parse(JSON.stringify(value).replace(/\b[0-9a-f]{32}\b/g, named),
    (name, inner: unknown) => (name === "context" ? numbered(inner) : inner)) as T;
}

test("the sample both sides read is what is written of a storage with something in every field, and shown of it", async () => {
  const w = await anew(await seedEveryField(new FakeStore()));
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 8, 23) });
  const stable = steady();
  const first = stable(await w.exporter.header());
  const { lines, said } = await taken(w);
  // Plain, for it to be read and compared as a text.
  vi.stubGlobal("CompressionStream", undefined);
  const files = new ExportFiles(first, { partMax: 10_500 });
  for (const line of lines) await files.take(stable(line));
  const parts = await Promise.all((await files.close(said.counts)).map(read));
  expect(parts).toHaveLength(2);
  for (const [n, { text }] of parts.entries()) heldTo(`-${n + 1}of2.evermind`, text);
  heldTo(".expected.json", `${JSON.stringify(stable(await viewOf(w, stable)), null, 1)}\n`);
});
