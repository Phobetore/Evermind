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
const CYCLE_WORDS = 80;
// A chain: CHAIN_CLAUSES clauses in a row or more that open on the same two words, CHAIN_WORDS
// words or more in all.
const CHAIN_CLAUSES = 25;
const CHAIN_WORDS = 150;
// A sequence: SEQUENCE_WORDS words, SEQUENCE_DISTINCT of them different at least, said
// SEQUENCE_TIMES times or more anywhere in the text.
const SEQUENCE_WORDS = 8;
const SEQUENCE_DISTINCT = 4;
const SEQUENCE_TIMES = 10;
// A clause whose first word is one of these is read from its second: "et j'ai regardé" chains with
// "j'ai regardé". Only the first word.
const LEADING = new Set([
  "et", "mais", "ou", "puis", "and", "but", "or", "then", "y", "pero", "o", "luego", "und", "aber", "oder", "dann",
]);

// Python's [^\W_]: its letters and digits are what Unicode calls letters and numbers. An apostrophe
// between two of them stays in the word.
const WORD = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;
// A clause runs up to one of these marks.
const CLAUSE = /[^,;:.!?…\n*—«»"]+/gu;
// What the text kept does not end on.
const TRAILING = new Set([" ", ",", ";", ":", "\n"]);

type Word = readonly [word: string, at: number];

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

/** Where the second time of the earliest cycle begins. One pass for each period: a run counts the
 *  words that are the word a period before them. */
function cycle(words: readonly Word[]): number | null {
  const said = words.map(([word]) => word);
  let found: number | null = null;
  for (let period = 2; period <= CYCLE_MAX_PERIOD; period++) {
    const needed = Math.max(CYCLE_WORDS, (CYCLE_TIMES - 1) * period);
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

/** Where the second clause of the earliest chain begins. A clause of fewer than two words, its
 *  leading word passed over, is no part of a chain and does not break one. */
function chain(text: string): number | null {
  const clauses: { opening: string; words: number; at: number }[] = [];
  for (const match of text.matchAll(CLAUSE)) {
    let said = wordsOf(match[0]);
    if (!said.length) continue;
    // A clause begins at its first word, the leading one included, so that what is kept does not
    // end on "et".
    const at = match.index + said[0][1];
    if (LEADING.has(said[0][0])) said = said.slice(1);
    if (said.length >= 2) clauses.push({ opening: `${said[0][0]} ${said[1][0]}`, words: said.length, at });
  }
  let first = 0;
  while (first < clauses.length) {
    let last = first;
    let total = clauses[first].words;
    while (last + 1 < clauses.length && clauses[last + 1].opening === clauses[first].opening) {
      last++;
      total += clauses[last].words;
    }
    if (last - first + 1 >= CHAIN_CLAUSES && total >= CHAIN_WORDS) return clauses[first + 1].at;
    first = last + 1;
  }
  return null;
}

/** Where the second time of the earliest sequence said often enough begins. A time that overlaps
 *  the one before is not another. */
function sequence(words: readonly Word[]): number | null {
  const times = new Map<string, number[]>();
  let found: number | null = null;
  for (let i = 0; i + SEQUENCE_WORDS <= words.length; i++) {
    const gram = words.slice(i, i + SEQUENCE_WORDS).map(([word]) => word);
    if (new Set(gram).size < SEQUENCE_DISTINCT) continue;
    // Words hold no space: joined by one, two sequences are one key only when they are one.
    const key = gram.join(" ");
    let said = times.get(key);
    if (said === undefined) times.set(key, (said = []));
    if (said.length && i < said[said.length - 1] + SEQUENCE_WORDS) continue;
    said.push(i);
    if (said.length === SEQUENCE_TIMES) found = earliest(found, words[said[1]][1]);
  }
  return found;
}

/** Where the repeat in a text begins: the start of its second time, so that the first is kept.
 *  null when nothing repeats. */
function repeatStart(text: string): number | null {
  const words = wordsOf(text);
  return earliest(cycle(words), chain(text), sequence(words));
}

/** What a text that repeats keeps: what comes before the repeat and its first time, without the
 *  spaces, commas, semicolons, colons and line breaks it ends on. null when nothing repeats. */
export function cutRepeat(text: string): string | null {
  const at = repeatStart(text);
  if (at === null) return null;
  let end = at;
  while (end > 0 && TRAILING.has(text[end - 1])) end--;
  return text.slice(0, end);
}
