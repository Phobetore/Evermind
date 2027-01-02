import type { DataSource } from "../contract";
import { EDITION_MARK, onSlow, waitedFor } from "./host";
import { characters } from "./characters";
import { personas } from "./personas";
import { settings } from "./settings";
import { spending } from "./spending";
import { file, library } from "./library";
import { messages } from "./messages";
import { memories } from "./memories";
import { conversations } from "./conversations";
import { startSweep } from "./sweep";
import { device } from "./device";
import { turns } from "./turns";
import { ways } from "./ways";
import { backup } from "./exportFile";
import { energy } from "./forecast";

// Meant to ship: the page says which edition it is, so that a style or a test can tell. A unit
// test's window has no page.
if (typeof document !== "undefined") document.documentElement.dataset.edition = EDITION_MARK;

type Done = (...given: never[]) => Promise<unknown>;

/** A part of the source whose `changes` are what a person does by hand: what they did shows nothing of itself until it is
 *  done, and is said to be under way once it lasts (`waitedFor`). */
function byHand<T extends object>(part: T, changes: readonly (keyof T)[]): T {
  const watched = changes.map((name) => {
    const change = part[name] as Done;
    return [name, (...given: never[]) => waitedFor(change(...given))] as const;
  });
  return { ...part, ...Object.fromEntries(watched) };
}

/** Everything the interface asks of Anna. No connections, password or update check: the
 *  platform brings its own models and its own accounts, and updates the app itself. */
export const data: DataSource = {
  edition: "anna",
  // A turn reads a conversation's roots, a story and a memory of up to 250 KB each: a minute on a
  // phone's link.
  patience: 60_000,
  // Images of other sites are blocked by the platform.
  remoteImages: false,
  characters: byHand(characters, ["create", "update", "remove", "uploadAvatar"]),
  personas: byHand(personas, ["create", "update", "remove", "uploadAvatar"]),
  settings: byHand(settings, ["update"]),
  library,
  file,
  messages: byHand(messages, ["update", "branch", "removeFrom"]),
  // Remember and Condense ask a model, and their buttons say so.
  memories: byHand(memories, ["create", "update", "remove", "restore"]),
  conversations: byHand(conversations, ["create", "update", "remove", "setWallpaper", "clearWallpaper"]),
  device,
  turns,
  ways: byHand(ways, ["update", "copy", "remove", "reset", "setDefault"]),
  spending,
  backup,
  energy,
  onSlow,
};

startSweep();

/** There is no password in this edition, so nothing is ever locked. */
export const onLocked = (handler: () => void) => {
  void handler;
};
