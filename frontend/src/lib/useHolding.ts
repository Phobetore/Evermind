import { data } from "@/data";
import { useCallback, useEffect, useRef, useState } from "react";
import { RENEWED_BEFORE_MS } from "./energy";

/** How early a timer may fire, by the clocks it is looked at with. */
const EARLY_MS = 50;

/** Watches over something said that is so for `holds` ms from now: `renew` is called once shortly before its term, for what
 *  comes next to take its place with nothing seen of it, and `over` at that term, should nothing have by then. A phone that
 *  sleeps stops its timers, and one of its clocks with them: it is looked at again as the page is come back to, and as
 *  something is about to be asked for on it (`isOver`). */
export function watchTerm(holds: number, { renew, over }: { renew: () => void; over: () => void }): { isOver: () => boolean; stop: () => void } {
  const from = { now: Date.now(), mono: performance.now() };
  const left = () => holds - Math.max(Math.abs(Date.now() - from.now), performance.now() - from.mono);
  let asked = false;
  const look = () => {
    const now = left();
    if (now > RENEWED_BEFORE_MS + EARLY_MS) return;
    if (now <= EARLY_MS) over();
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

/** Whether what a page says of the person's Energy is still so: what a model has just read takes less to be read again, for a few
 *  minutes only, and the host's list may come after it was said, or change its price. `over`: it is not, and is being worked out again (`renew`): the page is then as it
 *  was before anything was said. `holds`: the same as something is asked for, which then is not. */
export function useHolding<Said extends { holds?: number }>(said: Said | null, renew: () => void): { over: boolean; holds: () => boolean } {
  const [past, setPast] = useState<Said | null>(null);
  const term = useRef<ReturnType<typeof watchTerm> | null>(null);
  useEffect(() => {
    if (said?.holds === undefined) return;
    const its = (term.current = watchTerm(said.holds, { renew, over: () => setPast(said) }));
    return () => {
      its.stop();
      term.current = null;
    };
  }, [said, renew]);
  // Worked out again even where nothing is said yet: what is on its way may be of the old price.
  useEffect(() => data.energy?.onPrices(() => {
    setPast(said);
    renew();
  }), [said, renew]);
  return { over: said !== null && past === said, holds: useCallback(() => !term.current?.isOver(), []) };
}
