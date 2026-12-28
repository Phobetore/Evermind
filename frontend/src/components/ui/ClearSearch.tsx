import { useT } from "@/i18n/useT";
import { X } from "lucide-react";

/** At the end of a search field, on a touch screen, what empties it: the browser's own cross is some ten
 *  pixels across, and Firefox draws none. With a mouse the browser's stays (styles.css hides it where this
 *  one is). Drawn in the field's own box, set `relative`; the field keeps its words clear of it with
 *  CLEAR_OF_IT while there are some. */
export function ClearSearch({ value, onClear }: { value: string; onClear: () => void }) {
  const t = useT();
  if (!value) return null;
  return (
    <button
      type="button"
      className="absolute top-1/2 right-0 hidden size-[44px] -translate-y-1/2 place-items-center rounded-lg text-mist pointer-coarse:grid"
      aria-label={t("common.clearSearch")}
      // The field keeps the focus, and a phone its keyboard: the next words are typed there.
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => {
        e.currentTarget.parentElement?.querySelector("input")?.focus();
        onClear();
      }}
    >
      <X className="size-[16px]" />
    </button>
  );
}

/** For the field, while it holds words. */
export const CLEAR_OF_IT = "pointer-coarse:pr-[44px]";
