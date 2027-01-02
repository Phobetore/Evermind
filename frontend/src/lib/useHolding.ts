import { data } from "@/data";
import { useCallback, useEffect, useRef, useState } from "react";
import { RENEWED_BEFORE_MS } from "./energy";

/** How early a timer may fire, by the clocks it is looked at with. */
const EARLY_MS = 50;

/** How many ms more something said now is so that is for `holds`: by both clocks of the device, as a phone that sleeps stops
 *  one of them. */
function leftOf(holds: number): () => number {
  const from = { now: Date.now(), mono: performance.now() };
  return () => holds - Math.max(Math.abs(Date.now() - from.now), performance.now() - from.mono);
}

/** Gives what says whether something said now still is so, which is for that many ms, or until something changes it. */
export function stillSo(holds = Infinity): () => boolean {
  const left = leftOf(holds);
  return () => left() > EARLY_MS;
}

/** Watches over something said that is so for `holds` ms from now: `renew` is called once shortly before its term, for what
 *  comes next to take its place with nothing seen of it, and `over` at that term, should nothing have by then. A phone that
 *  sleeps stops its timers, and one of its clocks with them: it is looked at again as the page is come back to, and as
 *  something is about to be asked for on it (`isOver`). */
export function watchTerm(holds: number, { renew, over }: { renew: () => void; over: () => void }): { isOver: () => boolean; stop: () => void } {
  const left = leftOf(holds);
  let asked = false;
  let ended = false;
  const look = () => {
    const now = left();
    if (now > RENEWED_BEFORE_MS + EARLY_MS) return;
    if (now <= EARLY_MS && !ended) {
      ended = true;
      over();
    }
    if (asked) return;
    asked = true;
    renew();
  };
  const timers = [holds - RENEWED_BEFORE_MS, holds].map((ms) => setTimeout(look, Math.max(0, ms)));
  const back = () => {
    if (document.visibilityState !== "visible") return;
    // What was asked as the page went may never answer.
    asked = false;
    look();
  };
  document.addEventListener("visibilitychange", back);
  return {
    isOver: () => {
      const is = left() <= EARLY_MS;
      if (is) look();
      return is;
    },
    stop: () => {
      for (const timer of timers) clearTimeout(timer);
      document.removeEventListener("visibilitychange", back);
    },
  };
}

/** Whether what a page says of the person's Energy is still so: what a model has just read takes less to be read again, for a
 *  few minutes only, and the host's list may come after it was said, or change its price. `over`: it is not, and is being
 *  worked out again (`renew`): the page is then as it was before anything was said, and `ended` is told of it there and
 *  then: of that figure alone as its minutes end, as another may be there and not drawn yet; of any (null) for a price.
 *  `holds`: the same, looked at as something is asked for. */
export function useHolding<Said extends { holds?: number }>(said: Said | null, renew: () => void, ended?: (said: Said | null) => void): { over: boolean; holds: () => boolean } {
  const [past, setPast] = useState<Said | null>(null);
  const gone = useRef<Said | null>(null);
  const term = useRef<ReturnType<typeof watchTerm> | null>(null);
  const over = useCallback((what: Said | null) => {
    gone.current = said;
    setPast(said);
    ended?.(what);
  }, [said, ended]);
  useEffect(() => {
    if (said?.holds === undefined) return;
    const its = (term.current = watchTerm(said.holds, { renew, over: () => over(said) }));
    return () => {
      its.stop();
      term.current = null;
    };
  }, [said, renew, over]);
  // Worked out again even where nothing is said yet: what is on its way may be of the old price.
  useEffect(() => data.energy?.onPrices(() => {
    over(null);
    renew();
  }), [over, renew]);
  return { over: said !== null && past === said, holds: useCallback(() => !term.current?.isOver() && (said === null || gone.current !== said), [said]) };
}
