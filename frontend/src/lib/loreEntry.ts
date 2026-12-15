import type { LoreEntryInput } from "@/data";
import { addTag } from "@/lib/tags";

/** What a lorebook entry made here starts as: the same values the server gives one that arrives
 *  without them, so an entry looks the same whichever side made it. */
export const NEW_LORE_ENTRY: Omit<LoreEntryInput, "keys" | "content"> = {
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
};

export function newLoreEntry(keys: string[], content: string): LoreEntryInput {
  // The list is copied: two entries must not share the one array.
  return { ...NEW_LORE_ENTRY, secondary_keys: [], keys, content };
}

/** The entry being typed under the lorebook, not added yet: its keywords, the word still in their
 *  box, and its content. It belongs to the form, which saves it with the card. */
export interface LoreDraft {
  keys: string[];
  typing: string;
  content: string;
}

export const NO_LORE_DRAFT: LoreDraft = { keys: [], typing: "", content: "" };

/** What the draft holds, a word typed and never made a tag being a keyword all the same: the person
 *  sees it in the box. Null when nothing is typed, or spaces alone. */
export function draftHeld(draft: LoreDraft): { keys: string[]; content: string } | null {
  const keys = addTag(draft.keys, draft.typing);
  const content = draft.content.trim();
  return keys.length || content ? { keys, content } : null;
}

export type ReadDraft =
  | { kind: "none" }
  | { kind: "entry"; entry: LoreEntryInput }
  | { kind: "unfinished"; missing: "keys" | "content" };

/** What the draft is to a save: nothing, the entry "Add entry" would make of it, or half an entry,
 *  which cannot be saved and must not be dropped without a word. */
export function readLoreDraft(draft: LoreDraft): ReadDraft {
  const held = draftHeld(draft);
  if (!held) return { kind: "none" };
  if (held.keys.length === 0) return { kind: "unfinished", missing: "keys" };
  if (!held.content) return { kind: "unfinished", missing: "content" };
  return { kind: "entry", entry: newLoreEntry(held.keys, held.content) };
}
