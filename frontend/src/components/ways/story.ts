import type { Translate as T } from "@/i18n/I18nProvider";
import { sizeTold } from "@/lib/ai";
import { pages, readerOfAi, readingOf } from "@/lib/estimate";
import type { Ai, WayFields } from "@/types";

/** Of what story a way's price is where no conversation is, as Settings and a way's page say it:
 *  for a way that rereads all, one that fills all the AI reads, the most it costs; for another,
 *  one of the messages it rereads, and none when not one fits, which the reading says. A capacity
 *  nobody told is not said in pages. */
export function storyOf(ai: Ai, way: WayFields, t: T): string | null {
  const told = sizeTold(ai);
  if (way.history_limit === 0) {
    return told ? t("ways.card.referenceAll", { count: pages(ai.context.used) }) : t("ways.card.referenceAllUntold");
  }
  const reread = told ? (readingOf(readerOfAi(ai), way).reread ?? way.history_limit) : way.history_limit;
  return reread > 0 ? t("ways.card.referenceSome", { count: reread }) : null;
}
