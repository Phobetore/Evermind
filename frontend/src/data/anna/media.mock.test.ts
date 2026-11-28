import { expect, test, vi } from "vitest";
import { fakePrepare } from "./fake/media";

// The stand-in in place of the real `prepare`, for this file only. A test that opens windows must not
// copy this line: a module replaced by a hoisted `vi.mock` outlives `vi.resetModules`, so every
// window would share the first one's media module, and its `whole` and `copyOf` would read through
// that window's storage. It puts
//   vi.doMock("./media", async (real) => ({ ...(await real<object>()), prepare: fakePrepare }));
// in its window helper instead, before each `openWindow`, as characters.test.ts does.
vi.mock("@/data/anna/media", async (real) => ({ ...(await real<object>()), prepare: fakePrepare }));

test("replacing prepare by the stand-in loads, and keeps the rest of the module", async () => {
  const media = await import("@/data/anna/media");
  expect(media.prepare).toBe(fakePrepare);
  expect(typeof media.fit).toBe("function");
  expect(media.MAX_UPLOAD).toBe(15 * 1024 * 1024);
});
