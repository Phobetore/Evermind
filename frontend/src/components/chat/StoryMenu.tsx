import { useT } from "@/i18n/useT";
import { ArrowUpToLine, EllipsisVertical, TextSearch } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

/** The header's menu over the story: its start, and a search in it. A button that opens the two
 *  under it, over the story rather than pushing it down; Escape, Tab past them or a touch anywhere
 *  else closes them, and a choice made gives the focus back to the button. `className` is the
 *  header's square. */
export function StoryMenu({ className, buttonRef, onStart, onSearch }: {
  className: string;
  buttonRef: React.RefObject<HTMLButtonElement | null>;
  onStart: () => void;
  onSearch: () => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  const opening = useRef(false);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    if (opening.current) first.current?.focus();
    opening.current = false;
    const away = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!list.current?.contains(target) && !buttonRef.current?.contains(target)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open, buttonRef]);

  function choose(chosen: () => void) {
    setOpen(false);
    // The choice is gone with the list: the focus would be nowhere. The search takes it next.
    buttonRef.current?.focus({ preventScroll: true });
    chosen();
  }

  const item = "flex min-h-[44px] w-full items-center gap-[10px] rounded-lg px-3 py-2 text-left text-sm text-parchment-dim transition-colors hover:bg-ink-800 hover:text-parchment";
  return (
    <div
      ref={menu}
      className="relative shrink-0"
      onKeyDown={(e) => {
        if (!open) return;
        if (e.key === "Escape") {
          setOpen(false);
          buttonRef.current?.focus();
        }
        // Tab past its last choice, or back past its button, leaves it: it closes behind the focus.
        if (e.key === "Tab") {
          requestAnimationFrame(() => {
            if (!menu.current?.contains(document.activeElement)) setOpen(false);
          });
        }
      }}
    >
      <button
        ref={buttonRef}
        className={className}
        aria-label={t("chat.browse")}
        title={t("chat.browse")}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => {
          opening.current = !open;
          setOpen(!open);
        }}
      >
        <EllipsisVertical className="size-[20px]" />
      </button>
      {/* Its right edge on the button's, and never wider than the screen less its margins: a word
          that does not fit goes to the next line. */}
      {open && (
        <div
          ref={list}
          id={id}
          className="absolute right-0 top-full z-30 mt-[6px] flex w-max max-w-[calc(100vw-16px)] flex-col rounded-xl border border-ink-700 bg-ink-900 p-1 shadow-card"
        >
          <button ref={first} className={item} onClick={() => choose(onStart)}>
            <ArrowUpToLine className="size-[18px] shrink-0" aria-hidden />
            <span className="min-w-0">{t("chat.toStart")}</span>
          </button>
          <button className={item} onClick={() => choose(onSearch)}>
            <TextSearch className="size-[18px] shrink-0" aria-hidden />
            <span className="min-w-0">{t("chat.search.open")}</span>
          </button>
        </div>
      )}
    </div>
  );
}
