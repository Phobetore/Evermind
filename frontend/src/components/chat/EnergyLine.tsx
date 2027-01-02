import { useI18n } from "@/i18n/I18nProvider";
import { energyNumber, energyText, penWith, replyWith } from "@/lib/energy";
import { energyLeft, replyInAll, updateSaid, type MemoryUpdate } from "@/lib/energySaid";
import { COUNTED_FROM_MS } from "@/lib/useTurn";
import type { EnergyAhead } from "@/types";
import { clsx } from "clsx";
import { useEffect, useState } from "react";
import { InItsRoom } from "./InItsRoom";

/** The smallest text of the row, as large as the system's text makes it; but on a page a phone's keyboard leaves low, no
 *  larger than ordinary text: at the largest, the line and its note would push the story out, then themselves. On the
 *  lowest, a little smaller still: it is the line, or a part of it under the keyboard. */
const SMALL = "min-w-0 text-[0.7rem] leading-snug [overflow-wrap:anywhere] [@media(min-height:351px)_and_(max-height:500px)]:text-[length:min(0.7rem,15px)] [@media(max-height:350px)]:text-[length:min(0.7rem,12px)]";

/** How many seconds a pen pressed then has been writing, from the third. */
function usePenSeconds(since: number | null): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (since === null) return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [since]);
  const waited = since === null ? 0 : now - since;
  return waited >= COUNTED_FROM_MS ? Math.floor(waited / 1000) : null;
}

/** In the row under the box: what each action of the conversation will take of the person's Energy. A reply, whichever
 *  button asks for it, and the pen; with the update of the memory the reply will set off, where it does. It never
 *  leaves the row, as each of those actions may be asked for at any moment: what else there is to say of that Energy
 *  comes in a note before it, beside the way's chip where there is room, so that the box most often stays where it is
 *  under the finger. `ahead` null: still being worked out, in the room of what was last said (`before`), if anything was.
 *  `text`: what is typed in the box. `penSince`: when the pen that writes now was pressed. `left`: what is left of that
 *  Energy, null when the host does not say. `id`: the line's, for the buttons of those actions to be described by. */
export function EnergyLine({ id, ahead, before = null, text, update, penSince, left }: {
  id?: string;
  ahead: EnergyAhead | null;
  before?: EnergyAhead | null;
  text: string;
  update: MemoryUpdate | null;
  penSince: number | null;
  left: number | null;
}) {
  const { t, locale } = useI18n();
  const penSeconds = usePenSeconds(penSince);
  const shown = ahead ?? before;
  // The host weighs a reply by the most it may take, and refuses it under that: that most is what is said.
  const most = shown && replyWith(shown, text).most;
  const short = most !== null && left !== null && left < most
    ? t("anna.short", { left: energyLeft(left, locale, t), amount: energyText(most, locale, t) })
    : null;
  const note = penSeconds !== null ? t("anna.penWriting", { seconds: penSeconds }) : update ? updateSaid(update, locale, t) : short;
  // What a reply was said to take is in that one too.
  const old = note === short && !ahead;
  const figures = shown && t(shown.memory ? "anna.cost.aheadMemory" : "anna.cost.ahead", {
    reply: energyNumber(replyInAll(shown, text).likely, locale), pen: energyNumber(penWith(shown, text).likely, locale),
  });
  return (
    <>
      {note !== null && (
        <InItsRoom
          data-energy-note
          said={old ? "" : note}
          room={old ? note : null}
          className={clsx(SMALL, "flex-[1_1_9rem]", note === short ? "text-blood" : "text-mist")}
        />
      )}
      <InItsRoom
        id={id}
        data-energy-line
        said={ahead && figures ? figures : t("anna.cost.counting")}
        room={ahead ? null : figures}
        className={clsx(SMALL, "text-mist")}
      />
    </>
  );
}
