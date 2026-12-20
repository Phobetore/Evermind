import { Loader2 } from "lucide-react";

/** A button whose press is being done, where that takes a while: it hears nothing more, and keeps the focus,
 *  which `disabled` would send back to the page. Drawn as a disabled one is. */
export const HELD = "relative cursor-not-allowed opacity-45";

/** What such a button says of itself, for as long as it is held. */
export const held = (working: boolean) => ({ "aria-disabled": working || undefined, "aria-busy": working || undefined });

/** Its spinner, in the button's own margin: the button stays as wide as it was, and what is beside it
 *  where it was. */
export function Working() {
  return <Loader2 className="absolute top-1/2 left-[3px] size-[11px] -translate-y-1/2 animate-spin" aria-hidden />;
}
