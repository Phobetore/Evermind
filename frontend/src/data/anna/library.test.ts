import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { FakeStore } from "./fake/store";
import { openWindow } from "./fake/window";

const shelf = fileURLToPath(new URL("../../../../library/", import.meta.url));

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

  test("a file is read back from a data: address, as a portrait's whole image is given", async () => {
    const { data } = await openWindow(new FakeStore());
    const file = await data.file("data:image/webp;base64,AAEC");
    expect(file.type).toBe("image/webp");
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([0, 1, 2]);
  });
});
