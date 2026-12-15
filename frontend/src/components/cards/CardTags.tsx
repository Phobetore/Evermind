import { Tag, TagText, WholeTagText } from "@/components/ui/Tag";
import { useT } from "@/i18n/useT";
import { useState } from "react";

// A card keeps every tag it was read with, with no bound of number: on a phone, a thousand would
// push what follows out of reach. The home page's tile shows as many, by the same rule.
export const SHOWN_FIRST = 8;

/** How many tags are left once the first SHOWN_FIRST are shown. */
export function otherTags(tags: readonly string[]): number {
  return Math.max(0, tags.length - SHOWN_FIRST);
}

/** A card's tags as the header shows them, on the page and in the summary: the first eight, each
 *  on one line at most, then a « +N » button that shows the others for this mount. Nothing when
 *  there is none. `whole`, each is read whole, on as many lines as it takes: where a card is chosen
 *  by what it is, as in the library. `lang`, the language they are written in, when it is known. */
export function CardTags({ tags, whole = false, lang }: { tags: string[]; whole?: boolean; lang?: string }) {
  const t = useT();
  const [all, setAll] = useState(false);
  if (tags.length === 0) return null;
  const shown = all ? tags : tags.slice(0, SHOWN_FIRST);
  const others = all ? 0 : otherTags(tags);
  return (
    <div className="mt-3 flex flex-wrap items-center gap-1.5">
      {shown.map((tag, i) => (
        // A card may carry the same tag twice.
        <Tag key={i} className="max-w-full">
          {whole ? <WholeTagText tag={tag} lang={lang} /> : <TagText tag={tag} lang={lang} />}
        </Tag>
      ))}
      {others > 0 && (
        <button
          type="button"
          className="btn btn-ghost min-h-11 px-3 py-1 text-xs"
          aria-label={t("characters.detail.moreTagsLabel", { count: others })}
          onClick={() => setAll(true)}
        >
          {t("characters.detail.moreTags", { count: others })}
        </button>
      )}
    </div>
  );
}
