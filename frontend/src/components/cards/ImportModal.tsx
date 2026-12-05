import { Modal } from "@/components/ui/Modal";
import { useI18n } from "@/i18n/I18nProvider";
import { installCard, readCardFile, type ReadCard } from "@/lib/cards";
import { data } from "@/data";
import { describeError, isUnanswered } from "@/lib/errors";
import { dayMonth, isolated } from "@/lib/utils";
import type { Character } from "@/types";
import { Check, Copy, FileUp, Loader2, X } from "lucide-react";
import { useRef, useState } from "react";
import { Link } from "react-router";
import { ImportReport } from "./ImportReport";

/** A card read from a file of the same text, already here. */
type Found = Pick<Character, "id" | "name" | "created_at">;

interface Result {
  /** The row's own: a choice answered late finds its row, never one of a later drop. */
  id: number;
  name: string;
  error?: string;
  /** What a file that went in made, and what was read of it. */
  character?: Character;
  read?: ReadCard;
  /** A file whose card is here already: it waits for the person to choose, with what was read of
   *  it and the characters there were, for its copy. */
  already?: { found: Found; read: ReadCard; portrait: File | null; known?: Set<string> };
  copying?: boolean;
}

/** The oldest card read from a file of this same text. None when the source cannot tell, or cannot
 *  be asked now: the file is then imported as any other. */
async function alreadyHere(read: ReadCard): Promise<Found | null> {
  if (!data.characters.sameCard) return null;
  const found = await data.characters.sameCard(read.original.text).catch(() => []);
  return found[0] ?? null;
}

