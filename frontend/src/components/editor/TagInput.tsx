import { WholeTagText } from "@/components/ui/Tag";
import { useT } from "@/i18n/useT";
import { addTag } from "@/lib/tags";
import { firstCodePoints } from "@/lib/utils";
import { X } from "lucide-react";
import { useState, type Ref } from "react";

export function TagInput({
  value,
  onChange,
  placeholder,
  id,
  ariaLabel,
  typed,
  onTyped,
  inputRef,
}: {
  value: string[];
  onChange: (tags: string[]) => void;
  placeholder?: string;
  /** The text box's own, for the label that names it (Field's `of`). Never a label around the whole box:
   *  it would name the first tag's button instead, and press it. */
  id?: string;
  /** The name of the text box, for a place where no label does; left out too, what it asks for, which its
   *  placeholder only says while there is no tag. */
  ariaLabel?: string;
  /** The word in the box, for a form that must read it before it is made a tag. Left out, the box
   *  keeps it itself. */
  typed?: string;
  onTyped?: (typed: string) => void;
  inputRef?: Ref<HTMLInputElement>;
}) {
  const t = useT();
  const effectivePlaceholder = placeholder ?? t("ui.tagInput.placeholder");
  const [own, setOwn] = useState("");
  const draft = typed ?? own;
  const setDraft = onTyped ?? setOwn;

  function commit() {
    const tags = addTag(value, draft);
    if (tags !== value) onChange(tags);
    setDraft("");
  }

  return (
    // Rows of tags are further apart on a touch screen, so that the 44px
    // reachable area of one tag's remove button does not meet the next row's.
    <div
      className="field flex flex-wrap items-center gap-1.5 px-[min(0.85rem,13.6px)] py-2 pointer-coarse:gap-y-6"
      // The box is what is seen, so the box is what is touched, not only the
      // line of text inside it.
      onClick={(e) => e.target === e.currentTarget && e.currentTarget.querySelector("input")?.focus()}
    >
      {value.map((tag) => (
        <span
          key={tag}
          className="inline-flex max-w-full items-center gap-1 rounded-xl border border-ink-600 bg-ink-800 px-[min(0.625rem,10px)] py-0.5 font-display text-xs text-parchment-dim"
        >
          <WholeTagText tag={tag} />
          <button
            type="button"
            onClick={() => onChange(value.filter((tagValue) => tagValue !== tag))}
            // On a touch screen its box is the 44px a thumb needs, the margins putting the cross back
            // in its place: nothing of it runs past the button, at any size of text. The keyboard's ring
            // stays around the cross: around the box, it would cross the tag's words.
            className="shrink-0 text-mist-dim hover:text-blood pointer-coarse:-m-(--reach) pointer-coarse:p-(--reach) pointer-coarse:outline-offset-[calc(2px-var(--reach))] [--reach:max(0px,22px-0.375rem)]"
            aria-label={t("ui.tagInput.removeAriaLabel", { tag: firstCodePoints(tag, 2_000) })}
          >
            <X className="h-3 w-3" />
          </button>
        </span>
      ))}
      <input
        ref={inputRef}
        id={id}
        value={draft}
        aria-label={id ? undefined : ariaLabel ?? effectivePlaceholder}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === ",") {
            e.preventDefault();
            commit();
          } else if (e.key === "Backspace" && !draft && value.length) {
            onChange(value.slice(0, -1));
          }
        }}
        onBlur={commit}
        placeholder={value.length === 0 ? effectivePlaceholder : ""}
        // What the box asks for is one line, which cannot wrap: it keeps the size a phone comes with,
        // to be read whole in a narrow box under very large text.
        className="min-w-[min(8rem,100%)] flex-1 bg-transparent text-sm outline-none placeholder:text-[min(0.875rem,14px)] placeholder:text-mist-dim"
      />
    </div>
  );
}
