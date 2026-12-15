import type { CardCharacter, CardText, LoreEntryInput } from "@/data";
import { splitExamples } from "@/engine";
import type { NoteRole } from "@/types";
import { bookEntries, cardFields, FIELDS, isNewerV3, isObject, isStorable, isText, NAME_LENGTH, text, texts } from "./read";

// What an import says it did with a card: what Evermind uses, and what it only keeps for the export.

export type ReportKey =
  | "greetings" | "lore" | "loreConstant" | "secondaryKeys" | "depthEntries" | "characterNote"
  | "postHistory" | "systemPrompt" | "examples" | "nickname"
  | "extensions" | "loreNotStored" | "outletEntries" | "otherPlaces" | "regexKeys" | "decorators"
  | "loreSettings" | "bookSettings" | "groupGreetings" | "assets" | "multilingualNotes"
  | "unreadFields" | "otherChunk"
  // Only in what a re-reading adds: the fields it brings up to date, by their name.
  | "fields";

export interface ReportLine {
  key: ReportKey;
  count?: number;
  names?: string[];
  /** The roles the card asked for that Evermind does not follow: kept for the export alone. */
  roles?: NoteRole[];
}

export interface ImportReport {
  /** Read, kept in Evermind's fields, and used. */
  used: ReportLine[];
  /** Kept whole in the card for its export, not used. */
  kept: ReportLine[];
  /** The card says it is of a version newer than 3.0: read all the same. */
  newer: boolean;
}

/** The entry settings SillyTavern honours and Evermind does not, in `extensions` but for the two
 *  that sit on the entry itself. `match_*` stands for every one but `match_whole_words`. */
const ENTRY_SETTINGS = [
  "probability", "useProbability", "group", "group_override", "group_weight", "use_group_scoring",
  "sticky", "cooldown", "delay", "scan_depth", "case_sensitive", "match_*", "triggers",
  "ignore_budget", "delay_until_recursion", "vectorized", "automation_id", "priority",
];
const BOOK_SETTINGS = ["scan_depth", "token_budget", "recursive_scanning"];

/** The roles of these that Evermind does not follow, once each, as the form lists them. Every
 *  text at a depth goes in as a note for the story, not in anyone's voice: what a system role
 *  asks for already, so it is never said. */
function rolesNotFollowed(roles: NoteRole[]): Pick<ReportLine, "roles"> {
  const asked = (["user", "assistant"] as const).filter((role) => roles.includes(role));
  return asked.length > 0 ? { roles: asked } : {};
}

/** A setting that says something: not absent, nor null, false, 0, "" or []. */
const isSet = (value: unknown) =>
  value !== undefined && value !== null && value !== false && value !== 0 && value !== ""
  && !(Array.isArray(value) && value.length === 0);

/** A key is an expression only by its form: /…/ and its flags. */
function isRegexKey(key: string) {
  const end = key.lastIndexOf("/");
  return key.startsWith("/") && end > 1 && /^[a-z]*$/.test(key.slice(end + 1));
}

/** The settings of the list that some entry gives, in the list's order. */
function settingsOf(entries: Record<string, unknown>[]): string[] {
  const names: string[] = [];
  for (const name of ENTRY_SETTINGS) {
    for (const entry of entries) {
      const extensions = isObject(entry.extensions) ? entry.extensions : {};
      if (name === "match_*") {
        for (const key of Object.keys(extensions)) {
          if (key.startsWith("match_") && key !== "match_whole_words" && isSet(extensions[key]) && !names.includes(key)) names.push(key);
        }
        continue;
      }
      const value = name === "priority" ? entry.priority
        : name === "case_sensitive" && isSet(entry.case_sensitive) ? entry.case_sensitive : extensions[name];
      if (isSet(value) && !(name === "probability" && value === 100) && !names.includes(name)) names.push(name);
    }
  }
  return names;
}

/** A value that says something Evermind cannot read as text: null counts as saying nothing. */
const unreadable = (value: unknown) => value !== undefined && value !== null && !isText(value);

/** A list of texts, or one text alone, that holds something else somewhere. */
const unreadableList = (value: unknown) => Array.isArray(value) ? value.some(unreadable) : unreadable(value);

/** The fields Evermind reads as text, or as lists of texts, that held something else: what the
 *  reading left out, by its place in the card. The card keeps it all the same. `flat` for a V1
 *  card, whose notes may be its `creatorcomment`. */
