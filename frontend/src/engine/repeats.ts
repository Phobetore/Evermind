// A reply that repeats itself: where its repeat begins, and what is kept of it. The twin of
// backend/app/prompting/repeats.py, which is the reference and says why each sign is set where it
// is; the recorded cases (backend/tests/cases/repeats.json) hold both.
//
// A place is an index in UTF-16 units here and in code points there: only the text kept is
// compared, never a place, and none leaves this file.

// A cycle: the same 2 to CYCLE_MAX_PERIOD words, CYCLE_DISTINCT of them different at least, said
// again with nothing between, CYCLE_TIMES times in a row or more, the repeats covering CYCLE_WORDS
// words or more.
const CYCLE_MAX_PERIOD = 60;
const CYCLE_DISTINCT = 3;
const CYCLE_TIMES = 8;
const CYCLE_WORDS = 120;
// A chain: CHAIN_CLAUSES clauses in a row or more that open on the same two words, CHAIN_WORDS
// words or more in all.
const CHAIN_CLAUSES = 35;
const CHAIN_WORDS = 200;
// A sequence: SEQUENCE_WORDS words, SEQUENCE_DISTINCT of them different at least, said
// SEQUENCE_TIMES times or more anywhere in the text.
const SEQUENCE_WORDS = 8;
const SEQUENCE_DISTINCT = 4;
const SEQUENCE_TIMES = 20;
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

// Python's [^\W_]: its letters and digits are what Unicode calls letters and numbers. An apostrophe
// between two of them stays in the word.
const WORD = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;
// The same, read only where it stands.
const WORD_AT = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/uy;
// A clause runs up to one of these marks.
const CLAUSE = /[^,;:.!?…\n*—«»"]+/gu;
// Spaces, a no-break one and a narrow no-break one included.
const SPACE = " \t\r\n\u00a0\u202f";
// What the text kept does not end on.
const TRAILING = SPACE + ",;:";
// A mark or a symbol, such as opens an action, a line, a list item or a sung line: an emoji
// included, with the joiner that binds one and the sign that asks for its picture.
const MARK = /^[\p{P}\p{S}\p{Cf}\uFE0F]$/u;

/** The character that ends at `end`: two UTF-16 units for one beyond the basic plane. */
function charBefore(text: string, end: number): string {
  const low = text.charCodeAt(end - 1);
  const high = end > 1 ? text.charCodeAt(end - 2) : 0;
  const pair = low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff;
  return text.slice(pair ? end - 2 : end - 1, end);
}

type Word = readonly [word: string, at: number];
type Clause = { opening: string; words: number; at: number };

function wordsOf(text: string): Word[] {
  return Array.from(text.matchAll(WORD), (m) => [m[0].toLowerCase(), m.index] as const);
}

/** The words the signs read in a text, in order. */
export function repeatWords(text: string): string[] {
  return wordsOf(text).map(([word]) => word);
}

function earliest(...places: (number | null)[]): number | null {
  const found = places.filter((at): at is number => at !== null);
  return found.length ? Math.min(...found) : null;
}

/** Where the second time of the earliest cycle said `times` times, its repeats covering `total`
 *  words, begins. One pass for each period: a run counts the words that are the word a period
 *  before them. */
function cycle(words: readonly Word[], times: number, total: number): number | null {
  const said = words.map(([word]) => word);
  let found: number | null = null;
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
        found = earliest(found, words[first + period][1]);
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

/** Where the second clause of the earliest chain of `count` clauses and `total` words begins. */
function chain(clauses: readonly Clause[], count: number, total: number): number | null {
  let first = 0;
  while (first < clauses.length) {
    let last = first;
    let words = clauses[first].words;
    while (last + 1 < clauses.length && clauses[last + 1].opening === clauses[first].opening) {
      last++;
      words += clauses[last].words;
    }
    if (last - first + 1 >= count && words >= total) return clauses[first + 1].at;
    first = last + 1;
  }
  return null;
}

/** Where the second time of the earliest sequence said `count` times begins. A time that overlaps
 *  the one counted before is not counted; the second time is the first one after the first all
 *  the same, so that a short sentence said again and again is kept once. */
function sequence(words: readonly Word[], count: number): number | null {
  const seen = new Map<string, { times: number; last: number; second: number | null }>();
  let found: number | null = null;
  for (let i = 0; i + SEQUENCE_WORDS <= words.length; i++) {
    const gram = words.slice(i, i + SEQUENCE_WORDS).map(([word]) => word);
    if (new Set(gram).size < SEQUENCE_DISTINCT) continue;
    // Words hold no space: joined by one, two sequences are one key only when they are one.
    const key = gram.join(" ");
    const said = seen.get(key);
    if (said === undefined) {
      seen.set(key, { times: 1, last: i, second: null });
      continue;
    }
    said.second ??= i;
    if (i < said.last + SEQUENCE_WORDS) continue;
    said.times++;
    said.last = i;
    if (said.times === count) found = earliest(found, words[said.second][1]);
  }
  return found;
}

/** Where the repeat in a text that loops begins: the start of its second time, so that the first
 *  is kept. null when the text does not loop. */
function repeatStart(text: string): number | null {
  const words = wordsOf(text);
  const clauses = clausesOf(text);
  const loops =
    cycle(words, CYCLE_TIMES, CYCLE_WORDS) !== null ||
    chain(clauses, CHAIN_CLAUSES, CHAIN_WORDS) !== null ||
    sequence(words, SEQUENCE_TIMES) !== null;
  if (!loops) return null;
  return earliest(
    cycle(words, BEGIN_CYCLE_TIMES, BEGIN_CYCLE_WORDS),
    chain(clauses, BEGIN_CHAIN_CLAUSES, BEGIN_CHAIN_WORDS),
    sequence(words, BEGIN_SEQUENCE_TIMES),
  );
}

/** What a text that loops keeps: what comes before the repeat and its first time, without the
 *  spaces, commas, semicolons, colons and line breaks it ends on, nor the marks left there to
 *  open the repeat. null when it does not loop. */
export function cutRepeat(text: string): string | null {
  const at = repeatStart(text);
  if (at === null) return null;
  WORD_AT.lastIndex = at;
  const word = WORD_AT.exec(text)![0];
  let end = at;
  for (;;) {
    while (end > 0 && TRAILING.includes(text[end - 1])) end--;
    let mark = end;
    while (mark > 0 && MARK.test(charBefore(text, mark))) mark -= charBefore(text, mark).length;
    // Marks right after a word close what it says ("attend.*"): they stay. After a space, they
    // open the second time when the first time opened on them too, and close the first when it
    // did not ("au monde 💕").
    if (
      mark === end ||
      mark === 0 ||
      !SPACE.includes(text[mark - 1]) ||
      !text.slice(0, mark).includes(text.slice(mark, at) + word)
    ) {
      return text.slice(0, end);
    }
    end = mark;
  }
}
