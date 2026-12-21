import { Bars } from "@/components/spending/Bars";
import { ClearSheet } from "@/components/spending/ClearSheet";
import { CutList, type Opened } from "@/components/spending/CutList";
import { LargeAmount } from "@/components/spending/LargeAmount";
import { LineDetail, Sources } from "@/components/spending/LineDetail";
import { choiceClass, Periods } from "@/components/spending/Periods";
import { Said } from "@/components/spending/Said";
import { held, WORKING, Working } from "@/components/ui/Held";
import { LoadFailure } from "@/components/ui/LoadFailure";
import { data, type Cut, type SpendingQuery } from "@/data";
import { useI18n } from "@/i18n/I18nProvider";
import { describeError } from "@/lib/errors";
import {
  daysOf, decimalOfDevice, keepPeriod, keptByThePage, keptPeriod, localDate, moneyText, PERIODS, rangeOf, spendingShown, type Period,
} from "@/lib/spending";
import { onTaken } from "@/lib/taking";
import { dayMonth, downloadBlob, isolated } from "@/lib/utils";
import type { Spending } from "@/types";
import { clsx } from "clsx";
import { ArrowLeft, ChevronRight } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Navigate, useLocation, useNavigate, useSearchParams } from "react-router";

/** The page's side gutters: layout, not text, so in pixels at most (as on an AI's page). */
const GUTTER = "px-[min(1.5rem,24px)]";
/** From here the detail of a line stands beside the list rather than over it. */
const WIDE = "(min-width: 64rem)";
/** Long enough to read a line, as the conversation's own toasts. */
const TOAST_MS = 4200;
const CUTS: Cut[] = ["model", "card", "conversation", "use"];

/** The page scrolls inside <main>. */
function toTop() {
  document.querySelector("main")?.scrollTo(0, 0);
  window.scrollTo(0, 0);
}

/** Whether the entry before this one is the app's own. The router numbers the entries it makes from
 *  the tab's first one of the app (`idx` 0), and an entry replaced keeps its number: a replaced
 *  entry has a key of its own, so its key says nothing of what came before it. */
const entryBefore = () => ((window.history.state as { idx?: number } | null)?.idx ?? 0) > 0;

/** The AI the lists are narrowed to, as it was when chosen: a period where it made no call keeps
 *  it chosen, under that name. */
type Chosen = { id: string; name: string; free: boolean };

/** The route /spending: what the AIs cost, by period and four cuts, as sums. Opening it asks the
 *  server once; a period or a filter, once; a line opened, once. `?per=` is the period of this
 *  visit only, until another is chosen; `?cut=&key=` is the line open, so that a reload keeps it
 *  and the back button closes it before it leaves the page. */
export function SpendingPage() {
  // An edition with nothing counted has no page of it.
  if (!spendingShown(data)) return <Navigate to="/settings" replace />;
  return <SpendingView />;
}

function useWide(): boolean {
  const [wide, setWide] = useState(() => window.matchMedia(WIDE).matches);
  useEffect(() => {
    const query = window.matchMedia(WIDE);
    const changed = () => setWide(query.matches);
    query.addEventListener("change", changed);
    return () => query.removeEventListener("change", changed);
  }, []);
  return wide;
}

/** In place of what belongs to another question while this one is asked: as high as it was, so
 *  that nothing below it jumps, and no amount of it left in sight. A failure says so there. */
function Held({ waiting, room, failure, onRetry, className, children }: {
  waiting: boolean;
  room: number;
  failure: { error: unknown } | null;
  onRetry(): void;
  className?: string;
  children: ReactNode;
}) {
  const { t } = useI18n();
  if (!waiting) return <div className={className}>{children}</div>;
  return (
    <div className={className} aria-busy={!failure} style={{ minHeight: room }}>
      {failure
        ? <LoadFailure error={failure.error} onRetry={onRetry} />
        : <p className="text-mist animate-pulse-soft">{t("common.loading")}</p>}
    </div>
  );
}

