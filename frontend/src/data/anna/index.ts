import type { DataSource } from "../contract";
import { EDITION_MARK, onSlow } from "./host";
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

/** Everything the interface asks of Anna. No connections, password or update check: the
 *  platform brings its own models and its own accounts, and updates the app itself. */
export const data: DataSource = {
  edition: "anna",
  // A turn reads a conversation's roots, a story and a memory of up to 250 KB each: a minute on a
  // phone's link.
  patience: 60_000,
  // Images of other sites are blocked by the platform.
  remoteImages: false,
  characters,
  personas,
  settings,
  library,
  file,
  messages,
  memories,
  conversations,
  device,
  turns,
  ways,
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
