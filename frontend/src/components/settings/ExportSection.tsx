import { useConfirm } from "@/components/ui/Confirm";
import { Folded } from "@/components/ui/Folded";
import type { ExportReport } from "@/data";
import { useI18n } from "@/i18n/I18nProvider";
import { useT } from "@/i18n/useT";
import {
  DOUBLE_TAP_MS, downloadPart, dropBackup, prepareBackup, stopBackup, useBackup, wouldLose, type Backup,
  type BackupSource,
} from "@/lib/backup";
import { describeError } from "@/lib/errors";
import { clockTime, fileSize, nothingFocused } from "@/lib/utils";
import { clsx } from "clsx";
import { Check, FileDown } from "lucide-react";
import { useId, useLayoutEffect, useRef } from "react";

/** At the largest text the icon goes above, and the words keep whole. */
const BUTTON = "btn max-w-full flex-wrap whitespace-normal break-words hyphens-auto !px-[min(1.1rem,17.6px)]";

/** Everything the person has here, made into files for an Evermind of their own. What it shows is the
 *  page's (lib/backup.ts): the export goes on with Settings left, and is found again on coming back. */
export function ExportSection({ backup }: { backup: BackupSource }) {
  const t = useT();
  const { locale } = useI18n();
  const confirm = useConfirm();
  const state = useBackup();
  const title = useId();
  const said = useId();

  // The control of each step goes with it, and the focus it had goes to the one that takes its place:
  // a keyboard or a screen reader would be thrown back to the top of the page. Without scrolling to it:
  // the person may be reading elsewhere in Settings by then.
  const next = useRef<HTMLButtonElement>(null);
  const holding = useRef(false);
  const shown = useRef(state.step);
  const since = useRef(-Infinity);
  useLayoutEffect(() => {
    if (shown.current === state.step) return;
    shown.current = state.step;
    since.current = performance.now();
    if (holding.current && nothingFocused()) next.current?.focus({ preventScroll: true });
  }, [state.step]);

  /** Asks first while a part was never asked for: the wait for it may have been long. */
  async function without(ready: Extract<Backup, { step: "ready" }>, action: string, act: () => void) {
    if (wouldLose(ready)) {
      if (!await confirm(t("settings.export.lost", { count: ready.files.parts.length }), { action, danger: true })) return;
      // The box gives the focus back to the button that opened it, unheard here, and that button goes.
      holding.current = true;
    }
    act();
  }

  const at = state.step === "reading" ? state.at : null;
  const written = at !== null && at.done >= at.total;
  // Only while it reads: once all is read, what is left has no figure.
  const figures = at && !written ? { done: at.done, total: at.total } : null;
  const files = state.step === "ready" ? state.files : null;
  const parts = files?.parts ?? [];
  const missing = files ? shortfalls(files) : [];
  const told = {
    start: "",
    failed: "",
    reading: t(at?.waiting ? "settings.export.waiting" : written ? "settings.export.writing" : "settings.export.reading"),
    ready: t("settings.export.ready", { count: parts.length, size: fileSize(parts[0]?.bytes ?? 0, locale) })
      + (missing.length ? ` ${t("settings.export.partial")}` : ""),
  }[state.step];

  return (
    <section
      data-export
      className="mt-10"
      aria-labelledby={title}
      onFocus={() => (holding.current = true)}
      // A window that goes behind another takes the focus from what had it, and it is not given elsewhere.
      onBlur={() => (holding.current = !document.hasFocus())}
    >
      <h2 id={title} className="ui-label mb-2 break-words hyphens-auto">{t("settings.export.title")}</h2>
      <div
        className="panel px-[min(1.25rem,20px)] py-4 text-sm leading-relaxed text-mist"
        // Each control comes up about where the one before it was: the second press of a double tap would
        // stop what the first started. Enter held down would press each in its turn.
        onClickCapture={(event) => event.timeStamp - since.current < DOUBLE_TAP_MS && event.stopPropagation()}
        onKeyDownCapture={(event) => event.repeat && event.key === "Enter" && event.preventDefault()}
      >
        <div className="flex flex-wrap items-baseline justify-between gap-x-4">
          {/* There at every step, as a screen reader only hears a change, and never with the figures: the
              bar holds those, and this would read each of them out. */}
          <p id={said} role="status" className="min-w-0 text-base text-parchment">{told}</p>
          {figures && <span aria-hidden="true" className="tabular-nums">{t("settings.export.progress", figures)}</span>}
        </div>

        {(state.step === "start" || state.step === "failed") && (
          <>
            <p>{t("settings.export.what")}</p>
            {state.step === "failed" && (
              <p role="alert" className="mt-3 rounded-lg border border-blood/40 bg-blood/10 px-4 py-2.5 text-blood [overflow-wrap:anywhere]">
                {describeError(state.error, t, t("settings.export.failed"))}
              </p>
            )}
            <button ref={next} type="button" className={clsx(BUTTON, "btn-primary mt-4")} onClick={() => prepareBackup(backup)}>
              {t("settings.export.prepare")}
            </button>
          </>
        )}

        {state.step === "reading" && (
          <>
            <div
              role="progressbar"
              aria-labelledby={said}
              aria-valuemin={figures ? 0 : undefined}
              aria-valuemax={figures?.total}
              aria-valuenow={figures?.done}
              aria-valuetext={figures ? t("settings.export.progress", figures) : undefined}
              className={clsx("mt-2 h-2 overflow-hidden rounded-full bg-ink-700", !figures && "animate-pulse-soft")}
            >
              <div
                className="h-full rounded-full bg-ember-500 transition-[width] duration-300"
                style={{ width: written ? "100%" : `${figures ? Math.round((100 * figures.done) / figures.total) : 0}%` }}
              />
            </div>
            <p className="mt-3">{t("settings.export.meanwhile")}</p>
            <button ref={next} type="button" className={clsx(BUTTON, "btn-ghost mt-4")} onClick={stopBackup}>
              {t("settings.export.stop")}
            </button>
          </>
        )}

        {state.step === "ready" && (
          <>
            <ul className="mt-3 flex flex-wrap gap-2">
              {parts.map(({ bytes, filename }, index) => {
                const asked = state.asked.includes(index);
                const name = parts.length === 1
                  ? t("settings.export.download")
                  : t("settings.export.part", { index: index + 1, count: parts.length, size: fileSize(bytes, locale) });
                return (
                  <li key={filename} className="max-w-full">
                    <button
                      ref={index === 0 ? next : undefined}
                      type="button"
                      className={clsx(BUTTON, asked ? "btn-ghost" : "btn-primary")}
                      // The tick, for the ear.
                      aria-label={asked ? `${name}, ${t("settings.export.asked")}` : undefined}
                      onClick={() => downloadPart(index)}
                    >
                      {asked ? <Check className="h-4 w-4 shrink-0 text-moss" /> : <FileDown className="h-4 w-4 shrink-0" />}
                      {name}
                    </button>
                  </li>
                );
              })}
            </ul>
            {missing.length > 0 && <Shortfalls told={missing} />}
            <p className="mt-3">{t("settings.export.since", { count: parts.length, time: clockTime(state.since, locale) })}</p>
            <p className="mt-3">
              {t("settings.export.home", { count: parts.length, page: t("nav.settings"), section: t("settings.import.title") })}
            </p>
            <div className="mt-4 border-t border-ink-700 pt-3">
              <p className="text-mist-dim">{t("settings.export.kept", { count: parts.length })}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  type="button"
                  className={clsx(BUTTON, "btn-ghost")}
                  onClick={() => void without(state, t("settings.export.again"), () => prepareBackup(backup))}
                >
                  {t("settings.export.again")}
                </button>
                <button
                  type="button"
                  className={clsx(BUTTON, "btn-ghost")}
                  onClick={() => void without(state, t("settings.export.drop"), dropBackup)}
                >
                  {t("settings.export.drop")}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </section>
  );
}

/** What of a line of the export its person recognises it by. `name`: "" for a conversation without a
 *  title. */
type Named = { id: string; name: string; character?: string };
type Shortfall = [key: string, count: number, names?: Named[]];

/** What the files do not hold whole, when there is anything to say: first what is not in them. */
function shortfalls({ unread, incomplete, writing, images_missing }: ExportReport): Shortfall[] {
  const named = (conversations: ExportReport["writing"]): Named[] =>
    conversations.map(({ id, title, character }) => ({ id, name: title, character }));
  const told: Shortfall[] = [
    ["unreadConversations", unread.conversations.length, named(unread.conversations)],
    // Told by how many alone: their names are part of what could not be read.
    ["unreadCharacters", unread.characters.length],
    ["unreadPersonas", unread.personas.length],
    ["incompleteConversations", incomplete.conversations.length, named(incomplete.conversations)],
    ["incompleteCharacters", incomplete.characters.length, incomplete.characters.filter(({ name }) => name)],
    ["unfinished", writing.length, named(writing)],
    ["unreadPictures", images_missing],
  ];
  return told.filter(([, count]) => count > 0);
}

function Shortfalls({ told }: { told: Shortfall[] }) {
  const t = useT();
  return (
    <div data-shortfall className="mt-4 space-y-3 rounded-lg border border-ember-600/40 bg-ink-950 px-[min(1rem,16px)] py-3 text-parchment-dim">
      {told.map(([key, count, names]) => (
        <div key={key}>
          <p className="text-ember-300">{t(`settings.export.${key}`, { count })}</p>
          {!!names?.length && (names.length > 3 ? <Folded><Names names={names} /></Folded> : <Names names={names} />)}
        </div>
      ))}
    </div>
  );
}

function Names({ names }: { names: Named[] }) {
  const t = useT();
  return (
    <ul className="mt-1 list-disc pl-[min(1.25rem,20px)] [overflow-wrap:anywhere]">
      {names.map(({ id, name, character }) => (
        <li key={id}>
          <bdi>{name || t("chatList.untitled")}</bdi>
          {character && <span className="text-mist"> ·{"\u00a0"}<bdi>{character}</bdi></span>}
        </li>
      ))}
    </ul>
  );
}
