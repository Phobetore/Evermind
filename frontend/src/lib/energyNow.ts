import type { EnergyAhead } from "@/types";
import { HELD_MOST_MS } from "./useCounting";

/** What the actions of a conversation take of the person's Energy, for a press to go by: never by figures older than what
 *  it will send. Those drawn may be, for the moment it takes to work them out again. */
export function energyNow() {
  let held: EnergyAhead | null = null;
  let since = performance.now();
  /** How many times what they are worked out from was changed; how many changes of it are on their way, and how many of those
   *  are still waited for. */
  let changed = 0;
  let onTheWay = 0;
  let waited = 0;
  const presses = new Set<(now: EnergyAhead | null) => void>();
  const answer = (now: EnergyAhead | null) => {
    for (const press of [...presses]) press(now);
  };
  const moved = (one?: EnergyAhead | null) => {
    if (one && one !== held) return;
    if (!one) changed++;
    if (held) since = performance.now();
    held = null;
  };
  const known = () => (onTheWay > 0 ? null : held);
  return {
    /** What is read from now on is as of this. */
    asOf: () => changed,
    /** As it has just been worked out, from what was read `asOf` then. Not taken, and false, where something was changed
     *  since, or is being: it is then worked out again. */
    take(now: EnergyAhead | null, asOf = changed): boolean {
      if (asOf !== changed || waited > 0) return false;
      held = now;
      if (known()) answer(now);
      return true;
    },
    /** What they are worked out from was changed. Once more before they are known again, it makes nobody wait for longer.
     *  `one`: only those are so no more, as their minutes have ended, whose place others may have taken by then. */
    moved,
    /** Makes a change of what they are worked out from: from when it leaves to when it is answered, no press goes by them.
     *  Once it is kept, whoever made it has them worked out again. Once it is refused, `again` does; and once it has gone
     *  unanswered for as long as a press may wait, for the page to say them as they are without it: it may still land, and a
     *  press made meanwhile is told that nobody can tell. */
    async during<T>(change: () => Promise<T>, again: () => void): Promise<T> {
      onTheWay++;
      waited++;
      moved();
      let isWaited = true;
      const noMore = () => {
        if (isWaited) waited--;
        isWaited = false;
        moved();
      };
      const late = setTimeout(() => {
        noMore();
        again();
      }, HELD_MOST_MS);
      const over = () => {
        clearTimeout(late);
        onTheWay--;
        noMore();
      };
      try {
        const kept = await change();
        over();
        return kept;
      } catch (error) {
        over();
        again();
        throw error;
      }
    },
    /** Whether a change is on its way, and waited for. */
    changing: () => waited > 0,
    known: () => known() !== null,
    /** At once, or once they have been worked out again; null when that has taken too long, counted from when they were last
     *  known, and in no less than `least`, for what has just been asked for again. */
    now(least = 0): Promise<EnergyAhead | null> {
      if (known()) return Promise.resolve(held);
      return new Promise((resolve) => {
        const press = (now: EnergyAhead | null) => {
          clearTimeout(late);
          presses.delete(press);
          resolve(now);
        };
        const late = setTimeout(() => press(null), Math.max(least, since + HELD_MOST_MS - performance.now()));
        presses.add(press);
      });
    },
  };
}
