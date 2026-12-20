/** A call of Spending ended by two pages under two keys, as a storm sees it land: what one mix of them is let
 *  through for, and no other. */

/** A listing some work of a page was given: what its keys begin with, and when, by the count of the calls that
 *  landed and by the clock. */
export type Look = { prefix: string; seq: number; at: number };
/** A line that ended under a key: by which page, when it landed, and what she had looked at as she sent it.
 *  `alone`: for this call only. `carried`: how long, since an instant, her link carried what she sent for it and was
 *  answered; nothing, on a fast one. */
export type Landing = {
  key: string; page: unknown; seq: number; at: number; looks: readonly Look[]; alone: () => boolean; carried?: (since: number) => number;
};

/** How long a page may take by itself from its last look to its write, the time of its link left out: a few calls of
 *  the storage, some lost. */
const BLIND = 5_000;

/** Whether the ends of one call, each the last under its key, are the one mix let through: two pages did it,
 *  each having looked where the other's line is before it was there, and one of them just before she wrote. */
export function isBlind(ends: readonly Landing[]): boolean {
  if (ends.length !== 2 || ends[0].page === ends[1].page) return false;
  const gap = (a: Landing, b: Landing) => {
    // A work that ended other calls too looked for each of them.
    const look = a.looks.filter(({ prefix, seq }) => b.key.startsWith(prefix) && (a.alone() || seq < b.seq)).at(-1);
    return look !== undefined && look.seq < b.seq ? a.at - look.at - (a.carried?.(look.at) ?? 0) : Infinity;
  };
  const gaps = [gap(ends[0], ends[1]), gap(ends[1], ends[0])];
  return Math.max(...gaps) < Infinity && Math.min(...gaps) <= BLIND;
}