/** Says what Evermind takes before asking for a file, which comes by drop or by click. */
export function ImportModal({
  onClose,
  onImported,
}: {
  onClose: () => void;
  onImported: () => void;
}) {
  const { t, locale } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);
  const rows = useRef(0);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Result[]>([]);

  /** Why a file did not go in, said in its row. */
  const failed = (e: unknown) => {
    const said = describeError(e, t, t("home.importError"));
    // The card may have gone in all the same: dropping the file again would make a second.
    return isUnanswered(e) ? `${said} ${t("home.importModal.maybeMade")}` : said;
  };
  const replace = (row: Result) => setResults((all) => all.map((other) => (other.id === row.id ? row : other)));

  async function importFiles(files: File[]) {
    if (!files.length || busy) return;
    setBusy(true);
    setResults([]);
    let made = false;
    // The characters there are, once for the batch: a creation whose answer is lost on a slow road
    // is found among the new ones rather than made twice. Without them, an import still goes.
    const known = await data.characters.tiles().then((list) => new Set(list.map((c) => c.id)), () => undefined);
    // One at a time: a failure part way through should not cost the ones that already worked.
    for (const file of files) {
      const id = ++rows.current;
      let row: Result;
      try {
        const { read, portrait } = await readCardFile(file);
        // Asked before anything is made: a card already here waits for a choice, the others go on.
        const found = await alreadyHere(read);
        if (found) {
          row = { id, name: file.name, already: { found, read, portrait, known } };
        } else {
          const character = await installCard(read, portrait, known);
          known?.add(character.id);
          made = true;
          row = { id, name: file.name, character, read };
        }
      } catch (e) {
        row = { id, name: file.name, error: failed(e) };
      }
      // Added to the rows as they are now: a choice made meanwhile on an earlier row stays.
      setResults((all) => [...all, row]);
    }
    setBusy(false);
    if (made) onImported();
  }

  /** The card of a file already here, made all the same, as the person asked. */
  async function importCopy(row: Result) {
    const { read, portrait, known } = row.already!;
    replace({ ...row, copying: true });
    try {
      const character = await installCard(read, portrait, known);
      known?.add(character.id);
      replace({ id: row.id, name: row.name, character, read });
      onImported();
    } catch (e) {
      replace({ id: row.id, name: row.name, error: failed(e) });
    }
  }

  return (
    <Modal title={t("home.importModal.title")} onClose={onClose}>
      <p className="text-sm leading-relaxed text-mist">
        {t("home.importModal.intro")}
      </p>

      <ul className="mt-3 flex list-disc flex-col gap-1.5 pl-5 text-sm leading-relaxed text-mist marker:text-ember-600/70">
        <li>{t("home.importModal.acceptsPng")}</li>
        <li>{t("home.importModal.acceptsJson")}</li>
        <li>{t("home.importModal.acceptsLorebook")}</li>
      </ul>

      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          importFiles([...e.dataTransfer.files]);
        }}
        disabled={busy}
        className={[
          "mt-4 flex w-full flex-col items-center gap-2 rounded-2xl border border-dashed",
          "px-6 py-8 text-center transition-colors",
          dragging
            ? "border-ember-500 bg-ember-glow text-parchment"
            : "border-ink-600 text-mist hover:border-ember-600/60 hover:text-parchment",
        ].join(" ")}
      >
        {busy ? (
          <Loader2 className="h-6 w-6 animate-spin" />
        ) : (
          <FileUp className="h-6 w-6" />
        )}
        <span className="text-sm font-semibold">{t("home.importModal.dropTitle")}</span>
        <span className="text-xs text-mist-dim">{t("home.importModal.dropHint")}</span>
      </button>

      <input
        ref={inputRef}
        type="file"
        accept=".json,.png,application/json,image/png"
        multiple
        className="hidden"
        onChange={(e) => {
          importFiles([...(e.target.files ?? [])]);
          e.target.value = "";
        }}
      />

      {results.length > 0 && (
        <ul className="mt-4 flex flex-col gap-2">
          {results.map((r) => (
            <li key={r.id} className="flex items-start gap-2 text-sm">
              {r.error ? (
                <X className="mt-0.5 h-4 w-4 shrink-0 text-blood" />
              ) : r.already ? (
                <Copy className="mt-0.5 h-4 w-4 shrink-0 text-ember-400" />
              ) : (
                <Check className="mt-0.5 h-4 w-4 shrink-0 text-moss" />
              )}
              <div className="min-w-0 flex-1">
                <span className="break-all text-parchment-dim">{r.name}</span>
                {/* Said aloud as its row appears, not only shown. */}
                {r.error && <span role="alert" className="block text-blood">{r.error}</span>}
                {r.already && (
                  <div className="mt-1 flex flex-col gap-2">
                    <p role="status" className="break-words text-parchment">
                      {t("home.importModal.already", {
                        name: isolated(r.already.found.name),
                        date: dayMonth(r.already.found.created_at, locale),
                      })}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Link
                        to={`/characters/${r.already.found.id}`}
                        className="btn btn-ghost max-w-full whitespace-normal !px-3 !py-1.5 text-xs"
                      >
                        {t("home.importModal.openMine")}
                      </Link>
                      <button
                        type="button"
                        className="btn btn-ghost max-w-full whitespace-normal !px-3 !py-1.5 text-xs"
                        disabled={r.copying}
                        onClick={() => importCopy(r)}
                      >
                        {r.copying && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                        {t("home.importModal.copyAnyway")}
                      </button>
                    </div>
                  </div>
                )}
                {r.character && r.read && (
                  <ImportReport
                    character={r.character}
                    read={r.read}
                    // Found by the character, not by the row's place: a batch dropped while a save is
                    // in flight must not receive the answer of the old one. The home list is
                    // refreshed too, so a kind or tagline saved here shows behind the window.
                    onSaved={(saved) => {
                      setResults((all) =>
                        all.map((other) =>
                          other.character?.id === saved.id ? { ...other, character: saved } : other,
                        ),
                      );
                      onImported();
                    }}
                  />
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      <p className="mt-4 text-xs leading-relaxed text-mist-dim">
        {t("home.importModal.sizeNote")}
      </p>
    </Modal>
  );
}
