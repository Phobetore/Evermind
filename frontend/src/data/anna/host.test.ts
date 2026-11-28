import { expect, test } from "vitest";
import { connect, useHost } from "./host";
import { FakeHost, FakeStore } from "./fake/store";

test("a connection that failed is tried again on the next call", async () => {
  // The platform's SDK is not served to the tests, so loading it fails.
  const first = connect();
  await expect(first).rejects.toBeDefined();
  const second = connect();
  expect(second).not.toBe(first);
  await expect(second).rejects.toBeDefined();

  // Once a connection is made, it is the one every call gets.
  const fake = new FakeHost(new FakeStore());
  useHost(fake);
  expect(await connect()).toBe(fake);
  expect(connect()).toBe(connect());
});
