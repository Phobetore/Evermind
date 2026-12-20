import { DataError, type ImportCounts, type ImportPreview } from "@/data";
import { BUILT_IN } from "@/engine";
import { useI18n, type Translate } from "@/i18n/I18nProvider";
import { importFailure } from "@/lib/importWords";
import {
  answerRestore, sendRestore, showOther, stopRestore, useRestore, watchRestore, type Restore, type RestoreSource,
} from "@/lib/restore";
import { dayMonth, isolated } from "@/lib/utils";
import { clsx } from "clsx";
import { Fragment, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { BUTTON, Shortfalls, TransferAlert, TransferPanel, useTransfer, type Figures, type Shortfall } from "./Transfer";

/** The names the built-in ways take when they come changed, as ways of the person's own. */
export const waysFromAnna = (t: Translate): Record<string, string> =>
  Object.fromEntries(Object.keys(BUILT_IN).map((id) => [id, `${t(`ways.names.${id}`)} (Anna)`]));

/** What the person has in the browser edition, brought in from the files it made. What it shows is the
 *  page's, then the server's (lib/restore.ts): it goes on with Settings left, and is found again on coming
 *  back. `onDone`: once something came, for what is read already of what may have changed. */
export function ImportSection({ restore, onDone }: { restore: RestoreSource; onDone: () => void }) {
  const { t, locale } = useI18n();
  const state = useRestore();
  const { next, panel } = useTransfer(state.step);
  const files = useRef<HTMLInputElement>(null);
  const last = useLastImport(restore, state.step === "start");

  useEffect(() => watchRestore(restore), [restore]);
  const done = state.step === "done";
  useEffect(() => {
    if (done) onDone();
  }, [done, onDone]);

  const waiting = "waiting" in state && state.waiting;
  const unheard = "unheard" in state && state.unheard && !waiting;
  const nothing = state.step === "ready" && isNothing(state.preview);
  const at = state.step === "sending" || state.step === "checking" ? state.at : null;
  // All of it gone, or read, with only the end to wait for; and its writing, which tells no figure.
  const full = at !== null ? at.done >= at.total : state.step === "writing";

  const told: Record<Restore["step"], string> = {
    start: "",
    failed: "",
    finding: t("common.loading"),
    sending: t(state.step === "sending" && state.behind ? "settings.import.behind" : "settings.import.sending"),
    checking: t("settings.import.checking"),
    ready: t(nothing ? "settings.import.nothing" : "settings.import.ready"),
    writing: t("settings.import.writing"),
    done: t("settings.import.done"),
    cancelled: t("settings.import.cancelled"),
    gone: t("settings.import.gone"),
  };

  const choose = (
    <button ref={done ? undefined : next} type="button" className={clsx(BUTTON, done ? "btn-ghost" : "btn-primary mt-4")} onClick={() => files.current?.click()}>
      {t(done ? "settings.import.another" : "settings.import.choose")}
    </button>
  );
  const stop = (
    <button ref={next} type="button" {...answerable(state, "btn-ghost mt-4")} onClick={() => stopRestore(restore)}>
      {t("settings.import.stop")}
    </button>
  );

  return (
    <TransferPanel
      name="import"
      title={t("settings.import.title")}
      {...panel}
      told={waiting ? t("settings.import.unanswered") : told[state.step]}
      bar={at || state.step === "sending" || (state.step === "writing" && !waiting)
        ? { figures: at && !full ? percent(at, locale) : null, full, still: waiting } : undefined}
    >
      <input
        ref={files}
        type="file"
        multiple
        className="hidden"
        onChange={(event) => {
          sendRestore(restore, [...(event.target.files ?? [])], waysFromAnna(t));
          event.target.value = "";
        }}
      />

      {state.step === "start" && (
        <>
          <p>{t("settings.import.what")}</p>
          <p className="mt-3">{t("settings.import.prepare", { page: t("nav.settings"), section: t("settings.export.title") })}</p>
          {choose}
          {last && <p className="mt-3 text-mist-dim">{t("settings.import.last", { date: dayMonth(last, locale) })}</p>}
        </>
      )}

      {state.step === "sending" && (
        <>
          <p className="mt-3">{t("settings.import.keepOpen")}</p>
          {stop}
        </>
      )}

      {state.step === "checking" && (
        <>
          {!waiting && <p className="mt-3">{t("settings.import.meanwhile")}</p>}
          {stop}
        </>
      )}

      {state.step === "ready" && (nothing ? (
        <button ref={next} type="button" {...answerable(state, "btn-primary mt-4")} onClick={() => void answerRestore(restore, false, { quiet: true })}>
          {t("common.close")}
        </button>
      ) : (
        <>
          <Preview preview={state.preview} />
          <div className="mt-4 flex flex-wrap gap-2">
            <button ref={next} type="button" {...answerable(state, "btn-primary")} onClick={() => void answerRestore(restore, true)}>
              {t("settings.import.confirm")}
            </button>
            <button type="button" {...answerable(state, "btn-ghost")} onClick={() => stopRestore(restore)}>
              {t("settings.import.decline")}
            </button>
          </div>
        </>
      ))}

      {unheard && <TransferAlert className="mt-3"><p>{t("settings.import.unheard")}</p></TransferAlert>}

      {state.step === "writing" && !waiting && <p className="mt-3">{t("settings.import.slower")}</p>}

      {state.step === "done" && (
        <>
          <Counted counts={state.done.counts} sentence="settings.import.came" />
          <div className="mt-4 flex flex-wrap gap-2">
            <Link ref={next} to="/chat" className={clsx(BUTTON, "btn-primary text-center")}>{t("settings.import.see")}</Link>
            {choose}
          </div>
        </>
      )}

      {(state.step === "cancelled" || state.step === "gone") && choose}

      {state.step === "failed" && <Failed error={state.error} names={state.names} choose={choose} next={next} />}
    </TransferPanel>
  );
}

/** A button that gives an answer to the import. While one is on its way it stays there, for the focus it
 *  has, and says that it is not heard. */
const answerable = (state: Restore, look: string) => ({
  "aria-disabled": "answering" in state && state.answering,
  className: clsx(BUTTON, look, "aria-disabled:cursor-not-allowed aria-disabled:opacity-45"),
});

/** A share, never all of it before it is. */
function percent({ done, total }: { done: number; total: number }, locale: string): Figures {
  const share = Math.floor((100 * done) / total);
  return { done: share, total: 100, text: new Intl.NumberFormat(locale, { style: "percent" }).format(share / 100) };
}

/** The day of the last import that was done, "" when there is none or while it is not known. */
function useLastImport(restore: RestoreSource, asked: boolean): string {
  const [last, setLast] = useState("");
  useEffect(() => {
    if (!asked) return;
    const leaving = new AbortController();
    restore.done({ signal: leaving.signal }).then(([one]) => setLast(one?.imported_at ?? ""), () => {});
    return () => leaving.abort();
  }, [restore, asked]);
  return last;
}

function Failed({ error, names, choose, next }: {
  error: unknown; names: readonly string[]; choose: React.ReactNode; next: (node: HTMLElement | null) => void;
}) {
  const { t, locale } = useI18n();
  const kind = error instanceof DataError ? error.kind : undefined;
  const other = kind === "import_running" && !!(error as DataError).id;
  return (
    <>
      <TransferAlert>
        <p>{importFailure(error, t, locale, names)}</p>
        {/* Nothing can say it of one that could not be looked for, and there is another import in the way. */}
        {kind !== "import_unsure" && kind !== "import_running" && <p>{t("settings.import.untouched")}</p>}
      </TransferAlert>
      {other ? (
        <button ref={next} type="button" className={clsx(BUTTON, "btn-primary mt-4")} onClick={showOther}>{t("settings.import.show")}</button>
      ) : choose}
    </>
  );
}

const KINDS = ["characters", "personas", "conversations", "ways"] as const;

/** Nothing comes, not even a setting. */
const isNothing = (preview: ImportPreview) =>
  KINDS.every((kind) => !preview[kind].new && !preview[kind].copies) && !Object.keys(preview.settings_taken).length;

/** Things in a sentence: "3 personnages, 2 personas et 18 conversations". */
const listed = (locale: string) => new Intl.ListFormat(locale, { type: "conjunction" });

const FIXED = "\u00a0";

/** How many there are of each kind, and nothing of those there are none of. */
function Counted({ counts, sentence, comes = true }: { counts: Partial<ImportCounts>; sentence: string; comes?: boolean }) {
  const { t, locale } = useI18n();
  const what = Object.entries(counts).filter(([, count]) => count > 0).map(([kind, count]) => t(`settings.import.count.${kind}`, { count }));
  if (!what.length) return null;
  // A number goes to the next line with what it counts, and with the mark that follows: a fixed space
  // alone would run out of a small screen at the largest text.
  const pieces = t(sentence, { what: listed(locale).format(what.map((one) => one.replace(/ /g, FIXED))) }).split(" ");
  return (
    <p className={clsx("mt-2", comes && "text-parchment-dim")}>
      {pieces.map((piece, index) => (
        <Fragment key={index}>
          {piece.includes(FIXED) ? <span className="inline-block">{piece.replaceAll(FIXED, " ")}</span> : piece}{" "}
        </Fragment>
      ))}
    </p>
  );
}

/** What comes, what does not, and what the person would not expect. */
function Preview({ preview }: { preview: ImportPreview }) {
  const { t, locale } = useI18n();
  const of = (fate: "new" | "same" | "copies") => Object.fromEntries(KINDS.map((kind) => [kind, preview[kind][fate]]));
  const { incomplete, played_as, settings_kept, settings_taken, images_missing } = preview;
  // Those a person may be told of, by name: a server newer than this page may name others.
  const kept = (["global_instructions", "auto_memory", "default_play_style", "default_persona", "built_in_ways"] as const)
    .filter((name) => settings_kept[name]).map((name) => t(`settings.import.setting.${name}`, { count: settings_kept[name]! }));
  const taken = (["global_instructions", "default_persona"] as const).filter((name) => settings_taken[name]);

  const missing: Shortfall[] = [];
  // In the words the export said it in.
  for (const [key, { count, named }] of [["incompleteConversations", incomplete.conversations], ["incompleteCharacters", incomplete.characters]] as const) {
    if (count) missing.push({ told: t(`settings.export.${key}`, { count }), names: named, others: count - named.length });
  }
  if (images_missing) missing.push({ told: t("settings.import.missingImages", { count: images_missing }) });

  return (
    <>
      <Counted counts={of("new")} sentence="settings.import.new" />
      <Counted counts={of("copies")} sentence="settings.import.copies" />
      <Counted counts={{ messages: preview.messages, facts: preview.facts, images: preview.images }} sentence="settings.import.with" />
      <Counted counts={of("same")} sentence="settings.import.same" comes={false} />
      {missing.length > 0 && <Shortfalls told={missing} />}
      {played_as && (
        <p className="mt-3">
          {t("settings.import.playedAs", { count: played_as.conversations, persona: isolated(played_as.persona || t("chatList.untitled")) })}
        </p>
      )}
      {taken.map((name) => <p key={name} className="mt-3">{t(`settings.import.taken.${name}`)}</p>)}
      {kept.length > 0 && <p className="mt-3">{t("settings.import.kept", { what: listed(locale).format(kept) })}</p>}
    </>
  );
}
