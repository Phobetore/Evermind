import { LoreEntrySettings } from "@/components/editor/LoreEntrySettings";
import { TagInput } from "@/components/editor/TagInput";
import { WholeTagText } from "@/components/ui/Tag";
import { useT } from "@/i18n/useT";
import { NO_LORE_DRAFT, readLoreDraft, type LoreDraft } from "@/lib/loreEntry";
import { usePlaceholderRoom } from "@/lib/placeholderRoom";
import { newId } from "@/lib/utils";
import type { LoreEntry } from "@/types";
import { BookMarked, ChevronDown, Plus, Trash2 } from "lucide-react";
import { clsx } from "clsx";
import { useCallback, useEffect, useRef, useState } from "react";

/** The lorebook as it will be saved, with the rest of the card. */
export function LorebookSection({
  entries,
  onChange,
  rules,
  draft,
  onDraftChange,
  refused,
}: {
  entries: LoreEntry[];
  onChange: (entries: LoreEntry[]) => void;
  /** The entry being typed below the others, which the form keeps and its save reads. */
  draft: LoreDraft;
  onDraftChange: (draft: LoreDraft) => void;
  /** How many saves the draft has stopped, being half an entry: each one brings it into view. */
  refused: number;
  /** The rules of the card: the title and the settings of an entry are shown on the second only,
   *  the only ones that read them. The first sends back what it was given. */
  rules: 1 | 2;
}) {
  const t = useT();
  // The entries whose settings are open. Not saved: opening is only looking.
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const room = usePlaceholderRoom(t("lorebook.contentPlaceholder"));
  const [error, setError] = useState<string | null>(null);
  const read = readLoreDraft(draft);
  const box = useRef<HTMLDivElement>(null);
  const keysInput = useRef<HTMLInputElement>(null);
  const contentInput = useRef<HTMLTextAreaElement | null>(null);
  const contentRef = useCallback((node: HTMLTextAreaElement | null) => {
    contentInput.current = node;
    return room(node);
  }, [room]);

  // The box of keywords makes a tag and empties itself in two calls, before the page is drawn
  // again: each change builds on the one before it, not on the draft of the last drawing.
  const latest = useRef(draft);
  useEffect(() => {
    latest.current = draft;
  });
  const changeDraft = (changes: Partial<LoreDraft>) => {
    latest.current = { ...latest.current, ...changes };
    onDraftChange(latest.current);
    // What Add entry said of the entry was said of the draft as it was.
    setError(null);
  };

  // Read when a save is stopped, and not as the person types: the focus must not follow the keys.
  const missing = useRef(read.kind === "unfinished" ? read.missing : null);
  useEffect(() => {
    missing.current = read.kind === "unfinished" ? read.missing : null;
  });
  useEffect(() => {
    if (!refused) return;
    box.current?.scrollIntoView({ block: "center" });
    (missing.current === "keys" ? keysInput : contentInput).current?.focus({ preventScroll: true });
  }, [refused]);

  function addEntry() {
    if (read.kind !== "entry") {
      setError(t("lorebook.entryRequiredError"));
      return;
    }
    onChange([...entries, { ...read.entry, id: newId() }]);
    changeDraft(NO_LORE_DRAFT);
    setError(null);
  }

  function clearDraft() {
    changeDraft(NO_LORE_DRAFT);
    setError(null);
    keysInput.current?.focus();
  }

  const toggle = (id: string) =>
    setOpen((was) => {
      const now = new Set(was);
      if (!now.delete(id)) now.add(id);
      return now;
    });

  // Every entry has its "Settings": a screen reader is told whose, by the entry's title, else its
  // first key, else its number.
  const settingsName = (entry: LoreEntry, i: number) => t("lorebook.settingsFor", {
    name: entry.comment.trim() || entry.keys[0] || t("lorebook.entryNumber", { number: i + 1 }),
  });

  const change = (entry: LoreEntry, changes: Partial<LoreEntry>) =>
    onChange(entries.map((e) => (e.id === entry.id ? { ...e, ...changes } : e)));

  return (
    // Its sides and those of the boxes in it in pixels at most: layout, not text, or under very large
    // text a phone would leave the words a third of the screen.
    <div className="rounded-xl border border-arcane-500/30 bg-arcane-glow/30 px-[min(1rem,16px)] py-4">
      <div className="mb-1.5 flex items-center gap-2">
        <BookMarked className="h-4 w-4 text-arcane-300" />
        <span className="font-display text-sm font-semibold text-arcane-300">{t("lorebook.title")}</span>
      </div>
      <p className="mb-3 text-xs leading-relaxed text-mist">
        {t("lorebook.description")}
        {t("lorebook.descriptionUnsavedSuffix")}
      </p>

      <div className="flex flex-col gap-2">
        {entries.map((entry, i) => (
          <div key={entry.id} className="rounded-lg border border-ink-700 bg-ink-900/60 px-[min(0.75rem,12px)] py-3">
            {rules === 2 && (
              <input
                className="field mb-2 px-[min(0.85rem,13.6px)] text-sm placeholder:text-[min(0.875rem,14px)] pointer-coarse:mb-3"
                value={entry.comment}
                onChange={(e) => change(entry, { comment: e.target.value })}
                placeholder={t("lorebook.titlePlaceholder")}
                aria-label={t("lorebook.titleLabel")}
              />
            )}
            {/* Further from the text boxes above and below on a touch screen: the reachable
                area of the delete button is 44px, and must not be over them. Under very large text
                the keywords take the width, and what is done with the entry goes under them. */}
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 pointer-coarse:mb-3">
              <div className="flex min-w-0 flex-[1_1_8rem] flex-wrap gap-1.5">
                {entry.keys.map((k) => (
                  <span
                    key={k}
                    className="max-w-full rounded-xl border border-arcane-500/40 px-[min(0.5rem,8px)] py-0.5 font-mono text-[0.68rem] text-arcane-300"
                  >
                    <WholeTagText tag={k} />
                  </span>
                ))}
              </div>
              <div className="ml-auto flex max-w-full items-center gap-2 pointer-coarse:gap-3">
                <label className="touch-target flex cursor-pointer items-center gap-1.5 text-xs text-mist">
                  <input
                    type="checkbox"
                    checked={entry.enabled}
                    onChange={() => change(entry, { enabled: !entry.enabled })}
                    className="h-3.5 w-3.5 accent-[#8b66b3]"
                  />
                  {t("lorebook.enabledLabel")}
                </label>
                <button
                  type="button"
                  onClick={() => onChange(entries.filter((e) => e.id !== entry.id))}
                  className="touch-target rounded p-1 text-mist-dim hover:bg-blood/15 hover:text-blood"
                  aria-label={t("lorebook.deleteEntryAriaLabel")}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
            <textarea
              className="field min-h-16 text-sm"
              value={entry.content}
              onChange={(e) => change(entry, { content: e.target.value })}
            />
            {rules === 2 && (
              <>
                <button
                  type="button"
                  onClick={() => toggle(entry.id)}
                  aria-expanded={open.has(entry.id)}
                  aria-controls={`lore-settings-${entry.id}`}
                  aria-label={settingsName(entry, i)}
                  className="mt-2 flex items-center gap-1.5 font-display text-xs font-medium pointer-coarse:min-h-11 text-mist transition-colors hover:text-parchment"
                >
                  <ChevronDown className={clsx("h-3.5 w-3.5 transition-transform", open.has(entry.id) && "rotate-180")} />
                  {t("lorebook.settingsButton")}
                </button>
                {open.has(entry.id) && (
                  <LoreEntrySettings
                    entry={entry}
                    id={`lore-settings-${entry.id}`}
                    label={settingsName(entry, i)}
                    onChange={(changes) => change(entry, changes)}
                  />
                )}
              </>
            )}
          </div>
        ))}
        {entries.length === 0 && read.kind === "none" && (
          <p className="text-xs italic text-mist-dim">{t("lorebook.emptyState")}</p>
        )}
      </div>

      <div ref={box} data-lore-draft className="mt-3 flex flex-col gap-2 rounded-lg border border-dashed border-ink-600 px-[min(0.75rem,12px)] py-3">
        <TagInput
          value={draft.keys}
          onChange={(keys) => changeDraft({ keys })}
          typed={draft.typing}
          onTyped={(typing) => changeDraft({ typing })}
          inputRef={keysInput}
          placeholder={t("lorebook.keysPlaceholder")}
        />
        <textarea
          ref={contentRef}
          className="field min-h-16 text-sm"
          value={draft.content}
          onChange={(e) => changeDraft({ content: e.target.value })}
          placeholder={t("lorebook.contentPlaceholder")}
        />
        {/* Under very large text the icon of a button goes above its words, which take the width. */}
        <button type="button" className="btn btn-ghost max-w-full flex-wrap gap-y-1 self-end whitespace-normal !py-1.5 text-xs" onClick={addEntry}>
          <Plus className="h-3.5 w-3.5" /> {t("lorebook.addEntryButton")}
        </button>
        {/* A stopped save says what the entry lacks in its own words: not twice. */}
        {error && !(refused > 0 && read.kind === "unfinished") && <p className="text-xs text-blood">{error}</p>}
        {refused > 0 && read.kind === "unfinished" && (
          <div data-lore-unfinished className="flex flex-col gap-2 rounded-lg border border-blood/40 bg-blood/10 px-[min(0.75rem,12px)] py-2">
            {/* Keyed by the save it answers: each stopped save is said again, once. */}
            <p key={refused} role="alert" className="break-words text-sm text-blood">{t("lorebook.draftUnfinished")}</p>
            <button type="button" className="btn btn-ghost max-w-full flex-wrap gap-y-1 self-start whitespace-normal !py-1.5 text-xs" onClick={clearDraft}>
              <Trash2 className="h-3.5 w-3.5" /> {t("lorebook.clearDraftButton")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
