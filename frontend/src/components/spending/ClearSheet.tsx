import { LoadFailure } from "@/components/ui/LoadFailure";
import { Sheet } from "@/components/ui/Sheet";
import { data } from "@/data";
import { useI18n } from "@/i18n/I18nProvider";
import { describeError } from "@/lib/errors";
import { FIRST_DAY, keptByThePage, LAST_DAY, localDate } from "@/lib/spending";
import { dayMonth } from "@/lib/utils";
import { Loader2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

type Counted = { calls: number; first: string | null; last: string | null };

/** Whether two instants fall on one day of the device's calendar. */
const sameDay = (a: string, b: string) => localDate(new Date(a)) === localDate(new Date(b));

/** Clearing the history of Spending: everything, or what came before a day. Nothing is chosen on
 *  opening; a choice asks the server what would go, and says it, before "Clear" can be pressed. */
export function ClearSheet({ onClose, onCleared }: { onClose(): void; onCleared(deleted: number): void }) {
  const { t, locale } = useI18n();
  const spending = data.spending!;
  const ids = useId();
  const [what, setWhat] = useState<"all" | "before" | null>(null);
  const [day, setDay] = useState("");
  const [counted, setCounted] = useState<Counted | null>(null);
  const [clearing, setClearing] = useState(false);
  // `count`: the count that failed, when it is not the clear.
  const [failure, setFailure] = useState<{ error: unknown; count?: string } | null>(null);
  const [tries, setTries] = useState(0);

  // The choice made, the server counts what it would take; an older count is dropped.
  const asked = useRef(0);
  // A day the server does not read is no choice: nothing is asked for it.
  const before = what === "before" && /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= FIRST_DAY && day <= LAST_DAY ? day : undefined;
  const chosen = what === "all" || before !== undefined;
  const count = `${what}/${before ?? ""}/${tries}`;
  useEffect(() => {
    const mine = ++asked.current;
    if (!chosen) return;
    spending.clear({ before, dryRun: true }).then(
      (answer) => {
        if (mine !== asked.current || !("calls" in answer)) return;
        setCounted(answer);
        setFailure(null);
      },
      (error) => mine === asked.current && setFailure({ error, count }),
    );
  }, [spending, chosen, before, count]);
  const shown = chosen ? counted : null;
  // Counted by a server, the calls come at once. Counted by the page, they are a listing of all there is:
  // it shows that it counts, and what fails can be asked for again, where a choice already made could not.
  const here = keptByThePage();
  const uncounted = here && failure !== null && failure.count === count;
  const counting = here && chosen && !shown && !uncounted;

  async function clear() {
    setClearing(true);
    setFailure(null);
    try {
      const answer = await spending.clear({ before, dryRun: false });
      onCleared("deleted" in answer ? answer.deleted : 0);
    } catch (error) {
      setFailure({ error });
      setClearing(false);
    }
  }

  // Calls all of one day of the device's are said on that day once, not "from it to it".
  const oneDay = !!shown?.first && !!shown.last && sameDay(shown.first, shown.last);
  const said = !chosen ? t("spending.clear.choose")
    : !shown ? ""
      : shown.calls === 0 ? t("spending.clear.none")
        : shown.calls > 1 && oneDay
          ? t("spending.clear.countSameDay", { count: shown.calls, first: dayMonth(shown.first ?? "", locale) })
          : t("spending.clear.count", {
            count: shown.calls,
            first: dayMonth(shown.first ?? "", locale),
            last: dayMonth(shown.last ?? "", locale),
          });
  const radio = "size-[20px] shrink-0 accent-ember-500";

  return (
    <Sheet title={t("spending.clear.title")} onClose={onClose} alert={failure && !(here && failure.count !== undefined) ? describeError(failure.error, t) : null}>
      <fieldset className="flex flex-col gap-3">
        <legend className="sr-only">{t("spending.clear.title")}</legend>
        <label className="flex min-h-11 items-center gap-3 text-sm">
          <input
            type="radio"
            name={`${ids}-what`}
            className={radio}
            checked={what === "all"}
            onChange={() => {
              setCounted(null);
              setWhat("all");
            }}
          />
          {t("spending.clear.all")}
        </label>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <label className="flex min-h-11 items-center gap-3 text-sm">
            <input
              type="radio"
              name={`${ids}-what`}
              className={radio}
              checked={what === "before"}
              onChange={() => {
                setCounted(null);
                setWhat("before");
              }}
            />
            {t("spending.clear.before")}
          </label>
          <input
            type="date"
            className="field max-w-full"
            aria-label={t("spending.clear.before")}
            min={FIRST_DAY}
            max={LAST_DAY}
            value={day}
            onChange={(e) => {
              setCounted(null);
              setDay(e.target.value);
              setWhat("before");
            }}
          />
        </div>
      </fieldset>
      {uncounted
        ? <div id={`${ids}-said`} className="mt-4"><LoadFailure error={failure.error} onRetry={() => setTries(tries + 1)} /></div>
        : (
          <p id={`${ids}-said`} aria-live="polite" aria-busy={counting || undefined} className="mt-4 min-h-5 text-sm text-parchment-dim">
            {counting ? <span className="text-mist animate-pulse-soft">{t("common.loading")}</span> : said}
          </p>
        )}
      <div className="mt-4 flex flex-wrap justify-end gap-3">
        <button type="button" className="btn btn-ghost" onClick={onClose}>{t("common.cancel")}</button>
        <button
          type="button"
          className="btn btn-danger"
          aria-describedby={`${ids}-said`}
          disabled={!shown || shown.calls === 0 || clearing}
          onClick={clear}
        >
          {clearing && <Loader2 className="h-4 w-4 animate-spin" />}
          {t("spending.clear.confirm")}
        </button>
      </div>
    </Sheet>
  );
}
