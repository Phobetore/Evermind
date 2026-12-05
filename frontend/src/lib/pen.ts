/** How the pen reads the message box and writes into it: what is typed is the start of the
 *  message, never written over; the pen writes what comes after it. */

import { joinContinuation } from "@/engine";

/** What the pen goes on from. */
export interface PenStart {
  /** A message on its way, which heads the box until it is known to have arrived: it is no start
   *  of the next one, and leaves the box alone when it arrives (`lib/drafts`). */
  head: string | null;
  /** What is typed of the next message, or "" for nothing but spaces. */
  draft: string;
}

/** The box without the pen's last suggestion, which pressing it again replaces while it is as
 *  written, and past a message on its way. */
export function penStart(box: string, last: string, onItsWay: string | null | undefined): PenStart {
  const typed = last && box.endsWith(last) ? box.slice(0, -last.length) : box;
  const head = onItsWay && (typed === onItsWay || typed.startsWith(`${onItsWay}\n`)) ? onItsWay : null;
  const rest = head === null ? typed : typed.slice(head.length + 1);
  return { head, draft: rest.trim() ? rest : "" };
}

/** The box once the pen has written `text`, and the part of it the pen wrote: after what is typed,
 *  as a continuation is joined to its reply, without what the model said of it again. Null when the
 *  model only said again what is typed: there is nothing to add, and the box stays as it is. */
export function penned(start: PenStart, text: string): { box: string; suggestion: string } | null {
  const suggestion = start.draft ? joinContinuation(start.draft, text).slice(start.draft.length) : text;
  if (start.draft && !suggestion.trim()) return null;
  return { box: (start.head === null ? "" : `${start.head}\n`) + start.draft + suggestion, suggestion };
}
