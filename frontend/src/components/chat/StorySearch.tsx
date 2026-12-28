import { CLEAR_OF_IT, ClearSearch } from "@/components/ui/ClearSearch";
import { fold } from "@/engine";
import { useT } from "@/i18n/useT";
import type { Message } from "@/types";
import { clsx } from "clsx";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { useCallback, useMemo, useState } from "react";

/** A search in the story the page holds: its messages in the version shown, read folded as the cards
 *  are, so that "eloise" finds "Éloïse". Says which find of how many is shown, and goes to the one
 *  before or after, round from the last to the first; each find is handed to `onFind`, the first as
 *  the words are typed. Escape or its X closes it. `square` is the header's button. */
export function StorySearch({ messages, square, onFind, onClose }: {
  /** In the story's order. */
  messages: readonly Message[];
  square: string;
  onFind: (message: Message) => void;
  onClose: () => void;
}) {
  const t = useT();
  const button = `${square} disabled:opacity-40 disabled:hover:bg-transparent`;
  const [typed, setTyped] = useState("");
  const [at, setAt] = useState(0);
  // Folded once for each list of messages, not at each letter.
  const folded = useMemo(() => messages.map((message) => fold(message.content)), [messages]);
  const findsOf = useCallback((words: string) => {
    const sought = fold(words).trim();
    return sought ? messages.filter((_, i) => folded[i].includes(sought)) : [];
  }, [messages, folded]);
  const finds = useMemo(() => findsOf(typed), [findsOf, typed]);
  // A message gone meanwhile leaves the last find.
  const shown = Math.min(at, Math.max(0, finds.length - 1));

  function go(index: number, among: readonly Message[]) {
    if (!among.length) return;
    const next = (index + among.length) % among.length;
    setAt(next);
    onFind(among[next]);
  }

  function search(words: string) {
    setTyped(words);
    go(0, findsOf(words));
  }

  return (
    <div
      role="search"
      className="border-b border-ink-700 bg-ink-900 px-[16px] py-2 @max-[480px]/column:px-[12px] @max-[320px]/column:px-[8px]"
      onKeyDown={(e) => {
        // Not the field's own Escape, which would only empty it.
        if (e.key !== "Escape") return;
        e.preventDefault();
        onClose();
      }}
    >
      <div className="mx-auto flex max-w-3xl items-center gap-[4px]">
        <div className="relative min-w-0 flex-1">
          <input
            type="search"
            autoFocus
            className={clsx("field !py-1.5 text-sm", typed && CLEAR_OF_IT)}
            value={typed}
            onChange={(e) => search(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              e.preventDefault();
              go(shown + (e.shiftKey ? -1 : 1), finds);
            }}
            placeholder={t("chat.search.open")}
            aria-label={t("chat.search.open")}
            enterKeyHint="search"
            autoComplete="off"
            spellCheck={false}
          />
          <ClearSearch value={typed} onClear={() => search("")} />
        </div>
        <button className={button} disabled={!finds.length} onClick={() => go(shown - 1, finds)} aria-label={t("chat.search.previous")}>
          <ChevronUp className="size-[20px]" />
        </button>
        <button className={button} disabled={!finds.length} onClick={() => go(shown + 1, finds)} aria-label={t("chat.search.next")}>
          <ChevronDown className="size-[20px]" />
        </button>
        <button className={button} onClick={onClose} aria-label={t("common.close")}>
          <X className="size-[20px]" />
        </button>
      </div>
      {/* There with the field, so that what comes into it is heard; under it, in view while typing. */}
      <p role="status" className="mx-auto max-w-3xl break-words text-xs text-mist [&:not(:empty)]:mt-1">
        {typed.trim() && (finds.length
          ? t("chat.search.count", { index: shown + 1, count: finds.length })
          : t("chat.search.none"))}
      </p>
    </div>
  );
}