function SpendingView() {
  const { t, locale } = useI18n();
  const spending = data.spending!;
  const navigate = useNavigate();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const wide = useWide();
  const filterId = useId();

  // The period the address asks, read once: the period of this visit does not become the one kept.
  const [asked] = useState(() => {
    const per = params.get("per");
    return per !== null && PERIODS.includes(per) ? (per as Period) : keptPeriod();
  });
  const addressCut = params.get("cut") as Cut | null;
  const addressKey = params.get("key");
  const [per, setPer] = useState<Period>(asked);
  const [cut, setCut] = useState<Cut>(() => (addressCut !== null && CUTS.includes(addressCut) ? addressCut : "model"));
  const [model, setModel] = useState<Chosen | null>(null);
  // Each answer with the question it answers: one of another period or AI, or of before a clear, is never shown as
  // this one's.
  const [answer, setAnswer] = useState<{ period: string; model: string; clears: number; summary: Spending } | null>(null);
  // A failure is `again` once anything is asked after it, until that is answered: no amount comes
  // back in its place, and no error stays in sight.
  const [failure, setFailure] = useState<{ query: string; error: unknown; again?: boolean } | null>(null);
  // The room the total and the lists took when another question was asked, kept while it is.
  const [room, setRoom] = useState({ all: 0, list: 0 });
  // The name a line opened from the list shows before its detail is read, and whether to price it.
  const [hint, setHint] = useState<Opened | null>(null);
  const [clearing, setClearing] = useState(false);
  const [toast, setToast] = useState<{ text: string; at: number } | null>(null);
  // The file being made, where the page makes it itself from each call of the period, and what refused the
  // last one.
  const [filing, setFiling] = useState(false);
  const [unfiled, setUnfiled] = useState<{ error: unknown } | null>(null);
  // What refused a clear whose window was left.
  const [uncleared, setUncleared] = useState<{ error: unknown } | null>(null);
  const shownStill = useRef(false);
  useEffect(() => {
    shownStill.current = true;
    return () => {
      shownStill.current = false;
    };
  }, []);
  // Each read of everything again: a line opened reads itself again with it.
  const [reads, setReads] = useState(0);
  // Each clear: what was shown before it may be what it took.
  const [clears, setClears] = useState(0);
  // The day the page was opened, or read again: the periods end on it.
  const [today, setToday] = useState(() => new Date());
  const range = rangeOf(per, today);
  const { from, to } = range;
  const period = `${from ?? ""}/${to}`;
  const modelId = model?.id ?? "";
  const query = `${period}/${modelId}`;
  const allBox = useRef<HTMLDivElement>(null);
  const listBox = useRef<HTMLDivElement>(null);
  const scrollTo = useRef<string | null>(null);
  // A period chosen on this visit outlasts the address's: an entry gone back to still says `per`.
  const chosenHere = useRef(false);

  const opened: Opened | null = addressCut !== null && CUTS.includes(addressCut) && addressKey !== null
    ? hint && hint.cut === addressCut && hint.key === addressKey ? hint : { cut: addressCut, key: addressKey, name: "" }
    : null;

  const answered = useRef(0);
  // Whether the last question asked is still unanswered.
  const reading = useRef(false);
  const read = useCallback(() => {
    const mine = ++answered.current;
    reading.current = true;
    const asking: SpendingQuery = { from, to, model: modelId || undefined };
    spending.summary(asking).then(
      (found) => {
        if (mine !== answered.current) return;
        reading.current = false;
        setAnswer({ period, model: modelId, clears, summary: found });
        setFailure(null);
      },
      (error) => {
        if (mine !== answered.current) return;
        reading.current = false;
        setFailure({ query, error });
      },
    );
  }, [spending, from, to, modelId, period, query, clears]);
  // Each time the page comes back in sight: another window or device may have cleared or added calls meanwhile.
  const [backs, setBacks] = useState(0);
  useEffect(() => {
    read();
  }, [read, reads, backs]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), TOAST_MS);
    return () => clearTimeout(timer);
  }, [toast]);
  const say = (text: string) => setToast({ text, at: performance.now() });

  // The line just closed, in sight in the list, once its sheet has gone, whichever way it went;
  // beside the list, the focus back on it, as a sheet gives it back to what opened it.
  const isOpen = opened !== null;
  useEffect(() => {
    if (isOpen || scrollTo.current === null) return;
    const key = scrollTo.current;
    scrollTo.current = null;
    requestAnimationFrame(() => {
      const row = document.querySelector(`[data-cut-list] [data-key="${CSS.escape(key)}"]`);
      row?.scrollIntoView({ block: "center" });
      if (wide) row?.querySelector<HTMLElement>(":scope > button")?.focus({ preventScroll: true });
    });
  }, [isOpen, wide]);

  /** The room the total and the lists take now, held while the next answer is awaited. What is
   *  already held keeps its room. */
  function holdRoom() {
    setRoom((before) => ({
      all: allBox.current?.offsetHeight ?? before.all,
      list: listBox.current?.offsetHeight ?? before.list,
    }));
  }

  /** Each question asked from here leaves the failure before it to its answer. */
  const askAgain = useCallback(() => setFailure((before) => before && { ...before, again: true }), []);

  function retry() {
    askAgain();
    read();
  }

  /** Everything read again, today included: after a clear or a price that filled earlier calls. After a clear, what
   *  was shown waits in its room meanwhile, as for another period: it may be what went. After a price, it stays until
   *  the new answer comes: it was true, only short of what the price added. */
  const readAgain = useCallback((afterClear = false) => {
    askAgain();
    if (afterClear) {
      setRoom((before) => ({ all: allBox.current?.offsetHeight ?? before.all, list: listBox.current?.offsetHeight ?? before.list }));
      setClears((n) => n + 1);
    }
    setReads((n) => n + 1);
    setToday(new Date());
  }, [askAgain]);

  // What this page takes away of it, a clear or a name with its conversation, changes what is shown.
  useEffect(() => onTaken(({ kind }) => kind === "history", ({ kind, refused }) => {
    if (kind === "history") setUncleared(refused.at(-1) ?? null);
    if (refused.length) toTop();
    readAgain(kind === "history");
  }), [readAgain]);

  // What another window or device did while this page was out of sight is read as it comes back: once, though a
  // browser says so twice (in sight, then the focus), and not while a read is under way. What is shown stays
  // until the answer comes, and the place scrolled to with it.
  useEffect(() => {
    function back() {
      if (document.visibilityState !== "visible" || reading.current) return;
      reading.current = true;
      askAgain();
      setBacks((n) => n + 1);
      setToday(new Date());
    }
    document.addEventListener("visibilitychange", back);
    window.addEventListener("focus", back);
    return () => {
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener("focus", back);
    };
  }, [askAgain]);

  /** The address without some of its words, in place: the entry stays what it was. */
  function dropFromAddress(...names: string[]) {
    setParams((before) => {
      const next = new URLSearchParams(before);
      for (const name of names) next.delete(name);
      return next;
    }, { replace: true, state: location.state });
  }

  function choosePeriod(next: Period) {
    if (next === per) return;
    keepPeriod(next);
    askAgain();
    holdRoom();
    setPer(next);
    chosenHere.current = true;
  }

  // The period chosen is the device's now, not the address's: on this entry, and on any entry gone
  // back to, such as the one a line beside the list was opened from.
  const addressPer = params.has("per");
  useEffect(() => {
    if (chosenHere.current && addressPer) dropFromAddress("per");
  });

  function chooseModel(id: string) {
    askAgain();
    holdRoom();
    if (!id) return setModel(null);
    const listed = answer?.summary;
    const free = listed?.free.find(([each]) => each === id);
    const name = free?.[1] ?? listed?.models.find(([each]) => each === id)?.[1] ?? id;
    setModel({ id, name, free: !!free });
  }

  function openLine(line: Opened) {
    setHint(line);
    setParams((before) => {
      const next = new URLSearchParams(before);
      next.set("cut", line.cut);
      next.set("key", line.key);
      return next;
    // A line opened here is an entry of its own, which the back button closes; one opened over
    // another takes its place.
    }, isOpen ? { replace: true, state: location.state } : { state: { line: true } });
  }

  function back() {
    if (entryBefore()) navigate(-1);
    else navigate("/settings");
  }

  function closeLine() {
    scrollTo.current = opened?.key ?? null;
    if ((location.state as { line?: boolean } | null)?.line === true && entryBefore()) navigate(-1);
    else dropFromAddress("cut", "key");
  }

  function forgot(which: "card" | "conversation", key: string) {
    setAnswer((before) => before && {
      ...before,
      summary: which === "conversation"
        ? { ...before.summary, conversations: before.summary.conversations.map((c) => (c[0] === key ? [c[0], null, ...c.slice(2)] as typeof c : c)) }
        : { ...before.summary, cards: before.summary.cards.map((c) => (c[0] === key ? [c[0], null, ...c.slice(2)] as typeof c : c)) },
    });
    // Her conversations' titles went with her name: they are read again.
    if (which === "card") retry();
  }

  async function exportFile() {
    if (filing) return;
    const here = keptByThePage();
    if (here) {
      setFiling(true);
      setUnfiled(null);
    }
    try {
      const { blob, filename } = await spending.exportCsv({ from, to }, { decimal: decimalOfDevice() });
      downloadBlob(blob, filename);
      say(t("spending.exported", { name: filename }));
    } catch (error) {
      // After a wait, a word in passing would go unread.
      if (here) setUnfiled({ error });
      else say(describeError(error, t));
    }
    setFiling(false);
  }

  function cleared(deleted: number) {
    // The page was left while it went.
    if (!shownStill.current) return;
    setClearing(false);
    say(t("spending.cleared", { count: deleted }));
    toTop();
    // Where the page itself cleared it, it was told, and reads already.
    if (!keptByThePage()) readAgain(true);
  }

  function openClear() {
    setUncleared(null);
    setClearing(true);
  }

  const summary = answer?.summary ?? null;
  const failed = failure?.query === query ? failure : null;
  // What is said in place of what failed: nothing while it is asked again.
  const said = failed && !failed.again ? failed : null;
  // The answer of the period shown, whichever AI the lists are narrowed to: none while another
  // period is asked, or this one failed when read again.
  const current = answer && answer.period === period && answer.clears === clears && !(failed !== null && answer.model === modelId) ? answer.summary : null;
  const money = (cost: number, unpriced = 0) =>
    moneyText({ cost, unpriced, currency: summary?.currency ?? "USD" }, "total", locale, t);
  // A part of the total, which says "nothing" for nothing, never "$0".
  const line = (cost: number, unpriced: number) =>
    moneyText({ cost, unpriced, currency: summary?.currency ?? "USD" }, "line", locale, t);
  const since = summary ? localDate(new Date(summary.since)) : "";
  const choices = summary ? [
    ...summary.models.map(([id, name]) => [id, name] as const),
    ...summary.free.map(([id, name]) => [id, name] as const),
  ].filter((choice): choice is readonly [string, string | null] => choice[0] !== null) : [];
  // The AI chosen stays a choice where it made no call: what the select shows is what is asked.
  if (model && !choices.some(([id]) => id === model.id)) choices.push([model.id, model.name]);

  let body: ReactNode;
  if (!answer) {
    body = said
      ? <LoadFailure error={said.error} onRetry={retry} />
      : <p aria-busy="true" className="text-mist animate-pulse-soft">{t("common.loading")}</p>;
  } else {
    const shown = answer.summary;
    const empty = shown.calls === 0;
    // Another period asked, a clear made, or this one read again and failed: none of these amounts is its own.
    const periodWaits = answer.period !== period || answer.clears !== clears || (failed !== null && answer.model === modelId);
    const listWaits = !periodWaits && answer.model !== modelId;
    const free = model !== null && (shown.free.some(([id]) => id === model.id)
      || (model.free && !shown.models.some(([id]) => id === model.id)));
    body = (
      <Held waiting={periodWaits} room={room.all} failure={said} onRetry={retry} className="flex flex-col gap-6">
        <div ref={allBox} className="flex flex-col gap-6">
          <section className="flex flex-col gap-1.5">
            <p data-total className="@container font-display text-4xl font-semibold text-parchment [overflow-wrap:anywhere]">
              <LargeAmount said={money(shown.total, shown.unpriced.calls)} currency={shown.currency} />
            </p>
            {/* Not drawn when every call outside replies went to a free AI: it would only say nothing. A word
                longer than the screen holds, an amount of many figures or a long German one under the largest
                text, is broken rather than run past its edge. */}
            {!empty && shown.outside_replies.free_calls < shown.outside_replies.calls && (
              <button
                type="button"
                data-outside
                className="inline-flex min-h-11 max-w-full items-center self-start text-left text-sm text-mist underline-offset-2 [overflow-wrap:anywhere] hover:text-parchment hover:underline"
                onClick={() => setCut("use")}
              >
                <Said>{t("spending.outside", { money: line(shown.outside_replies.cost, shown.outside_replies.unpriced_calls) })}</Said>
              </button>
            )}
            {!empty && shown.previous !== null && from !== undefined && (
              <p className="text-sm text-mist">
                <Said>{t("spending.previous", { count: daysOf({ from, to }), money: line(shown.previous.cost, shown.previous.unpriced_calls) })}</Said>
              </p>
            )}
            {(from === undefined || from < since) && (
              <p className="text-sm text-mist">{t("spending.since", { date: dayMonth(shown.since, locale) })}</p>
            )}
            {empty && <p className="text-sm text-parchment-dim">{t("spending.nothing")}</p>}
          </section>

          {!empty && (
            <>
              <Bars key={`${per}:${from}:${to}:${reads}`} series={shown.series} currency={shown.currency} />

              <section className="flex flex-col gap-3">
                <div role="group" aria-label={t("spending.cut.label")} className="flex flex-wrap gap-2">
                  {CUTS.map((each) => (
                    <button key={each} type="button" aria-pressed={each === cut} className={choiceClass(each === cut)} onClick={() => setCut(each)}>
                      {t(`spending.cut.${each}`)}
                    </button>
                  ))}
                </div>
                {cut !== "model" && (
                  <div className="flex flex-col gap-1.5">
                    <select
                      id={filterId}
                      aria-label={t("spending.cut.model")}
                      className="field w-full max-w-full"
                      value={modelId}
                      onChange={(e) => chooseModel(e.target.value)}
                    >
                      <option value="">{t("spending.filter.all")}</option>
                      {choices.map(([id, name]) => <option key={id} value={id}>{name ?? id}</option>)}
                    </select>
                    {model && !listWaits && shown.model_total !== null && (
                      <p className="text-sm text-parchment-dim [overflow-wrap:anywhere]">
                        <Said>{t("spending.filter.with", {
                          name: isolated(model.name),
                          // A free AI never has an amount, not even nothing.
                          money: free
                            ? t("ai.free")
                            : moneyText({
                              cost: shown.model_total,
                              unpriced: shown.models.find(([id]) => id === model.id)?.[10] ?? 0,
                              currency: shown.currency,
                            }, "line", locale, t),
                        })}</Said>
                      </p>
                    )}
                  </div>
                )}
              </section>

              <div className={clsx(wide && opened && "grid grid-cols-[minmax(0,1fr)_minmax(0,24rem)] items-start gap-6")}>
                <Held waiting={listWaits} room={room.list} failure={said} onRetry={retry}>
                  <div ref={listBox}>
                    <CutList summary={shown} cut={cut} onOpen={openLine} />
                  </div>
                </Held>
                {opened && wide && (
                  <LineDetail
                    key={`${opened.cut}:${opened.key}`}
                    line={opened}
                    range={range}
                    per={per}
                    since={shown.since}
                    currency={shown.currency}
                    beside
                    reread={reads + backs}
                    onClose={closeLine}
                    onRepriced={() => readAgain()}
                    onForgot={forgot}
                  />
                )}
              </div>
            </>
          )}
        </div>
      </Held>
    );
  }

  return (
    <div className={clsx("mx-auto flex max-w-3xl flex-col gap-6 py-10 lg:max-w-6xl", GUTTER)}>
      <div>
        <button type="button" onClick={back} className="touch-target mb-4 inline-flex items-center gap-1.5 text-sm text-mist hover:text-parchment">
          <ArrowLeft className="h-4 w-4" aria-hidden />
          {t("ai.add.back")}
        </button>
        <h1 className="font-display text-3xl font-semibold">{t("spending.title")}</h1>
      </div>

      {uncleared && (
        <p role="alert" className="rounded-lg border border-blood/40 bg-blood/10 px-3 py-2 text-sm text-blood [overflow-wrap:anywhere]">
          {t("spending.clear.partly")} {describeError(uncleared.error, t)}
        </p>
      )}

      <Periods value={per} onChange={choosePeriod} />

      {body}

      <details className="group rounded-xl border border-ink-700">
        <summary className="ui-label flex min-h-11 cursor-pointer list-none items-center gap-1.5 px-4 [&::-webkit-details-marker]:hidden">
          <ChevronRight className="h-4 w-4 shrink-0 transition-transform group-open:rotate-90" aria-hidden="true" />
          {t("spending.how.title")}
        </summary>
        <div className="@container flex flex-col gap-4 border-t border-ink-700 px-4 py-4 text-sm leading-relaxed text-parchment-dim">
          {/* A word the language file marks with a soft hyphen is cut there only under the largest text,
              where no line holds it whole. */}
          <p className="hyphens-none @max-[10rem]:hyphens-manual">{t("spending.how.text")}</p>
          {current && current.calls > 0 && <Sources sources={current.sources} money={(cost) => line(cost, 0)} />}
        </div>
      </details>

      <div className="flex flex-wrap gap-3">
        <button type="button" className={clsx("btn btn-ghost max-w-full whitespace-normal", filing && WORKING)} {...held(filing)} onClick={exportFile}>
          {filing && <Working />}
          {t("spending.export")}
        </button>
        <button type="button" className="btn btn-ghost max-w-full whitespace-normal" onClick={openClear}>{t("spending.clear.open")}</button>
      </div>

      {unfiled && <p role="alert" className="-mt-3 text-sm text-blood [overflow-wrap:anywhere]">{describeError(unfiled.error, t)}</p>}

      {/* The page's word in passing, at its foot: there before it has anything to say, as a screen
          reader only hears a change. */}
      <p role="status" className="min-h-5 text-center text-xs text-parchment-dim [overflow-wrap:anywhere]">
        {toast && <span key={toast.at} className="animate-fade">{toast.text}</span>}
      </p>

      {opened && !wide && summary && (
        <LineDetail
          key={`${opened.cut}:${opened.key}`}
          line={opened}
          range={range}
          per={per}
          since={summary.since}
          currency={summary.currency}
          beside={false}
          reread={reads + backs}
          onClose={closeLine}
          onRepriced={() => readAgain()}
          onForgot={forgot}
        />
      )}
      {clearing && <ClearSheet onClose={() => setClearing(false)} onCleared={cleared} />}
    </div>
  );
}
