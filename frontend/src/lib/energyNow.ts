import type { EnergyAhead } from "@/types";
import { HELD_MOST_MS } from "./useCounting";

/** What the actions of a conversation take of the person's Energy, for a press to go by: never by figures older than what
 *  it will send. Those drawn may be, for the moment it takes to work them out again. */
export function energyNow() {
  let held: EnergyAhead | null = null;
  let since = performance.now();
  const presses = new Set<(now: EnergyAhead | null) => void>();
  const answer = (now: EnergyAhead | null) => {
    for (const press of [...presses]) press(now);
  };
  return {
    /** As it has just been worked out. */
    take(now: EnergyAhead | null): void {
      held = now;
      if (now) answer(now);
    },
    /** What they are worked out from was changed. Once more before they are known again, it makes nobody wait for longer.
     *  `one`: only those are so no more, whose place others may have taken by then. */
    moved(one?: EnergyAhead | null): void {
      if (one && one !== held) return;
      if (held) since = performance.now();
      held = null;
    },
    known: () => held !== null,
    /** At once, or once they have been worked out again; null when that has taken too long, counted from when they were last known. */
    now(): Promise<EnergyAhead | null> {
      if (held) return Promise.resolve(held);
      return new Promise((resolve) => {
        const press = (now: EnergyAhead | null) => {
          clearTimeout(late);
          presses.delete(press);
          resolve(now);
        };
        const late = setTimeout(() => press(null), Math.max(0, since + HELD_MOST_MS - performance.now()));
        presses.add(press);
      });
    },
  };
}
