import { useConfirm } from "@/components/ui/Confirm";
import { data } from "@/data";
import { useI18n } from "@/i18n/I18nProvider";
import type { Energy } from "@/types";
import { useCallback } from "react";
import { energyText, HEAVY } from "./energy";
import { energyLeft } from "./energySaid";

/** How long the question waits for what is left, which the page most often holds already: it is asked without it. */
const LEFT_WAIT_MS = 1_000;

/** Whether the person is asked before this: by what the page says of it, never by the most it may take. */
export const isHeavy = (energy: Energy | null): boolean => energy !== null && energy.likely > HEAVY;

/** Gives what asks the person whether an action may take this much of their Energy: yes at once where it is not much, where
 *  it asks nothing of a model (null), and in an edition that says nothing of Energy. "unknown": nobody could work it out, and
 *  they are asked with that said, or it would be taken with no word of it. Asked before the page shows anything of the
 *  action as begun: after a no, it has not. */
export function useEnergyAsk(): (energy: Energy | null | "unknown") => Promise<boolean> {
  const confirm = useConfirm();
  const { t, locale } = useI18n();
  return useCallback(async (energy) => {
    if (!data.energy || (energy !== "unknown" && !isHeavy(energy))) return true;
    const late = new Promise<null>((resolve) => setTimeout(() => resolve(null), LEFT_WAIT_MS));
    const left = await Promise.race([data.energy.left().catch(() => null), late]);
    // A title, in letters a small phone at its largest text holds few of: it breaks between a number and its unit
    // rather than inside a word.
    const question = energy === "unknown" || energy === null
      ? t("anna.heavy.unknown")
      : t("anna.heavy.question", { amount: energyText(energy.likely, locale, t).replaceAll("\u00a0", " ") });
    return confirm(question, {
      action: t("anna.heavy.go"),
      details: left === null ? undefined : t("anna.heavy.left", { left: energyLeft(left, locale, t) }),
    });
  }, [confirm, locale, t]);
}
