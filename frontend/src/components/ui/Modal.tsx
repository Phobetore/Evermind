import { useT } from "@/i18n/useT";
import { closedByBrowser } from "@/lib/dialog";
import { clsx } from "clsx";
import { X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

/** The browser's own modal dialog: it holds the focus, puts the page out of reach, and gives the focus back. */
export function Modal({
  title,
  onClose,
  children,
  wide = false,
  tall = false,
  role = "dialog",
  held = false,
  describedBy,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  wide?: boolean;
  /** As high as it may be, whatever it holds: what is typed in it never moves as its content changes.
   *  Nor does the browser follow a line that typing took away, which would drop the field with it. */
  tall?: boolean;
  /** A question that must be answered before anything else is an alert dialog. */
  role?: "dialog" | "alertdialog";
  /** Its cross drawn as hearing nothing, while `onClose` does nothing. */
  held?: boolean;
  /** The id of what it says under its title, heard as it opens after its name. */
  describedBy?: string;
}) {
  const t = useT();
  const dialog = useRef<HTMLDialogElement>(null);
  // Read as it opens, before anything in it takes the focus.
  const [opener] = useState(() => document.activeElement);
  useLayoutEffect(() => {
    const shown = dialog.current!;
    shown.showModal();
    return () => {
      shown.close(); // or the page is still out of reach, the opener with it
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, [opener]);

  return (
    <dialog
      ref={dialog}
      // Its own role, written out as before: what finds a dialog by the attribute still does.
      role={role}
      aria-label={title}
      aria-describedby={describedBy}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClose={() => closedByBrowser(dialog.current, onClose)}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
      // Its margin to the screen's edges in px, as the close button's sides and cross: under very large
      // text, in rem they took the title half the window's width, and cut its words where they ran out
      // of it. The window's own sides stay in rem, as the head and foot of a list stuck over them are.
      // To what a phone's edges take of the screen, where they take some: the window is never higher
      // than what is left.
      className="fixed inset-0 z-40 m-0 flex h-full max-h-none w-full max-w-none items-center justify-center border-0 bg-ink-950/75 pt-[calc(var(--margin)+var(--edge-top))] pr-[calc(var(--margin)+var(--edge-right))] pb-[calc(var(--margin)+var(--edge-bottom))] pl-[calc(var(--margin)+var(--edge-left))] text-parchment backdrop-blur-sm animate-fade backdrop:bg-transparent [--margin:12px] sm:[--margin:16px]"
    >
      <div
        className={`panel max-h-[min(92dvh,100%)] w-full sm:max-h-[min(88dvh,100%)] ${tall ? "h-[92dvh] [overflow-anchor:none] sm:h-[88dvh]" : ""} ${wide ? "max-w-2xl" : "max-w-md"} overflow-y-auto p-4 animate-rise sm:p-6`}
      >
        {/* The title has all the room the close button leaves, whose sides, gap and cross are in px. */}
        <div className="mb-4 flex items-center justify-between gap-[16px]">
          {/* A title can be a name, whatever its owner typed: a handle is one long word. A long word
              is cut as its language cuts it (the page's lang), and anywhere only past that. A short one
              is never cut: the largest text stops growing where a small phone's line holds it no more. */}
          <h2 className="syllables min-w-0 flex-1 text-[length:min(1.25rem,10vw)] leading-[1.4] font-semibold">{title}</h2>
          <button
            onClick={onClose}
            aria-disabled={held || undefined}
            className={clsx(
              "-mr-[4px] shrink-0 rounded-lg p-[12px] text-mist transition-colors sm:mr-0 sm:p-[6px] sm:pointer-coarse:p-[12px]",
              held ? "cursor-not-allowed opacity-45" : "hover:bg-ink-700 hover:text-parchment",
            )}
            aria-label={t("common.close")}
          >
            <X className="size-[20px]" />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}
