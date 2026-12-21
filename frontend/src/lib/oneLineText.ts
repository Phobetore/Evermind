// A name or a title is shown on one line. What would break it there, the control characters
// (Unicode's Cc) and the line and paragraph separators, is made a space where it is written, as
// backend/app/prompting/text.py's `one_line` makes it. Format characters stay: a joiner makes a
// family one emoji, and a direction mark is part of a name written right to left.

/** A run of breaks and plain spaces, every member an escape so that it can be audited. Matched
 *  whole, so that a long run of spaces costs one pass. */
const RUN = new RegExp(String.raw`[\x20\x00-\x1f\x7f-\x9f\u2028\u2029]+`, "g");
const SPACES_ONLY = /^ +$/;

/** Each run of breaks, with the spaces around it, is one space, and none at either end. A text
 *  with no break is given back as it is, its spaces included: what was typed stays what was typed. */
export function oneLineText(text: string): string {
  return text.replace(RUN, (run: string, at: number) => {
    if (SPACES_ONLY.test(run)) return run;
    return at === 0 || at + run.length === text.length ? "" : " ";
  });
}

/** The bound of a conversation's title, as of a name. */
export const TITLE_MAX = 200;

/** A title on one line, cut rather than refused past its bound: counted in characters as Python
 *  counts them, by code points. */
export function oneLineTitle(text: string): string {
  const line = oneLineText(text);
  return line.length <= TITLE_MAX ? line : Array.from(line).slice(0, TITLE_MAX).join("");
}
