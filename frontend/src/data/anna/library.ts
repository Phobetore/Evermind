/** The starter library, carried in the package: there is no server to list a folder. */
import type { LibraryItem } from "@/types";
import type { DataSource } from "../contract";
import { DataError } from "../errors";
import { asFile } from "./media";

// The cards at the root of the repository, as the self-hosted server reads them from `library/`.
const cards = import.meta.glob<unknown>("../../../../library/*.json", { eager: true, import: "default" });
const portraits = import.meta.glob<string>("../../../../library/*.jpg", { eager: true, query: "?url", import: "default" });

const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const stem = (name: string) => name.replace(/\.json$/, "");

/** By file name, as the server sorts its folder. */
export const byFileName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const shelf = Object.entries(cards)
  .map(([path, card]) => ({ filename: fileName(path), card }))
  .sort((a, b) => byFileName(a.filename, b.filename));

/** The end of the address given for a card with no portrait: it names no file of the package. */
const NO_PORTRAIT = "/no-illustration";

const portraitOf = new Map(Object.entries(portraits).map(([path, url]) => [fileName(path), url]));

export const library: DataSource["library"] = {
  list: async (): Promise<LibraryItem[]> =>
    // A copy each time: what the interface does with a card must not reach the next listing.
    shelf.map(({ filename, card }) => ({
      filename,
      card: structuredClone(card),
      has_avatar: portraitOf.has(`${stem(filename)}.jpg`),
    })),
  // The name is looked up, never used as a path. One with no portrait gets an address of the
  // package that holds nothing, which `file` refuses as the server refuses it.
  avatarUrl: (filename: string) =>
    portraitOf.get(`${stem(filename)}.jpg`) ?? `library/${encodeURIComponent(filename)}${NO_PORTRAIT}`,
};

/** An image as a file: a portrait kept here is a data: address, a starter one a file of the package.
 *  A starter card with no portrait is not found as an illustration, as the HTTP source says it. */
export const file: DataSource["file"] = (url, asking) => {
  if (asking?.signal?.aborted) return Promise.reject(asking.signal.reason);
  if (url.startsWith("library/") && url.endsWith(NO_PORTRAIT)) {
    return Promise.reject(new DataError("No illustration for this card.", { kind: "not_found", resource: "illustration", status: 404 }));
  }
  return asFile(url, asking);
};
