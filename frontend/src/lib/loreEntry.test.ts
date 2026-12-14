import { expect, test } from "vitest";
import { draftHeld, newLoreEntry, NO_LORE_DRAFT, readLoreDraft } from "./loreEntry";

test("a new entry has the server's defaults", () => {
  // Written out here on purpose: these are the values of LoreEntryIn on the server.
  expect(newLoreEntry(["tide"], "It turns at noon.")).toEqual({
    keys: ["tide"],
    content: "It turns at noon.",
    enabled: true,
    origin: null,
    comment: "",
    constant: false,
    selective: false,
    secondary_keys: [],
    selective_logic: 0,
    insertion_order: 100,
    position: 1,
    depth: 4,
    role: "system",
    whole_words: true,
    exclude_recursion: false,
    prevent_recursion: false,
  });
});

const draft = (keys: string[], typing: string, content: string) => ({ keys, typing, content });

test("a draft with nothing in it is nothing to keep", () => {
  expect(readLoreDraft(NO_LORE_DRAFT)).toEqual({ kind: "none" });
  expect(readLoreDraft(draft([], "  ", " \n"))).toEqual({ kind: "none" });
});

test("a draft with a keyword and a content is the entry Add would make", () => {
  expect(readLoreDraft(draft(["tide"], "", " It turns at noon. "))).toEqual({
    kind: "entry", entry: newLoreEntry(["tide"], "It turns at noon."),
  });
});

test("the word still in the box counts as a keyword, once", () => {
  expect(readLoreDraft(draft([], " moon ", "It is full."))).toEqual({
    kind: "entry", entry: newLoreEntry(["moon"], "It is full."),
  });
  expect(readLoreDraft(draft(["Moon"], "moon", "It is full."))).toEqual({
    kind: "entry", entry: newLoreEntry(["Moon"], "It is full."),
  });
});

test("a draft with only one of the two cannot be an entry", () => {
  expect(readLoreDraft(draft(["tide"], "", "  "))).toEqual({ kind: "unfinished", missing: "content" });
  expect(readLoreDraft(draft([], "tide", ""))).toEqual({ kind: "unfinished", missing: "content" });
  expect(readLoreDraft(draft([], "", "It turns at noon."))).toEqual({ kind: "unfinished", missing: "keys" });
});

test("what a draft holds is told whichever half it has, the word still in the box with its keywords", () => {
  expect(draftHeld(NO_LORE_DRAFT)).toBeNull();
  expect(draftHeld(draft([], "  ", " \n"))).toBeNull();
  expect(draftHeld(draft(["tide"], " moon ", ""))).toEqual({ keys: ["tide", "moon"], content: "" });
  expect(draftHeld(draft([], "", " It turns at noon. "))).toEqual({ keys: [], content: "It turns at noon." });
});
