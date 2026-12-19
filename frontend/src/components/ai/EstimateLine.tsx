import { useI18n } from "@/i18n/I18nProvider";
import { estimateOf, estimateOfEntry, estimateText, type Reader, type Sent } from "@/lib/estimate";
import type { WayFields } from "@/types";

/** What 100 messages of an AI cost under a way, as the `extra` of its line. Nothing for one that
 *  is free, has no price or a price that varies: its line says so already. A span, as a row of the
 *  add list holds it inside its label. `sent`: what a story sends it now, when there is one to
 *  price; without it, a story long enough for the way. */
export function EstimateLine({ reader, way, sent }: { reader: Reader; way: WayFields; sent?: Sent }) {
  const { t, locale } = useI18n();
  const estimate = sent === undefined ? estimateOf(reader, way) : estimateOfEntry(reader, way, sent);
  if (estimate.kind !== "amount") return null;
  return (
    <span data-estimate className="mt-0.5 block text-xs leading-relaxed text-mist [overflow-wrap:anywhere]">
      {estimateText(estimate, locale, t)}
    </span>
  );
}
