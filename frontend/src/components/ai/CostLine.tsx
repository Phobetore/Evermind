import { useI18n } from "@/i18n/I18nProvider";
import { cachedLine, paidLine } from "@/lib/ai";
import { readerOfAi, readerOfRow } from "@/lib/estimate";
import { measuredText } from "@/lib/spending";
import type { Ai, Family, ProbeModel, WayFields } from "@/types";
import { EstimateLine } from "./EstimateLine";

const LINE = "mt-0.5 block text-xs leading-relaxed text-mist [overflow-wrap:anywhere]";

/** What 100 messages of an AI cost, as the `extra` of its line in My AIs and on its page: measured
 *  from its last replies once it has enough of them, else estimated as before; and why its estimates
 *  are not what its price makes: how far from it its replies were charged, when that is far, and how
 *  much of what it rereads came from its service's cache. Where an AI is chosen in a conversation,
 *  the estimate alone is shown (EstimateLine). */
export function CostLine({ ai, way }: { ai: Ai; way: WayFields }) {
  const { t, locale } = useI18n();
  const paid = paidLine(ai, t);
  const cached = cachedLine(ai, way, t);
  return (
    <>
      {ai.per100 && !ai.free
        ? <span data-measured className={LINE}>{measuredText(ai.per100, "USD", locale, t)}</span>
        : <EstimateLine reader={readerOfAi(ai)} way={way} />}
      {paid && <span data-paid className={LINE}>{paid}</span>}
      {cached && <span data-cached className={LINE}>{cached}</span>}
    </>
  );
}

/** Under a row of a service's list: a model never played at the price it lists, or, already among
 *  the AIs, that AI as its own line counts it. */
export function RowCostLine({ row, ai, family, way }: { row: ProbeModel; ai: Ai | null; family: Family; way: WayFields }) {
  return ai ? <CostLine ai={ai} way={way} /> : <EstimateLine reader={readerOfRow(row, family)} way={way} />;
}
