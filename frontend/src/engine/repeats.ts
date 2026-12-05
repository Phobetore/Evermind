// A reply that repeats itself: where its repeat begins, and what is kept of it. The twin of
// backend/app/prompting/repeats.py, which is the reference and says why each sign is set where it
// is; the recorded cases (backend/tests/cases/repeats.json) hold both.
//
// A place is an index in UTF-16 units here and in code points there: only the text kept is
// compared, never a place, and none leaves this file.
//
// What is a letter or a digit, a mark or a symbol, and a closing mark is what Unicode 15.1 says
// (unicodeClasses.ts), never what the browser's Unicode says, which may be older or newer: a
// character assigned after 15.1 is neither a letter nor a mark, here as in Python.

import { PY_WS } from "./text";
import { CLOSING_MARKS, LETTERS_AND_NUMBERS, MARKS_AND_SYMBOLS } from "./unicodeClasses";

// A cycle: the same 2 to CYCLE_MAX_PERIOD words, CYCLE_DISTINCT of them different at least, said
// again with nothing between, CYCLE_TIMES times in a row or more, the repeats covering CYCLE_WORDS
// words or more.
const CYCLE_MAX_PERIOD = 60;
const CYCLE_DISTINCT = 3;
const CYCLE_TIMES = 8;
const CYCLE_WORDS = 200;
// A chain: CHAIN_CLAUSES clauses in a row or more that open on the same two words, CHAIN_WORDS
// words or more in all.
const CHAIN_CLAUSES = 35;
const CHAIN_WORDS = 200;
// A sequence: SEQUENCE_WORDS words, SEQUENCE_DISTINCT of them different at least, said
// SEQUENCE_TIMES times or more anywhere in the text.
const SEQUENCE_WORDS = 8;
const SEQUENCE_DISTINCT = 4;
const SEQUENCE_TIMES = 25;
// Where a text that loops began: the same signs, set lower. Read once the signs above tell a loop,
// they always find a place, the same or an earlier one.
const BEGIN_CYCLE_TIMES = 4;
const BEGIN_CYCLE_WORDS = 40;
const BEGIN_CHAIN_CLAUSES = 12;
const BEGIN_CHAIN_WORDS = 80;
const BEGIN_SEQUENCE_TIMES = 4;
// A clause whose first word is one of these is read from its second: "et j'ai regardé" chains with
// "j'ai regardé". Only the first word.
const LEADING = new Set([
  "et", "mais", "ou", "puis", "and", "but", "or", "then", "y", "pero", "o", "luego", "und", "aber", "oder", "dann",
]);

/** A table of unicodeClasses.ts as the inside of a RegExp class. */
function classOf(table: string): string {
  return table
    .trim()
    .split(/\s+/)
    .map((span) => span.split("-").map((point) => `\\u{${point}}`).join("-"))
    .join("");
}

