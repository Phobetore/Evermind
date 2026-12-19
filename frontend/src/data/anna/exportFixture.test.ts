import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { ExportFiles } from "./exportFile";
import { anew, read, taken } from "./fake/exports";
import { seedEveryField } from "./fake/exportSeed";
import { FakeStore } from "./fake/store";

// The sample export both sides read (exportFormat.test.ts, backend/tests/test_export_format.py) is
// what the exporter writes of a storage with something in every field. EVERMIND_WRITE_EXPORTS=1 writes
// it again, once the format or what is kept has changed on purpose.

const sample = (n: number) => fileURLToPath(new URL(`../../../../backend/tests/exports/v1-every-field-${n}of2.evermind`, import.meta.url));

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
  return <T>(line: T): T => {
    // Not those of the images, which are twice as long: they are the prints of their bytes.
    const out = JSON.parse(JSON.stringify(line).replace(/\b[0-9a-f]{32}\b/g, named)) as T & { meta?: { context?: unknown } };
    if (out.meta?.context) out.meta.context = numbered(out.meta.context);
    return out;
  };
}

test("the sample both sides read is what is written of a storage with something in every field", async () => {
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
  for (const [n, { text }] of parts.entries()) {
    if (process.env.EVERMIND_WRITE_EXPORTS === "1") writeFileSync(sample(n + 1), text);
    expect(text).toBe(readFileSync(sample(n + 1), "utf8"));
  }
});
