import { Loader2 } from "lucide-react";
import { useEffect, useState } from "react";

/** What hears nothing while the press of a button beside it is being done, where that takes a while. It keeps
 *  the focus, which `disabled` would send back to the page, and is drawn as a disabled one is. */
export const HELD = "cursor-not-allowed opacity-45";
/** The button that was pressed: as it is, so that its spinner is seen. */
export const WORKING = "relative cursor-progress";

/** What such a button says of itself, for as long as it is held. */
export const held = (working: boolean) => ({ "aria-disabled": working || undefined, "aria-busy": working || undefined });

/** Its spinner, in the button's own margin: the button stays as wide as it was, and what is beside it
 *  where it was. */
export function Working() {
  return <Loader2 className="absolute top-1/2 left-[0.15rem] size-[0.8rem] -translate-y-1/2 animate-spin" aria-hidden />;
}

/** How long a window is held by what it does: a storage that answers nothing would keep the person in it for
 *  twenty minutes. Past it the window can be left, and what it does goes on without it. */
const HELD_MS = 30_000;

/** Whether a window still holds the person, for as long as it works and no longer than that. */
export function useHeld(working: boolean): boolean {
  const [over, setOver] = useState(false);
  useEffect(() => {
    if (!working) return;
    const timer = setTimeout(() => setOver(true), HELD_MS);
    return () => {
      clearTimeout(timer);
      setOver(false);
    };
  }, [working]);
  return working && !over;
}
