import { held, HELD, useHeld, WORKING, Working } from "@/components/ui/Held";
import { LoadFailure } from "@/components/ui/LoadFailure";
import { Sheet } from "@/components/ui/Sheet";
import { data } from "@/data";
import { useI18n } from "@/i18n/I18nProvider";
import { describeError } from "@/lib/errors";
import { FIRST_DAY, keptByThePage, LAST_DAY, localDate } from "@/lib/spending";
import { taking } from "@/lib/taking";
import { dayMonth } from "@/lib/utils";
import { clsx } from "clsx";
import { Loader2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

type Counted = { calls: number; first: string | null; last: string | null };

/** Whether two instants fall on one day of the device's calendar. */
const sameDay = (a: string, b: string) => localDate(new Date(a)) === localDate(new Date(b));

/** Clearing the history of Spending: everything, or what came before a day. Nothing is chosen on
 *  opening; a choice asks the server what would go, and says it, before "Clear" can be pressed. Where the page
 *  itself keeps the calls, a key a day, a clear takes a while and can be refused part-way: the window is held
 *  until it is over, then says what is left. One that takes too long can be left to go on alone. */
export function ClearSheet({ onClose, onCleared }: { onClose(): void; onCleared(deleted: number): void }) {
  const { t, locale } = useI18n();
  const spending = data.spending!;
  const ids = useId();
  const [what, setWhat] = useState<"all" | "before" | null>(null);
  const [day, setDay] = useState("");
  const [counted, setCounted] = useState<Counted | null>(null);
  const [clearing, setClearing] = useState(false);
  // `counting`: it is the count that failed, not the clear.
  const [failure, setFailure] = useState<{ error: unknown; counting?: boolean } | null>(null);
  const [tries, setTries] = useState(0);
  // How many calls the last clear of this choice was to take, when it was refused.
  const [meant, setMeant] = useState<number | null>(null);
  const here = keptByThePage();
  // The page left while it clears, what refuses it is the page's to say once it is back.
  const leave = useRef(() => {});
  useEffect(() => () => leave.current(), []);

  // The choice made, the server counts what it would take; an older count is dropped.
  const asked = useRef(0);
  // A day the server does not read is no choice: nothing is asked for it.
  const before = what === "before" && /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= FIRST_DAY && day <= LAST_DAY ? day : undefined;
  const chosen = what === "all" || before !== undefined;
  useEffect(() => {
    const mine = ++asked.current;
    if (!chosen) return;
    spending.clear({ before, dryRun: true }).then(
      (answer) => {
        if (mine !== asked.current || !("calls" in answer)) return;
        setCounted(answer);
        setFailure(null);
      },
      (error) => mine === asked.current && setFailure({ error, counting: true }),
    );
  }, [spending, chosen, before, tries]);
  const shown = chosen ? counted : null;
  // Counted by a server, the calls come at once. Counted by the page, they are a listing of all there is:
  // it shows that it counts, and what fails can be asked for again, where a choice already made could not.
  const uncounted = here && failure?.counting === true;
  const counting = here && chosen && !shown && !failure;
  // Nothing of the window hears anything while it clears: closed, it would leave the person thinking that
  // nothing was cleared.
  const working = here && clearing;
  const stays = useHeld(working);
  const close = () => {
    if (!stays) onClose();
  };

  /** Each choice starts anew. */
  function choose(next: "all" | "before", on?: string) {
    setCounted(null);
    setWhat(next);
    if (on !== undefined) setDay(on);
    if (!here) return;
    setFailure(null);
    setMeant(null);
  }

  async function clear() {
    if (clearing) return;
    const all = shown?.calls ?? 0;
    setClearing(true);
    setFailure(null);
    setMeant(null);
    let left: Counted | null = null;
    const work = async () => {
      try {
        const answer = await spending.clear({ before, dryRun: false });
        return "deleted" in answer ? answer.deleted : 0;
      } catch (error) {
        if (!here) throw error;
        // What it left is counted before anything is said of it: nothing, and it is done.
        const counts = await spending.clear({ before, dryRun: true }).catch(() => null);
        left = counts !== null && "calls" in counts ? counts : null;
        if (left?.calls === 0) return all;
        throw error;
      }
    };
    const run = here ? taking({ kind: "history", id: "" }, work) : { work, left: () => {} };
    leave.current = run.left;
    try {
      return onCleared(await run.work());
    } catch (error) {
      if (here) {
        setMeant(all);
        setCounted(left);
      }
      setFailure({ error, counting: here && left === null });
    }
    setClearing(false);
  }

  // Calls all of one day of the device's are said on that day once, not "from it to it".
  const oneDay = !!shown?.first && !!shown.last && sameDay(shown.first, shown.last);
  const said = !chosen ? t("spending.clear.choose")
    : !shown ? ""
      : shown.calls === 0 ? t(what === "all" ? "spending.clear.nothing" : "spending.clear.none")
        : shown.calls > 1 && oneDay
          ? t("spending.clear.countSameDay", { count: shown.calls, first: dayMonth(shown.first ?? "", locale) })
          : t("spending.clear.count", {
            count: shown.calls,
            first: dayMonth(shown.first ?? "", locale),
            last: dayMonth(shown.last ?? "", locale),
          });
  const radio = "size-[20px] shrink-0 accent-ember-500";
  // Some of it went before the rest was refused.
  const partly = meant !== null && shown !== null && shown.calls < meant;
  const alert = [partly && t("spending.clear.partly"), failure && !uncounted && describeError(failure.error, t)].filter(Boolean).join(" ");

  function countAgain() {
    setFailure(null);
    setTries(tries + 1);
  }

  return (
    <Sheet title={t("spending.clear.title")} onClose={close} held={stays} alert={here ? null : alert || null}>
      <fieldset inert={working} className="flex flex-col gap-3">
        <legend className="sr-only">{t("spending.clear.title")}</legend>
        <label className="flex min-h-11 items-center gap-3 text-sm">
          <input
            type="radio"
            name={`${ids}-what`}
            className={radio}
            checked={what === "all"}
            onChange={() => choose("all")}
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
              onChange={() => choose("before")}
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
            onChange={(e) => choose("before", e.target.value)}
          />
        </div>
      </fieldset>
      {uncounted
        ? <div id={`${ids}-said`} className="mt-4"><LoadFailure error={failure.error} onRetry={countAgain} /></div>
        : (
          <p id={`${ids}-said`} aria-live="polite" aria-busy={counting || undefined} className="mt-4 min-h-5 text-sm text-parchment-dim">
            {counting ? <span className="text-mist animate-pulse-soft">{t("common.loading")}</span> : said}
          </p>
        )}
      {/* Within what scrolls, not at the foot: two sentences there would leave the buttons no room under the
          largest text. */}
      {here && alert && (
        <p role="alert" className="mt-4 rounded-lg border border-blood/40 bg-blood/10 px-3 py-2 text-sm text-blood break-words hyphens-auto [hyphenate-limit-chars:10]">{alert}</p>
      )}
      <div className="mt-4 flex flex-wrap justify-end gap-3">
        <button type="button" className={clsx("btn btn-ghost", stays && HELD)} aria-disabled={stays || undefined} onClick={close}>
          {/* Left while it clears, it cancels nothing. */}
          {t(working && !stays ? "common.close" : "common.cancel")}
        </button>
        <button
          type="button"
          className={clsx("btn btn-danger", working && WORKING)}
          aria-describedby={`${ids}-said`}
          disabled={!shown || shown.calls === 0 || (clearing && !here)}
          {...held(working)}
          onClick={clear}
        >
          {clearing && (here ? <Working /> : <Loader2 className="h-4 w-4 animate-spin" />)}
          {t("spending.clear.confirm")}
        </button>
      </div>
    </Sheet>
  );
}
