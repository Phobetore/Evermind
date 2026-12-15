import { fold } from "@/engine";

/** A run of a text, and whether it holds the words searched. */
export interface FoundPart {
  text: string;
  found: boolean;
}

/** `text` in runs, those that hold `words` marked found: wherever `fold` finds them, whatever their
 *  case and their accents, as the search did. Each character is folded alone, so that a place in the
 *  folded text is a place in the text: an accent written apart from its letter goes with it, and a
 *  character half of which is found (the ß of "ss") is found whole. */
export function foundParts(text: string, words: string): FoundPart[] {
  const needle = fold(words);
  const chars = Array.from(text);
  if (!needle) return [{ text, found: false }];
  const pieces = chars.map((c) => fold(c));
  // Where each character starts in the folded text, and the character each place of it comes from.
  const starts: number[] = [];
  const owner: number[] = [];
  pieces.forEach((piece, i) => {
    starts.push(owner.length);
    for (let k = 0; k < piece.length; k++) owner.push(i);
  });
  const folded = pieces.join("");
  const parts: FoundPart[] = [];
  let kept = 0;
  for (let hit = folded.indexOf(needle); hit >= 0;) {
    const begin = owner[hit];
    let end = owner[hit + needle.length - 1] + 1;
    while (end < chars.length && pieces[end] === "") end++;
    if (begin > kept) parts.push({ text: chars.slice(kept, begin).join(""), found: false });
    parts.push({ text: chars.slice(begin, end).join(""), found: true });
    kept = end;
    hit = kept < chars.length ? folded.indexOf(needle, starts[kept]) : -1;
  }
  if (kept < chars.length || !parts.length) parts.push({ text: chars.slice(kept).join(""), found: false });
  return parts;
}

/** Where `words` are first found in `text`, as `foundParts` finds them: their start and end in the
 *  text's own units, for a range over it; null where they are not. */
export function foundSpan(text: string, words: string): [number, number] | null {
  let at = 0;
  for (const part of foundParts(text, words)) {
    if (part.found) return [at, at + part.text.length];
    at += part.text.length;
  }
  return null;
}

/** A text with the words searched in bold, drawn as text: never read as HTML. */
export function Found({ text, words }: { text: string; words: string }) {
  return (
    <>
      {foundParts(text, words).map((part, i) =>
        part.found ? <mark key={i} className="bg-transparent font-semibold text-parchment">{part.text}</mark> : part.text)}
    </>
  );
}
