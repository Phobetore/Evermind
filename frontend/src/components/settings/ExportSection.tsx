import { useConfirm } from "@/components/ui/Confirm";
import { data, type ExportReport } from "@/data";
import { useI18n } from "@/i18n/I18nProvider";
import type { Translate } from "@/i18n/I18nProvider";
import { useT } from "@/i18n/useT";
import {
  downloadPart, dropBackup, prepareBackup, whatIsAsked, stopBackup, useBackup, type Backup, type BackupSource,
} from "@/lib/backup";
import { describeError } from "@/lib/errors";
import { spendingShown } from "@/lib/spending";
import { clockTime, fileSize } from "@/lib/utils";
import { clsx } from "clsx";
import { Check, FileDown } from "lucide-react";
import { BUTTON, Shortfalls, TransferAlert, TransferPanel, useTransfer, type Named, type Shortfall } from "./Transfer";

/** Everything the person has here, made into files for an Evermind of their own. What it shows is the
 *  page's (lib/backup.ts): the export goes on with Settings left, and is found again on coming back. */
export function ExportSection({ backup }: { backup: BackupSource }) {
  const t = useT();
  const { locale } = useI18n();
  const confirm = useConfirm();
  const state = useBackup();
  const { next, keepFocus, panel } = useTransfer(state.step);

  /** Does it once the person agreed to have the files no more. */
  async function without(ready: Extract<Backup, { step: "ready" }>, action: "again" | "drop", act: () => void) {
    const { question, details } = whatIsAsked(ready, action, t);
    const yes = await confirm(question, { action: t(`settings.export.${action}`), danger: true, details: <p>{details}</p> });
    if (!yes) return;
    keepFocus();
    act();
  }

  const at = state.step === "reading" ? state.at : null;
  const counted = at !== null && at.stage !== "listing";
  const written = counted && at.done >= at.total;
  // Only while it reads: before, nothing is counted, and once all is read, what is left has no figure.
  const figures = counted && !written
    ? { done: at.done, total: at.total, text: t("settings.export.progress", { done: at.done, total: at.total }) } : null;
  const files = state.step === "ready" ? state.files : null;
  const parts = files?.parts ?? [];
  const missing = files ? shortfalls(files, t, locale) : [];
  const told = {
    start: "",
    failed: "",
    reading: t(at?.waiting ? "settings.export.waiting" : written ? "settings.export.writing" : "settings.export.reading"),
    ready: t("settings.export.ready", { count: parts.length, size: fileSize(parts[0]?.bytes ?? 0, locale) })
      + (missing.length ? ` ${t("settings.export.partial")}` : ""),
  }[state.step];

  return (
    <TransferPanel
      name="export"
      title={t("settings.export.title")}
      {...panel}
      told={told}
      bar={state.step === "reading" ? { figures, full: written } : undefined}
    >
      {(state.step === "start" || state.step === "failed") && (
        <>
          <p>{t("settings.export.what")}</p>
          {/* What Spending counted is this edition's alone, and goes nowhere with the file. */}
          {spendingShown(data) && (
            <p className="mt-3">{t("settings.export.spending", { page: t("spending.title"), button: t("spending.export") })}</p>
          )}
          {state.step === "failed" && (
            <TransferAlert className="mt-3"><p>{describeError(state.error, t, t("settings.export.failed"))}</p></TransferAlert>
          )}
          <button ref={next} type="button" className={clsx(BUTTON, "btn-primary mt-4")} onClick={() => prepareBackup(backup)}>
            {t("settings.export.prepare")}
          </button>
        </>
      )}

      {state.step === "reading" && (
        <>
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
                onClick={() => void without(state, "again", () => prepareBackup(backup))}
              >
                {t("settings.export.again")}
              </button>
              <button
                type="button"
                className={clsx(BUTTON, "btn-ghost")}
                onClick={() => void without(state, "drop", dropBackup)}
              >
                {t("settings.export.drop")}
              </button>
            </div>
          </div>
        </>
      )}
    </TransferPanel>
  );
}

/** What the files do not hold whole, when there is anything to say: first what is not in them. Its names in
 *  the order a person looks for one, where the storage has them in none. */
function shortfalls({ unread, too_large, incomplete, writing, images_missing }: ExportReport, t: Translate, locale: string): Shortfall[] {
  const { compare } = new Intl.Collator(locale, { numeric: true });
  const read = ({ name }: Named) => name || t("chatList.untitled");
  const ordered = (names: Named[]) =>
    [...names].sort((a, b) => compare(read(a), read(b)) || compare(a.character ?? "", b.character ?? ""));
  const named = (conversations: ExportReport["writing"]): Named[] =>
    conversations.map(({ title, character }) => ({ name: title, character }));
  const told: [key: string, count: number, names?: Named[]][] = [
    ["tooLargeCharacters", too_large.characters.length, too_large.characters],
    ["withTheirCharacter", too_large.with_character.length, named(too_large.with_character)],
    ["tooLargeConversations", too_large.conversations.length, named(too_large.conversations)],
    ["unreadConversations", unread.conversations.length, named(unread.conversations)],
    // Told by how many alone: their names are part of what could not be read.
    ["unreadCharacters", unread.characters.length],
    ["unreadPersonas", unread.personas.length],
    ["incompleteConversations", incomplete.conversations.length, named(incomplete.conversations)],
    ["incompleteCharacters", incomplete.characters.length, incomplete.characters.filter(({ name }) => name)],
    ["unfinished", writing.length, named(writing)],
    ["unreadPictures", images_missing],
  ];
  return told.filter(([, count]) => count > 0)
    .map(([key, count, names]) => ({ told: t(`settings.export.${key}`, { count }), names: names && ordered(names) }));
}
