import { useI18n } from "@/i18n/I18nProvider";
import { energyNumber } from "@/lib/energy";
import { replyInAll } from "@/lib/energySaid";
import type { EnergyAhead } from "@/types";

/** In the row under the box: what each action of the conversation will take of the person's Energy. A reply, whichever
 *  button asks for it, and the pen; with the update of the memory the reply will set off, where it does. `ahead` null:
 *  still being worked out. `text`: what is typed in the box. */
export function EnergyLine({ ahead, text }: { ahead: EnergyAhead | null; text: string }) {
  const { t, locale } = useI18n();
  return (
    <p data-energy-line className="min-w-0 text-[0.7rem] leading-snug text-mist [overflow-wrap:anywhere]">
      {ahead
        ? t(ahead.memory ? "anna.cost.aheadMemory" : "anna.cost.ahead", {
            reply: energyNumber(replyInAll(ahead, text).likely, locale), pen: energyNumber(ahead.pen.likely, locale),
          })
        : t("anna.cost.counting")}
    </p>
  );
}
