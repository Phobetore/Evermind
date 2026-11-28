import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test, vi } from "vitest";
import { FakeStore } from "./fake/store";
import { openWindow } from "./fake/window";

const shelf = fileURLToPath(new URL("../../../../library/", import.meta.url));

afterEach(() => vi.unstubAllGlobals());

describe("the starter library", () => {
  test("the six starter cards are listed by file name, each with its portrait", async () => {
    const { data } = await openWindow(new FakeStore());
    const items = await data.library.list();
    const names = readdirSync(shelf).filter((name) => name.endsWith(".json")).sort();
    expect(names).toHaveLength(6);
    expect(items.map((item) => item.filename)).toEqual(names);
    for (const item of items) {
      expect(item.card).toEqual(JSON.parse(readFileSync(shelf + item.filename, "utf8")));
      expect(item.has_avatar).toBe(true);
      expect(data.library.avatarUrl(item.filename)).toMatch(/\.jpg$/);
    }
  });

  test("an unknown card has no portrait to read", async () => {
    const { data } = await openWindow(new FakeStore());
    const url = data.library.avatarUrl("nope.json");
    expect(url).not.toMatch(/\.jpg$/);
    expect(url).not.toBe("");
    await expect(data.file(url)).rejects.toMatchObject({
      name: "DataError", kind: "not_found", resource: "illustration", status: 404,
    });
  });

  test("a file is given up with its signal, or as unanswered past its time, as the HTTP source gives it up", async () => {
    const { data } = await openWindow(new FakeStore());
    const gone = new AbortController();
    gone.abort(new DOMException("Aborted", "AbortError"));
    await expect(data.file("data:image/webp;base64,AAEC", { signal: gone.signal })).rejects.toMatchObject({ name: "AbortError" });
    await expect(data.file(data.library.avatarUrl("x.json"), { signal: gone.signal })).rejects.toMatchObject({ name: "AbortError" });

    const given: (AbortSignal | undefined)[] = [];
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      given.push(init.signal ?? undefined);
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
    });
    const asked = new AbortController();
    const reading = data.file("assets/portrait.jpg", { signal: asked.signal });
    asked.abort(new DOMException("Called off", "AbortError"));
    await expect(reading).rejects.toMatchObject({ name: "AbortError" });
    expect(given[0]).toBeInstanceOf(AbortSignal);
    await expect(data.file("assets/portrait.jpg", { within: 20 })).rejects.toMatchObject({ name: "DataError", kind: "network" });
  });

  test("a file whose answer has begun is read whole, however long its body takes past its time", async () => {
    const { data } = await openWindow(new FakeStore());
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1]));
          init.signal?.addEventListener("abort", () => controller.error(new DOMException("Aborted", "AbortError")));
          setTimeout(() => {
            if (init.signal?.aborted) return;
            controller.enqueue(new Uint8Array([2]));
            controller.close();
          }, 80);
        },
      });
      return Promise.resolve(new Response(body, { headers: { "content-type": "image/jpeg" } }));
    });
    const file = await data.file("assets/portrait.jpg", { within: 20 });
    expect(file.type).toBe("image/jpeg");
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([1, 2]);
  });

  test("a file is read back from a data: address, as a portrait's whole image is given", async () => {
    const { data } = await openWindow(new FakeStore());
    const file = await data.file("data:image/webp;base64,AAEC");
    expect(file.type).toBe("image/webp");
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([0, 1, 2]);
  });
});
