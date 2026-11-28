// What a conversation shows behind its text, as each request changes it. The twin of
// backend/app/services/backdrop.py, which is the reference; the recorded cases
// (backend/tests/cases/backdrop.json) hold both.
//
// A key sent as null is sent, as Python tells it from a key not sent; one left undefined is not.

/** The character's picture, nothing, or the conversation's own picture. */
export type Backdrop = "auto" | "none" | "image";

/** What the conversation holds. `wallpaper_path` is "" when it has no picture of its own. */
export interface BackdropRow {
  backdrop: Backdrop;
  backdrop_strength: number | null;
  wallpaper_path: string;
  wallpaper_opacity: number | null;
}

/** What a request sends, only the keys it sets. */
export interface BackdropFields {
  backdrop?: Backdrop | null;
  backdrop_strength?: number | null;
  wallpaper_opacity?: number | null;
  wallpaper_path?: string;
  [other: string]: unknown;
}

export type BackdropWrites = Partial<Pick<BackdropRow, "backdrop" | "backdrop_strength" | "wallpaper_opacity">>;

/** A picture removed: the conversation goes back to the character's, at the device's strength.
 *  A plain object, not a frozen one: a call to `Object.freeze` is kept by the bundler even where
 *  nothing reads the constant. */
export const CLEARED_BACKDROP: Readonly<{ backdrop: Backdrop; backdrop_strength: null }> = {
  backdrop: "auto",
  backdrop_strength: null,
};

const has = (fields: BackdropFields, name: string) => Object.hasOwn(fields, name) && fields[name] !== undefined;

/** Whether the request asks for its own picture where there is none. */
export function noWallpaper(row: BackdropRow, fields: BackdropFields): boolean {
  const path = has(fields, "wallpaper_path") ? fields.wallpaper_path : row.wallpaper_path;
  return fields.backdrop === "image" && !path;
}

/** What a request writes of a conversation's backdrop. A strength given as null is written: it is
 *  the device's strength followed again, not a value left out. */
export function backdropWrites(row: BackdropRow, fields: BackdropFields): BackdropWrites {
  const writes: BackdropWrites = {};
  const backdrop = fields.backdrop ?? null;
  const after = backdrop || row.backdrop;
  const opacity = fields.wallpaper_opacity ?? null;
  if (backdrop !== null && backdrop !== row.backdrop) {
    writes.backdrop = backdrop;
    // A picture comes back at the strength it was left at; anything else follows the device.
    writes.backdrop_strength = backdrop === "image"
      ? (has(fields, "wallpaper_opacity") ? opacity : row.wallpaper_opacity)
      : null;
  }
  if (opacity !== null) {
    writes.wallpaper_opacity = opacity;
    // A page from before backdrops sets the one strength it knows.
    writes.backdrop_strength = opacity;
  }
  if (has(fields, "backdrop_strength")) {
    const strength = (writes.backdrop_strength = fields.backdrop_strength ?? null);
    // The version before shows only the chosen picture: at the strength it was last given.
    if (strength !== null && after === "image" && opacity === null) writes.wallpaper_opacity = strength;
  }
  return writes;
}

/** What a new file sends besides itself. A new file is a new picture, shown low, whatever was
 *  shown before it; one that replaces the picture already shown keeps its strength. */
export function newPicture(backdrop: Backdrop): BackdropWrites {
  if (backdrop === "image") return {};
  return { backdrop: "image", backdrop_strength: 0.25, wallpaper_opacity: 0.25 };
}
