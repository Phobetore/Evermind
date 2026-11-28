import type { Locale } from "@/i18n/config";
import { pageTranslator } from "@/i18n/page";
import { describeError } from "@/lib/errors";
import { RotateCw } from "lucide-react";

/** A page of its own, with nothing of the application around it: the application cannot be drawn,
 *  so it asks for the words it needs in its language rather than from the language provider, in
 *  the edition's own wording as the provider would say them. */
export function StartFailure({ error, locale }: { error: unknown; locale: Locale }) {
  const t = pageTranslator(locale);
  return (
    <div role="alert" className="flex flex-col items-center gap-5 px-6 py-20 text-center">
      <p className="max-w-sm leading-relaxed text-mist">{describeError(error, t)}</p>
      <button className="btn btn-primary" onClick={() => window.location.reload()}>
        <RotateCw className="h-4 w-4" />
        {t("common.reload")}
      </button>
    </div>
  );
}
