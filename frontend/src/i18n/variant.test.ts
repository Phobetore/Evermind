import { expect, test } from "vitest";
import { variantOf } from "./variant";

const has = (known: string[]) => (key: string) => known.includes(key);

test("the anna edition reads its own wording when there is one, and the common one otherwise", () => {
  const known = has(["nav.tagline", "nav.tagline@anna", "nav.other"]);
  expect(variantOf("nav.tagline", "anna", known)).toBe("nav.tagline@anna");
  expect(variantOf("nav.other", "anna", known)).toBe("nav.other");
  expect(variantOf("nav.unknown", "anna", known)).toBe("nav.unknown");
});

test("the self-hosted edition never reads a variant", () => {
  const known = has(["nav.tagline", "nav.tagline@anna"]);
  expect(variantOf("nav.tagline", "http", known)).toBe("nav.tagline");
});
