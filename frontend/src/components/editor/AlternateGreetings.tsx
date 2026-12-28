import { useT } from "@/i18n/useT";
import { Plus, X } from "lucide-react";
import { useEffect, useRef } from "react";

/** The card's other openings, a box each. The box Add makes takes the focus, brought to the middle
 *  of the screen, where a phone's bar at the bottom cannot cover it; a box removed hands the focus
 *  to the one before it, or to Add, so that the keyboard and a screen reader stay where they were. */
export function AlternateGreetings({ greetings, onChange }: {
  greetings: string[];
  onChange: (greetings: string[]) => void;
}) {
  const t = useT();
  const boxes = useRef<(HTMLTextAreaElement | null)[]>([]);
  const add = useRef<HTMLButtonElement>(null);
  // Where the focus goes once the boxes are drawn again: a new box, or the one before a removed one.
  const next = useRef<{ at: number; added: boolean } | null>(null);
  useEffect(() => {
    if (!next.current) return;
    const { at, added } = next.current;
    next.current = null;
    const box = boxes.current[at];
    if (box && added) {
      box.scrollIntoView({ block: "center" });
      box.focus({ preventScroll: true });
    } else {
      (box ?? add.current)?.focus();
    }
  });

  return (
    <div>
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
        <span className="ui-label">{t("characters.form.alternateGreetingsLabel")}</span>
        <button
          ref={add}
          type="button"
          className="btn btn-ghost max-w-full whitespace-normal !px-2.5 !py-1 text-xs"
          onClick={() => {
            next.current = { at: greetings.length, added: true };
            onChange([...greetings, ""]);
          }}
        >
          <Plus className="h-3.5 w-3.5" /> {t("characters.form.addGreetingButton")}
        </button>
      </div>
      <div className="flex flex-col gap-2">
        {greetings.map((greeting, i) => (
          <div key={i} className="flex gap-2">
            <textarea
              ref={(box) => {
                boxes.current[i] = box;
              }}
              className="field min-h-20 flex-1"
              value={greeting}
              onChange={(e) => onChange(greetings.map((g, j) => (j === i ? e.target.value : g)))}
            />
            <button
              type="button"
              // On a touch screen, a thumb's 44px around the same cross, in the place it had.
              className="self-start rounded-lg p-2 text-mist-dim hover:bg-ink-800 hover:text-blood pointer-coarse:-m-1.5 pointer-coarse:p-3.5"
              onClick={() => {
                next.current = { at: i - 1, added: false };
                onChange(greetings.filter((_, j) => j !== i));
              }}
              aria-label={t("characters.form.deleteGreetingAriaLabel")}
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        ))}
        {greetings.length === 0 && (
          <p className="text-xs text-mist-dim">
            {t("characters.form.alternateGreetingsEmptyHint")}
          </p>
        )}
      </div>
    </div>
  );
}
