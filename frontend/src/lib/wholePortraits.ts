/** The whole portraits of the cards on the screen, where the source lists each with a small copy of it
 *  (`CharacterTile.portrait`): the copy is drawn at once, and each card on the screen, or about to be, has its portrait
 *  read to take its place. Where the source has nothing to read, nothing here runs. */
import { data } from "@/data";
import { useEffect, useState, type RefObject } from "react";

/** Read together. What is on its way comes before what the person asks for next, and a portrait weighs up to 240 KB:
 *  two are four seconds of a link of 1 Mbit/s, and a screen of them about a second of an ordinary one. */
export const AT_ONCE = 2;
/** How far from the screen a card has its portrait read: half of what the screen shows, above and below. */
const AROUND = "50% 0px";

/** A card that waits for its portrait. `away`: how far it is from the screen now, in px, 0 on it. */
type Seat = { name: string; away: () => number; show: (url: string) => void };

// for the test, under node: the queue with what it reads by given
export function portraitQueue(read: (name: string) => Promise<string | null>) {
  /** What was read, by name, for as long as the page lives; null: it is not there. A name is one portrait's for good. */
  const had = new Map<string, string | null>();
  const waiting = new Set<Seat>();
  const reading = new Set<string>();

  function pump() {
    while (reading.size < AT_ONCE) {
      let next: string | null = null;
      let nearest = Infinity;
      for (const seat of waiting) {
        if (reading.has(seat.name)) continue;
        const away = seat.away();
        if (away < nearest) [next, nearest] = [seat.name, away];
      }
      if (next === null) return;
      void bring(next);
    }
  }

  async function bring(name: string) {
    reading.add(name);
    let url: string | null = null;
    try {
      url = await read(name);
      had.set(name, url);
    } catch {
      // The small copy stays. It is read again when a card next asks for it, as one scrolled back to does.
    }
    reading.delete(name);
    for (const seat of [...waiting]) {
      if (seat.name !== name) continue;
      waiting.delete(seat);
      if (url) seat.show(url);
    }
    pump();
  }

  return {
    /** The portrait of this name, when it was read already. */
    known: (name: string): string | null => had.get(name) ?? null,
    /** Has it shown once it is read, unless what this gives back is called before its turn comes. */
    want(seat: Seat): () => void {
      const known = had.get(seat.name);
      if (known !== undefined) {
        if (known) seat.show(known);
        return () => {};
      }
      waiting.add(seat);
      pump();
      return () => void waiting.delete(seat);
    },
  };
}

let page: ReturnType<typeof portraitQueue> | null = null;

function pageQueue(read: (name: string) => Promise<string | null>) {
  page ??= portraitQueue(read);
  return page;
}

/** The whole portrait of this name for the card drawn in `box`, once it is read: null until then, where there is none, and
 *  where the source has none to read. */
export function useWholePortrait(name: string | null | undefined, box: RefObject<HTMLElement | null>): string | null {
  const read = data.characters.portrait;
  // Read before this page was left and come back to, it is there from the first draw.
  const [brought, setBrought] = useState<{ name: string; url: string } | null>(() => {
    const url = name ? page?.known(name) : null;
    return name && url ? { name, url } : null;
  });
  const had = brought?.name;
  useEffect(() => {
    const card = box.current;
    if (!name || !read || !card || name === had) return;
    const queue = pageQueue(read);
    // The box the page scrolls in: around any other, a margin would count for nothing.
    const root = card.closest("main");
    const away = () => {
      const [at, seen] = [card.getBoundingClientRect(), root?.getBoundingClientRect() ?? { top: 0, bottom: window.innerHeight }];
      return Math.max(0, at.top - seen.bottom, seen.top - at.bottom);
    };
    let leave = () => {};
    const watcher = new IntersectionObserver((seen) => {
      leave();
      leave = () => {};
      if (!seen.at(-1)?.isIntersecting) return;
      leave = queue.want({
        name, away,
        show: (url) => {
          watcher.disconnect();
          setBrought({ name, url });
        },
      });
    }, { root, rootMargin: AROUND });
    watcher.observe(card);
    return () => {
      watcher.disconnect();
      leave();
    };
  }, [name, read, box, had]);
  return name && name === had ? brought!.url : null;
}
