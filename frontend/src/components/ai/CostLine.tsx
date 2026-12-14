import { useI18n } from "@/i18n/I18nProvider";
import { paidLine } from "@/lib/ai";
import { readerOfAi, readerOfRow } from "@/lib/estimate";
import { measuredText } from "@/lib/spending";
import type { Ai, Family, ProbeModel, WayFields } from "@/types";
import { EstimateLine } from "./EstimateLine";

const LINE = "mt-0.5 block text-xs leading-relaxed text-mist [overflow-wrap:anywhere]";

/** What 100 messages of an AI cost, as the `extra` of its line in My AIs and on its page: measured
 *  from its last replies once it has enough of them, else estimated as before; and, when its replies
 *  were charged well apart from its price, how far, as its estimates follow it. Where an AI is
 *  chosen in a conversation, the estimate alone is shown (EstimateLine). */
export function CostLine({ ai, way }: { ai: Ai; way: WayFields }) {
  const { t, locale } = useI18n();
  const paid = paidLine(ai, t);
  return (
    <>
      {ai.per100 && !ai.free
        ? <span data-measured className={LINE}>{measuredText(ai.per100, locale, t)}</span>
        : <EstimateLine reader={readerOfAi(ai)} way={way} />}
      {paid && <span data-paid className={LINE}>{paid}</span>}
    </>
  );
}

/** Under a row of a service's list: a model never played at the price it lists, or, already among
 *  the AIs, that AI as its own line counts it. */
export function RowCostLine({ row, ai, family, way }: { row: ProbeModel; ai: Ai | null; family: Family; way: WayFields }) {
  return ai ? <CostLine ai={ai} way={way} /> : <EstimateLine reader={readerOfRow(row, family)} way={way} />;
}
