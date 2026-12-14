import { useI18n } from "@/i18n/I18nProvider";
import { estimateOf, estimateOfSent, estimateText, type Reader } from "@/lib/estimate";
import type { WayFields } from "@/types";

/** What 100 messages of an AI cost under a way, as the `extra` of its line. Nothing for one that
 *  is free, has no price or a price that varies: its line says so already. A span, as a row of the
 *  add list holds it inside its label. `sent`: the tokens a story sends it now, when there is one to
 *  price; without it, a story long enough for the way. */
export function EstimateLine({ reader, way, sent }: { reader: Reader; way: WayFields; sent?: number }) {
  const { t, locale } = useI18n();
  const estimate = sent === undefined ? estimateOf(reader, way) : estimateOfSent(reader, way, sent);
  if (estimate.kind !== "amount") return null;
  return (
    <span data-estimate className="mt-0.5 block text-xs leading-relaxed text-mist [overflow-wrap:anywhere]">
      {estimateText(estimate, locale, t)}
    </span>
  );
}
