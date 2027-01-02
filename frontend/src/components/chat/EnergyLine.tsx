import { useI18n } from "@/i18n/I18nProvider";
import { energyNumber } from "@/lib/energy";
import { replyInAll, updateSaid, type MemoryUpdate } from "@/lib/energySaid";
import type { EnergyAhead } from "@/types";

/** In the row under the box: what each action of the conversation will take of the person's Energy. A reply, whichever
 *  button asks for it, and the pen; with the update of the memory the reply will set off, where it does. It never
 *  leaves the row, as each of those actions may be asked for at any moment: what else there is to say of that Energy
 *  comes in a note before it, beside the way's chip where there is room, so that the box most often stays where it is
 *  under the finger. `ahead` null: still being worked out. `text`: what is typed in the box. */
export function EnergyLine({ ahead, text, update }: {
  ahead: EnergyAhead | null;
  text: string;
  update: MemoryUpdate | null;
}) {
  const { t, locale } = useI18n();
  const note = update && updateSaid(update, locale, t);
  return (
    <>
      {note !== null && (
        <p data-energy-note className="min-w-0 flex-[1_1_9rem] text-[0.7rem] leading-snug text-mist [overflow-wrap:anywhere]">{note}</p>
      )}
      <p data-energy-line className="min-w-0 text-[0.7rem] leading-snug text-mist [overflow-wrap:anywhere]">
        {ahead
          ? t(ahead.memory ? "anna.cost.aheadMemory" : "anna.cost.ahead", {
              reply: energyNumber(replyInAll(ahead, text).likely, locale), pen: energyNumber(ahead.pen.likely, locale),
            })
          : t("anna.cost.counting")}
      </p>
    </>
  );
}
