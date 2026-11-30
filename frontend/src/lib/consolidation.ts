import type { ConsolidateResult, ExtractResult } from "@/data";
import type { Translate } from "@/i18n/I18nProvider";

/** What a consolidation did, as a sentence. */
export function describeConsolidation(result: ConsolidateResult, t: Translate): string {
  return t("chat.panel.facts.consolidated", { before: result.before, after: result.after });
}

/** What "memorize now" did, as a sentence: the facts it added and those it corrected. With
 *  neither, a summary that is not the one shown before is still news. */
export function describeExtraction(
  result: ExtractResult,
  t: Translate,
  summaryBefore: string,
): string {
  const added = result.facts_added.length;
  // A source that does not say what it corrected tells only what it added.
  const corrected = result.facts_corrected?.length ?? 0;
  if (added > 0 && corrected > 0) return t("chat.panel.facts.addedAndCorrected", { added, corrected });
  if (corrected > 0) return t("chat.panel.facts.correctedCount", { count: corrected });
  if (added > 0) return t("chat.panel.facts.addedCount", { count: added });
  if (result.summary && result.summary !== summaryBefore) return t("chat.panel.facts.summaryOnly");
  return t("chat.panel.facts.noneNew");
}
