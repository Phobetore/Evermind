import { expect, test } from "vitest";
import { FakeStore } from "./fake/store";
import { openWindow } from "./fake/window";

test("no reply is being written, and a conversation that is not there has no revision", async () => {
  const { data } = await openWindow(new FakeStore());
  expect(await data.turns.state("f".repeat(32))).toEqual({ running: false, outcome: null, revision: null });
  const events: unknown[] = [];
  await data.turns.follow("f".repeat(32), (event) => events.push(event));
  expect(events).toEqual([{ end: true }]);
  await expect(data.turns.stop("f".repeat(32))).rejects.toMatchObject({ name: "DataError", kind: "unavailable" });
  await expect(data.turns.impersonate("f".repeat(32))).rejects.toMatchObject({ name: "DataError", kind: "unavailable" });
});
