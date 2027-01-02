import type { ConsolidateResult, ExtractResult } from "@/data";
import type { Translate } from "@/i18n/I18nProvider";
import type { Memory, Message } from "@/types";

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
  // The press was for it to go on, and there was nothing to pay for.
  if (result.restarted) return t("anna.memory.restarted");
  return t("chat.panel.facts.noneNew");
}

/** The facts the newest reply was sent with, by their ids: null when it does not name them (a
 *  greeting, a reply from before replies named them, or an edition that does not say). */
export function factsSent(messages: readonly Message[]): string[] | null {
  const reply = messages.findLast((m) => m.role === "assistant");
  const context = reply?.meta?.context;
  const ids = context && typeof context === "object" ? (context as { fact_ids?: unknown }).fact_ids : undefined;
  return Array.isArray(ids) && ids.every((id) => typeof id === "string") ? ids : null;
}

/** Facts in the order the server lists them: pinned first, then by turn, then oldest first. */
export function inListOrder(facts: readonly Memory[]): Memory[] {
  return [...facts].sort((a, b) =>
    Number(b.is_pinned) - Number(a.is_pinned)
    || a.source_position - b.source_position
    || a.created_at.localeCompare(b.created_at));
}
