// What a search of the conversations finds in a message, and what the list shows of it. The twin of
// backend/app/services/message_search.py, which is the reference; the recorded cases
// (backend/tests/cases/message_search.json) hold both. Only its answers are the same: Python looks
// at a message quickly before it folds it, where a browser's own folding is quick enough.
//
// A "character" is a code point, as everywhere Python counts.
import { binds, fold, isRegional } from "./excerpt";
import { PY_WS, pyRstrip, pyStrip } from "./text";

const EXCERPT_LENGTH = 160; // three or four lines under a conversation's title, on a phone
// Where a line may be cut: not at a no-break space.
const CUT_AT = [" ", "\n"];
const WORD = 30; // the furthest a cut moves to a space, past which the run is no word to keep whole
// Runs of spaces, tabs and line breaks, but not the no-break spaces French puts before ":".
const SPACES = new RegExp(`(?:(?![\\xa0\\u202f])[${PY_WS}])+`, "g");
const ZWJ = "\u200d";

/** Whether a text holds `words` in one piece, as `fold` reads both. Words that fold to nothing find
 *  nothing, as for the cards. */
export function holder(words: string): (text: string) => boolean {
  const needle = fold(words);
  return needle ? (text) => fold(text).includes(needle) : () => false;
}

/** Whether cutting the text before its character `at` would part one: a letter from its accent, the
 *  halves of a flag, what a zero-width joiner joins. */
function parts(text: readonly string[], at: number): boolean {
  if (at <= 0 || at >= text.length) return false;
  if (binds(text[at]) || text[at - 1] === ZWJ) return true;
  let indicators = 0;
  while (indicators < at && isRegional(text[at - 1 - indicators])) indicators++;
  return indicators % 2 === 1 && isRegional(text[at]);
}

/** Python's `bisect_right`: how many of the sorted numbers are at most `value`. */
function atMost(sorted: readonly number[], value: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (sorted[mid] <= value) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** The first `length` characters of a text, with "…" where it was cut: between two words where it
 *  can, and never inside a character. */
export function startOf(text: string, length: number): string {
  const chars = Array.from(text);
  if (chars.length <= length) return text;
  const floor = Math.max(0, length - WORD);
  const space = chars.slice(floor, length + 1).findLastIndex((c) => CUT_AT.includes(c));
  let cut = space >= 0 && floor + space > 0 ? floor + space : length;
  while (cut > 0 && parts(chars, cut)) cut--;
  return `${pyRstrip(chars.slice(0, cut).join(""))}…`;
}

/** What the list shows of a message found: the words around the first place it holds `words`, at
 *  most 160 characters, cut between words where it can and never inside a character, with "…" where
 *  it was cut; on one line, without the asterisks of actions. Where the text folds otherwise one
 *  character at a time than whole (a Greek final sigma), its start. */
export function excerpt(text: string, words: string): string {
  const chars = Array.from(text);
  const needle = fold(words);
  // Each character folded alone, so that a place in the folded text is a place in the text.
  const alone = new Map<string, string>();
  const starts = [0];
  const pieces = chars.map((c) => {
    let piece = alone.get(c);
    if (piece === undefined) alone.set(c, (piece = fold(c)));
    starts.push(starts[starts.length - 1] + piece.length);
    return piece;
  });
  const at = needle ? pieces.join("").indexOf(needle) : -1;
  let begin = 0;
  let end = 0;
  if (at >= 0) {
    begin = atMost(starts, at) - 1;
    end = atMost(starts, at + needle.length - 1);
    while (parts(chars, end)) end++;
  }

  const n = chars.length;
  let low = 0;
  let high = n;
  if (n > EXCERPT_LENGTH) {
    const room = EXCERPT_LENGTH - (end - begin);
    // The words in the middle, as far as the text's ends allow; longer than the excerpt, their start.
    low = room > 0 ? Math.min(Math.max(0, begin - Math.floor(room / 2)), n - EXCERPT_LENGTH) : begin;
    high = low + EXCERPT_LENGTH;
    // At a space near each cut rather than inside a word; past a run with none, inside it.
    if (low > 0) {
      const space = chars.slice(low, Math.min(begin, low + WORD)).findIndex((c) => CUT_AT.includes(c));
      if (space >= 0) low += space + 1;
      while (parts(chars, low)) low++;
    }
    if (high < n) {
      // Never back into words that end at the cut or before it.
      const floor = Math.max(high - WORD, low + 1, end <= high ? end : 0);
      const space = chars.slice(floor, high).findLastIndex((c) => CUT_AT.includes(c));
      if (space >= 0) high = floor + space;
      while (high > low && parts(chars, high)) high--;
    }
  }
  const shown = pyStrip(chars.slice(low, high).join("").replaceAll("*", "").replace(SPACES, " "));
  return `${low > 0 ? "…" : ""}${shown}${high < n ? "…" : ""}`;
}
