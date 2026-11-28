import type { DataSource } from "../contract";
import { EDITION_MARK } from "./host";

// One place per space: an import line and a line of `data`, each followed by an empty line.
// A space comes from ./pending until its task changes its import line, and nothing else, so
// that tasks moving forward side by side never touch the same lines.

import { characters } from "./characters"; // task 4

import { personas } from "./personas"; // task 4

import { settings } from "./settings"; // task 4

import { library } from "./library"; // task 4

import { file } from "./library"; // task 4

import { messages } from "./messages"; // task 5

import { memories } from "./memories"; // task 6

import { conversations } from "./conversations"; // task 7

import { startSweep } from "./sweep"; // task 8

import { device } from "./device"; // task 10

import { turns } from "./turns"; // task 11

import { ways } from "./pending";

// The page says which edition it is, for the browser tests; a test window has no page.
if (typeof document !== "undefined") document.documentElement.dataset.edition = EDITION_MARK;

/** Everything the interface asks of Anna. No connections, password or update check: the
 *  platform brings its own models and its own accounts, and updates the app itself. */
export const data: DataSource = {
  edition: "anna",

  // Images of other sites are blocked by the platform.
  remoteImages: false,

  characters, // task 4

  personas, // task 4

  settings, // task 4

  library, // task 4

  file, // task 4

  messages, // task 5

  memories, // task 6

  conversations, // task 7

  device, // task 10

  turns, // task 11

  ways,

};

startSweep(); // task 8

/** There is no password in this edition, so nothing is ever locked. */
export const onLocked = (handler: () => void) => {
  void handler;
};
