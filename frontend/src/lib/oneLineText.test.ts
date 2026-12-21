import { describe, expect, test } from "vitest";
import { oneLineText, oneLineTitle } from "./oneLineText";

const FAMILY = "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}"; // one emoji, three people joined by ZWJ

// The same list is in backend/tests/test_names_one_line.py: both editions clean a name alike.
const SAME_IN_BOTH: [string, string][] = [
  ["Alice", "Alice"],
  ["Zoë Éléonore", "Zoë Éléonore"],
  ["Ana  María", "Ana  María"],
  [" Alice ", " Alice "],
  ["שלום עליכם", "שלום עליכם"],
  ["\u200fRTL", "\u200fRTL"],
  [FAMILY, FAMILY],
  ["A\u00a0B", "A\u00a0B"],
  ["A\x00B", "A B"],
  ["A\tB", "A B"],
  ["A\nB", "A B"],
  ["A\r\nB", "A B"],
  ["A\x7fB", "A B"],
  ["A\x85B", "A B"],
  ["A\x9fB", "A B"],
  ["A\u2028B", "A B"],
  ["A\u2029B", "A B"],
  ["A \n B", "A B"],
  ["A  \t\t  B", "A B"],
  ["\nAlice\n", "Alice"],
  [" \tAlice", "Alice"],
  ["Alice \r\n", "Alice"],
  [" Alice\tB ", " Alice B "],
  ["A\u00a0\nB", "A\u00a0 B"],
  ["A\x00\u200dB", "A \u200dB"],
  ["\t\n\x00 ", ""],
  ["", ""],
];

describe("oneLineText", () => {
  test.each(SAME_IN_BOTH)("%j is made one line as the server makes it", (sent, kept) => {
    expect(oneLineText(sent)).toBe(kept);
  });

  test("a family emoji is still one character once cleaned", () => {
    const cleaned = oneLineText(`\t${FAMILY}\n`);
    expect(cleaned).toBe(FAMILY);
    expect([...new Intl.Segmenter().segment(cleaned)]).toHaveLength(1);
  });

  test("a title is cut at 200 characters as Python counts them, once on one line", () => {
    expect(oneLineTitle("é".repeat(500))).toBe("é".repeat(200));
    expect(oneLineTitle("\u{1f30a}".repeat(300))).toBe("\u{1f30a}".repeat(200));
    expect(oneLineTitle("\n".repeat(50) + "a\n".repeat(300))).toBe("a ".repeat(100).slice(0, 200));
  });
});
