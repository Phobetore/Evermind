import { expect, test } from "vitest";
import { data } from "@/data";
import type { DataSource } from "@/data";

test("an edition may come without connections, a password, an update check, spending or a backup", () => {
  const {
    edition, patience, characters, personas, conversations, messages, memories, turns, library, settings, ways, file, device,
  } = data;
  const bare: DataSource = {
    edition, patience, characters, personas, conversations, messages, memories, turns, library, settings, ways, file, device,
    remoteImages: false,
  };
  expect(bare.connections).toBeUndefined();
  expect(bare.access).toBeUndefined();
  expect(bare.updates).toBeUndefined();
  expect(bare.spending).toBeUndefined();
  expect(bare.backup).toBeUndefined();
});

test("the server's edition shows an image of another site on a tap", () => {
  expect(data.remoteImages).toBe(true);
});

test("the server's edition waits ten seconds for an answer, and the browser edition a minute", async () => {
  expect(data.patience).toBe(10_000);
  const anna = await import("./anna/index");
  expect(anna.data.patience).toBe(60_000);
});