function unreadFields(fields: Record<string, unknown>, flat: boolean): string[] {
  const names = [...Object.keys(FIELDS), "nickname"].filter((key) => unreadable(fields[key]));
  // A name longer than the server takes loses its end: the card keeps it whole, but it is said,
  // under a name of its own so that it never reads as a name that held something else.
  if (typeof fields.name === "string" && [...fields.name.toWellFormed().trim()].length > NAME_LENGTH) names.push("name.cut");
  // The nickname is cut the same way, though not trimmed first, as characterOf reads it.
  if (typeof fields.nickname === "string" && [...fields.nickname.toWellFormed()].length > NAME_LENGTH) names.push("nickname.cut");
  if (flat && !isText(fields.creator_notes) && unreadable(fields.creatorcomment)) names.push("creatorcomment");
  for (const key of ["alternate_greetings", "tags"]) {
    if (unreadableList(fields[key])) names.push(key);
  }
  const multilingual = fields.creator_notes_multilingual;
  if (isObject(multilingual)) {
    // Only strings are read there: a number is left out too.
    for (const [language, notes] of Object.entries(multilingual)) {
      if (notes !== null && typeof notes !== "string") names.push(`creator_notes_multilingual.${language.toWellFormed()}`);
    }
  } else if (multilingual !== undefined && multilingual !== null) {
    names.push("creator_notes_multilingual");
  }
  const note = isObject(fields.extensions) ? fields.extensions.depth_prompt : undefined;
  if (isObject(note)) {
    if (unreadable(note.prompt)) names.push("extensions.depth_prompt.prompt");
  } else if (note !== undefined && note !== null) {
    names.push("extensions.depth_prompt");
  }
  const own = isObject(fields.extensions) ? fields.extensions.evermind : undefined;
  if (isObject(own) && unreadable(own.tagline)) names.push("extensions.evermind.tagline");
  const book = fields.character_book;
  if (isObject(book)) {
    if (book.entries !== undefined && book.entries !== null && !Array.isArray(book.entries)) names.push("character_book.entries");
    // The texts of each entry, by its index in the book, as readEntry reads them.
    bookEntries(fields).forEach((entry, index) => {
      if (!isObject(entry)) return;
      for (const key of ["keys", "secondary_keys"]) {
        if (unreadableList(entry[key])) names.push(`character_book.entries.${index}.${key}`);
      }
      // The name is read only when the comment gives nothing, as readEntry reads it.
      const read = text(entry.comment) ? ["content", "comment"] : ["content", "comment", "name"];
      for (const key of read) {
        if (unreadable(entry[key])) names.push(`character_book.entries.${index}.${key}`);
      }
    });
  } else if (book !== undefined && book !== null) {
    names.push("character_book");
  }
  return names;
}

export function reportOf(card: Record<string, unknown>, character: CardCharacter, original: CardText): ImportReport {
  const fields = cardFields(card) ?? {};
  const extensions = isObject(fields.extensions) ? fields.extensions : {};
  const book = isObject(fields.character_book) ? fields.character_book : {};
  const raw = bookEntries(fields);
  // The entries the server will keep: the only ones a line about how entries behave speaks of.
  const stored = character.lore_entries.filter(isStorable);
  const count = (test: (entry: LoreEntryInput) => boolean) => stored.filter(test).length;
  const used: ReportLine[] = [];
  const kept: ReportLine[] = [];
  const say = (lines: ReportLine[], key: ReportKey, value: number | string[] | boolean) => {
    if (typeof value === "boolean") {
      if (value) lines.push({ key });
    } else if (typeof value === "number") {
      if (value > 0) lines.push({ key, count: value });
    } else if (value.length > 0) {
      lines.push({ key, names: value });
    }
  };

  say(used, "greetings", (character.greeting.trim() ? 1 : 0) + character.alternate_greetings.length);
  say(used, "lore", stored.length);
  say(used, "loreConstant", count((entry) => entry.constant));
  say(used, "secondaryKeys", count((entry) => entry.selective && entry.secondary_keys.length > 0));
  const atDepth = stored.filter((entry) => entry.position === 4);
  if (atDepth.length > 0) {
    used.push({ key: "depthEntries", count: atDepth.length, ...rolesNotFollowed(atDepth.map((entry) => entry.role)) });
  }
  // Its count is its depth, which may be 0: said whenever there is a note.
  if (character.character_note.trim()) {
    used.push({
      key: "characterNote", count: character.character_note_depth, ...rolesNotFollowed([character.character_note_role]),
    });
  }
  say(used, "postHistory", Boolean(character.post_history_instructions.trim()));
  say(used, "systemPrompt", Boolean(character.system_prompt.trim()));
  // Counted as the engine sends them: split on <START>, the text before the first one a block too,
  // the empty ones left out.
  say(used, "examples", splitExamples(character.example_dialogues).length);
  say(used, "nickname", Boolean(character.nickname.trim()));
  // Shown on the card's page, in the interface's language first, as the main notes are.
  say(used, "multilingualNotes", Object.keys(character.creator_notes_multilingual));

  say(kept, "extensions", Object.keys(extensions).filter((key) => key !== "evermind" && key !== "depth_prompt"));
  // Every item of the book that gives no entry the server keeps, those that are no object included.
  say(kept, "loreNotStored", raw.length - stored.length);
  say(kept, "outletEntries", count((entry) => entry.position === 7));
  say(kept, "otherPlaces", count((entry) => [2, 3, 5, 6].includes(entry.position)));
  say(kept, "regexKeys", count((entry) => entry.keys.some(isRegexKey)));
  say(kept, "decorators", count((entry) => entry.content.split("\n").some((line) => line.startsWith("@@"))));
  say(kept, "loreSettings", settingsOf(stored.map((entry) => raw[entry.origin!] as Record<string, unknown>)));
  say(kept, "bookSettings", BOOK_SETTINGS.filter((name) => book[name] !== undefined && book[name] !== null));
  say(kept, "groupGreetings", texts(fields.group_only_greetings).length);
  say(kept, "assets", Array.isArray(fields.assets) ? fields.assets.filter(isObject).length : 0);
  // The fields are the card itself for a V1 card, as characterOf reads them.
  say(kept, "unreadFields", unreadFields(fields, fields === card));
  say(kept, "otherChunk", original.other_text !== null);

  return {
    used,
    kept,
    newer: isNewerV3(card),
  };
}