const LETTER = classOf(LETTERS_AND_NUMBERS);
// An apostrophe between two letters or digits stays in the word.
const WORD = new RegExp(`[${LETTER}]+(?:['’][${LETTER}]+)*`, "gu");
// A clause runs up to one of these marks.
const CLAUSE = /[^,;:.!?…\n*—«»"]+/gu;
// Spaces, a no-break one and a narrow no-break one included.
const SPACE = " \t\r\n\u00a0\u202f";
// What the text kept does not end on.
const TRAILING = SPACE + ",;:";
// A mark or a symbol, such as opens an action, a line, a list item or a sung line: an emoji
// included, with the joiner that binds one and the sign that asks for its picture.
const MARK = new RegExp(`^[${classOf(MARKS_AND_SYMBOLS)}\uFE0F]$`, "u");
// A sentence end, or a mark that closes what comes before it: a bracket, a closing quote.
const CLOSING = new RegExp(`^[.!?…${classOf(CLOSING_MARKS)}]$`, "u");
// What the text sent back to a model ends on: a sentence end, an asterisk or a guillemet that
// closes, followed by a space, as Python's \s reads one, or by the end of the text.
const SENTENCE_END = new RegExp(`[.!?…*»](?=[${PY_WS}]|$)`, "gu");

/** Where the number that opens a line of a list ("2." or "2)") begins, when the text before `end`
 *  ends on one; null otherwise. */
function listNumber(text: string, end: number): number | null {
  let start = end - 1;
  if (start < 1 || !".)".includes(text[start])) return null;
  while (start > 0 && "0123456789".includes(text[start - 1])) start--;
  if (start === end - 1 || start === 0 || text[start - 1] !== "\n") return null;
  return start;
}

/** The character that ends at `end`: two UTF-16 units for one beyond the basic plane. */
function charBefore(text: string, end: number): string {
  const low = text.charCodeAt(end - 1);
  const high = end > 1 ? text.charCodeAt(end - 2) : 0;
  const pair = low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff;
  return text.slice(pair ? end - 2 : end - 1, end);
}

/** Whether only spaces, marks and digits stand between the start of its line and `at`: what opens
 *  a line, such as a list's number, a bullet or a quote's mark. */
function beginsLine(text: string, at: number): boolean {
  while (at > 0 && text[at - 1] !== "\n") {
    const ch = charBefore(text, at);
    if (!SPACE.includes(ch) && !MARK.test(ch) && !"0123456789".includes(ch)) break;
    at -= ch.length;
  }
  return at === 0 || text[at - 1] === "\n";
}

type Word = readonly [word: string, at: number];
type Clause = { opening: string; words: number; at: number };

function wordsOf(text: string): Word[] {
  // exec, not matchAll: matchAll copies the RegExp at each call, and a copy of one this long
  // costs more than reading a clause, which a long reply does a thousand times.
  const words: Word[] = [];
  WORD.lastIndex = 0;
  for (let found = WORD.exec(text); found !== null; found = WORD.exec(text)) {
    words.push([found[0].toLowerCase(), found.index]);
  }
  return words;
}

/** The words the signs read in a text, in order. */
export function repeatWords(text: string): string[] {
  return wordsOf(text).map(([word]) => word);
}

// Where a repeat's second time begins, and where its first time does.
type Place = readonly [second: number, first: number];

/** The place whose second time comes first. */
function earliest(...places: (Place | null)[]): Place | null {
  let found: Place | null = null;
  for (const place of places) {
    if (place !== null && (found === null || place[0] < found[0])) found = place;
  }
  return found;
}

/** Where the second time of the earliest cycle said `times` times, its repeats covering `total`
 *  words, begins, and where its first time does. One pass for each period: a run counts the words
 *  that are the word a period before them. */
function cycle(words: readonly Word[], times: number, total: number): Place | null {
  const said = words.map(([word]) => word);
  let found: Place | null = null;
  for (let period = 2; period <= CYCLE_MAX_PERIOD; period++) {
    const needed = Math.max(total, (times - 1) * period);
    let run = 0;
    for (let k = 0; k < said.length - period; k++) {
      if (said[k] !== said[k + period]) {
        run = 0;
        continue;
      }
      run++;
      // The run opens on the first time's first word; the second time is a period on.
      const first = k - run + 1;
      if (run === needed && new Set(said.slice(first, first + period)).size >= CYCLE_DISTINCT) {
        found = earliest(found, [words[first + period][1], words[first][1]]);
        break;
      }
    }
  }
  return found;
}

/** Each clause of two words or more, its leading word passed over: its two opening words, its
 *  count of words and where it begins. A shorter clause is no part of a chain and does not break
 *  one. */
function clausesOf(text: string): Clause[] {
  const clauses: Clause[] = [];
  for (const match of text.matchAll(CLAUSE)) {
    let said = wordsOf(match[0]);
    if (!said.length) continue;
    // A clause begins at its first word, the leading one included, so that what is kept does not
    // end on "et".
    const at = match.index + said[0][1];
    if (LEADING.has(said[0][0])) said = said.slice(1);
    if (said.length >= 2) clauses.push({ opening: `${said[0][0]} ${said[1][0]}`, words: said.length, at });
  }
  return clauses;
}

/** Where the second clause of the earliest chain of `count` clauses and `total` words begins, and
 *  where its first does. */
function chain(clauses: readonly Clause[], count: number, total: number): Place | null {
  let first = 0;
  while (first < clauses.length) {
    let last = first;
    let words = clauses[first].words;
    while (last + 1 < clauses.length && clauses[last + 1].opening === clauses[first].opening) {
      last++;
      words += clauses[last].words;
    }
    if (last - first + 1 >= count && words >= total) return [clauses[first + 1].at, clauses[first].at];
    first = last + 1;
  }
  return null;
}

/** Where the second time of the earliest sequence said `count` times begins, and where its first
 *  time does. A time that overlaps the one counted before is not counted; the second time is the
 *  first one after the first all the same, so that a short sentence said again and again is kept
 *  once. */
function sequence(words: readonly Word[], count: number): Place | null {
  const seen = new Map<string, { times: number; last: number; second: number | null; first: number }>();
  let found: Place | null = null;
  for (let i = 0; i + SEQUENCE_WORDS <= words.length; i++) {
    const gram = words.slice(i, i + SEQUENCE_WORDS).map(([word]) => word);
    if (new Set(gram).size < SEQUENCE_DISTINCT) continue;
    // Words hold no space: joined by one, two sequences are one key only when they are one.
    const key = gram.join(" ");
    const said = seen.get(key);
    if (said === undefined) {
      seen.set(key, { times: 1, last: i, second: null, first: i });
      continue;
    }
    said.second ??= i;
    if (i < said.last + SEQUENCE_WORDS) continue;
    said.times++;
    said.last = i;
    if (said.times === count) found = earliest(found, [words[said.second][1], words[said.first][1]]);
  }
  return found;
}

/** The places the lower signs find in a text that loops: the cycle's, the chain's and the
 *  sequence's, null for a sign that finds none. null when the text does not loop. */
function begun(text: string): readonly [Place | null, Place | null, Place | null] | null {
  const words = wordsOf(text);
  const clauses = clausesOf(text);
  const loops =
    cycle(words, CYCLE_TIMES, CYCLE_WORDS) !== null ||
    chain(clauses, CHAIN_CLAUSES, CHAIN_WORDS) !== null ||
    sequence(words, SEQUENCE_TIMES) !== null;
  if (!loops) return null;
  return [
    cycle(words, BEGIN_CYCLE_TIMES, BEGIN_CYCLE_WORDS),
    chain(clauses, BEGIN_CHAIN_CLAUSES, BEGIN_CHAIN_WORDS),
    sequence(words, BEGIN_SEQUENCE_TIMES),
  ];
}

/** Where the repeat in a text that loops begins, the start of its second time so that the first is
 *  kept, and where its first time does. null when the text does not loop. */
function repeatPlace(text: string): Place | null {
  const places = begun(text);
  return places === null ? null : earliest(...places);
}

/** What a text that loops keeps: what comes before the repeat and its first time, without the
 *  spaces, commas, semicolons, colons and line breaks it ends on, nor the marks or the list's
 *  number left there to open the repeat. null when it does not loop. */
export function cutRepeat(text: string): string | null {
  const place = repeatPlace(text);
  if (place === null) return null;
  const [at, first] = place;
  let end = at;
  for (;;) {
    while (end > 0 && TRAILING.includes(text[end - 1])) end--;
    // A list's number opens the line it begins ("\n2. "), whatever opened the first time.
    const number = listNumber(text, end);
    if (number !== null) {
      end = number;
      continue;
    }
    let mark = end;
    while (mark > 0 && MARK.test(charBefore(text, mark))) mark -= charBefore(text, mark).length;
    // Marks right after a word close what it says ("attend.*"): they stay. After a space, they
    // open the second time when the same stands just before the first time ("- ", "* "), and close
    // the first otherwise ("au monde 💕"). A sentence end or a closing mark closes it all the same
    // ("parti ?", "là-bas. »"), unless it begins a line or holds to the word after it ("\n2) … il",
    // "»Ich").
    if (
      mark === end ||
      mark === 0 ||
      !SPACE.includes(text[mark - 1]) ||
      !text.slice(0, first).endsWith(text.slice(mark, at)) ||
      (end !== at && !beginsLine(text, mark) && Array.from(text.slice(mark, end)).some((ch) => CLOSING.test(ch)))
    ) {
      return text.slice(0, end);
    }
    end = mark;
  }
}

/** What a model is sent back of a text that loops: what comes before its repeat, the first time
 *  left out too, back to the last sentence end before it. The repeat is the one the text kept is
 *  cut on, and begins at its first time: the earliest first time of the signs that place it, as a
 *  chain's first clause opens on "et" a word before a cycle does, and of a cycle whose first time
 *  holds that place. Another sign's first time is not the loop's: a sentence said again after a
 *  loop would have the whole text left out, and the loop sent once in its place. A sentence end
 *  that opens a line ends nothing. With no sentence end before, what comes before the first time,
 *  without what it would end on: the spaces, commas, semicolons, colons and line breaks, what
 *  opens its line, and the marks after a space that open the first time. "" when the loop begins
 *  with the text; null when it does not loop. */
export function cutBeforeRepeat(text: string): string | null {
  const places = begun(text);
  if (places === null) return null;
  const [cycleFound] = places;
  const found = places.filter((place): place is Place => place !== null);
  const at = Math.min(...found.map(([second]) => second));
  const starts = found.filter(([second]) => second === at).map(([, first]) => first);
  // A cycle's times follow one another with nothing between, so once its first time has begun, so
  // has the loop: a line a paragraph says twice places the repeat inside the paragraph's first
  // time, and the paragraph's start is where the loop began.
  if (cycleFound !== null && cycleFound[1] <= at) starts.push(cycleFound[1]);
  const start = Math.min(...starts);
  let end = 0;
  for (const found of text.matchAll(SENTENCE_END)) {
    if (found.index + found[0].length > start) break;
    if (!beginsLine(text, found.index)) end = found.index + found[0].length;
  }
  if (end) return text.slice(0, end);
  end = start;
  while (end > 0) {
    if (TRAILING.includes(text[end - 1])) {
      end--;
      continue;
    }
    // A list's number, a bullet or a quote's mark that opens the line opens the first time.
    if (beginsLine(text, end)) {
      end = text.lastIndexOf("\n", end - 1) + 1;
      continue;
    }
    // As for the text kept: marks right after a word close what it says, and so does a closing
    // mark after a space ("« non »"); other marks after a space open the first time.
    let mark = end;
    while (mark > 0 && MARK.test(charBefore(text, mark))) mark -= charBefore(text, mark).length;
    if (
      mark === end ||
      !SPACE.includes(text[mark - 1]) ||
      Array.from(text.slice(mark, end)).some((ch) => CLOSING.test(ch))
    ) {
      return text.slice(0, end);
    }
    end = mark;
  }
  return "";
}
