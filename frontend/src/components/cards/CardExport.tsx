import { data } from "@/data";
import { useT } from "@/i18n/useT";
import { cardFile, type ExportWarning } from "@/lib/cards";
import { describeError } from "@/lib/errors";
import { downloadBlob } from "@/lib/utils";
import type { Character } from "@/types";
import { FileDown, Loader2 } from "lucide-react";
import { useId, useState } from "react";

/** Export on a card's page, as its form exports it: Export opens the two formats. Set in the row of
 *  the page's buttons, which wraps: the formats, and what the export says, each take a line of
 *  their own under it. */
export function CardExport({ character }: { character: Character }) {
  const t = useT();
  const choices = useId();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<"json" | "png" | null>(null);
  // The error, not its sentence: described when drawn, it follows a change of language.
  const [failure, setFailure] = useState<{ error: unknown } | null>(null);
  const [warnings, setWarnings] = useState<ExportWarning[]>([]);

  async function exportAs(format: "json" | "png") {
    setBusy(format);
    setFailure(null);
    setWarnings([]);
    try {
      // The page holds no lorebook, only how many of its entries are on: read whole, as it is now.
      const whole = await data.characters.get(character.id);
      const { blob, filename, warnings: said } = await cardFile(whole, format);
      downloadBlob(blob, filename);
      setWarnings(said);
    } catch (error) {
      // Called from a tap, so a rejection would reach nobody: said here.
      setFailure({ error });
    }
    setBusy(null);
  }

  return (
    <>
      <button
        type="button"
        className="btn btn-ghost max-w-full flex-wrap whitespace-normal"
        aria-expanded={open}
        aria-controls={choices}
        onClick={() => setOpen(!open)}
      >
        <FileDown className="h-4 w-4 shrink-0" /> {t("characters.detail.export")}
      </button>
      <div id={choices} hidden={!open} className="w-full">
        <div className="flex flex-wrap gap-2">
          {(["json", "png"] as const).map((format) => (
            <button
              key={format}
              type="button"
              className="btn btn-ghost"
              disabled={busy !== null}
              onClick={() => exportAs(format)}
            >
              {busy === format ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileDown className="h-4 w-4" />}
              {format.toUpperCase()}
            </button>
          ))}
        </div>
      </div>
      {failure && (
        <p role="alert" className="w-full rounded-lg border border-blood/40 bg-blood/10 px-4 py-2.5 text-sm text-blood">
          {`${t("characters.form.exportError")} ${describeError(failure.error, t)}`}
        </p>
      )}
      {warnings.map((warning) => (
        <p
          key={warning}
          role="status"
          className="w-full rounded-lg border border-ember-600/40 bg-ember-glow px-4 py-2.5 text-sm text-ember-300"
        >
          {t(`cards.exportWarning.${warning}`)}
        </p>
      ))}
    </>
  );
}
