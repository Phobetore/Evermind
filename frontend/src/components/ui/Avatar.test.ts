import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { Avatar } from "./Avatar";

/** The initial an avatar without a picture shows for a name. */
function initial(name: string): string {
  const drawn = renderToStaticMarkup(createElement(Avatar, { name }));
  return /<span[^>]*>(.*)<\/span>/.exec(drawn)![1];
}

// A name is whatever its owner typed: its first character is drawn whole, never half of it.
test.each([
  ["\u{1F600}\u{1F600}\u{1F600}", "\u{1F600}"],
  ["\u{1F1EB}\u{1F1F7} Marianne", "\u{1F1EB}\u{1F1F7}"],
  ["\u{1F468}\u200D\u{1F469}\u200D\u{1F467} family", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}"],
  ["\u{1F44D}\u{1F3FD} thumbs", "\u{1F44D}\u{1F3FD}"],
  ["\u{1D49C}lice", "\u{1D49C}"],
  ["e\u0301lo\u00efse", "E\u0301"],
])("a name that starts with %s shows it whole", (name, shown) => {
  expect(initial(name)).toBe(shown);
});

// Round or in a tile, a picture taller than its box loses more under its foot than over its head, where the face is; one
// wider than its box is cut the same on both sides, whatever is said of its height.
test("a picture is framed by its upper part, as the one behind a story is", () => {
  const drawn = renderToStaticMarkup(createElement(Avatar, { name: "Vane", src: "vane.png" }));
  expect(/class="([^"]*)"/.exec(drawn)![1].split(" ")).toEqual(expect.arrayContaining(["object-cover", "object-[50%_20%]"]));
});

test("a usual name shows its first letter in capitals, and an empty one a question mark", () => {
  expect(initial("  vane")).toBe("V");
  expect(initial("\u00e9lo\u00efse")).toBe("\u00c9");
  expect(initial("")).toBe("?");
});
