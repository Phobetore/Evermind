import { data } from "@/data";
import { useEffect, useState } from "react";

/** What an action takes of the person's Energy is said before it can be asked for, and working it out reads the
 *  storage: but never does it keep a button out of reach for longer than this, were an answer never to come. */
export const HELD_MOST_MS = 12_000;

/** The least a press waits for it where it is not known by then: a storage that did not answer may now. */
export const WEIGHED_LEAST_MS = 1_000;

/** Whether the buttons that ask a model wait for what they take to be said. `known`: it is, or there is no button yet
 *  to hold. Never, in an edition that says no such thing. */
export function useCounting(known: boolean): boolean {
  const [tooLong, setTooLong] = useState(false);
  // Said, then worked out again after a change: as long is given to each.
  if (known && tooLong) setTooLong(false);
  const counting = data.energy !== undefined && !known && !tooLong;
  useEffect(() => {
    if (!counting) return;
    const given = setTimeout(() => setTooLong(true), HELD_MOST_MS);
    return () => clearTimeout(given);
  }, [counting]);
  return counting;
}
