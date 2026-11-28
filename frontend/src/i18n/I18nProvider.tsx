import { data } from "@/data";
import { createContext, useCallback, useContext, useMemo, useState } from "react";
import { LOCALE_STORAGE_KEY, type Locale } from "./config";
import { pageTranslator } from "./page";
import type { Translate } from "./variant";

export type { Translate };
type Ctx = { locale: Locale; setLocale: (l: Locale) => void; t: Translate };

const I18nContext = createContext<Ctx | null>(null);

export function I18nProvider({
  initialLocale,
  children,
}: {
  initialLocale: Locale;
  children: React.ReactNode;
}) {
  const [locale, setLocaleState] = useState<Locale>(initialLocale);

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    // Where the device keeps nothing, it is not kept for next time, but the page still changes now.
    data.device.set(LOCALE_STORAGE_KEY, next);
    document.documentElement.lang = next;
  }, []);

  // The edition's own wording, where it has one.
  const t = useMemo(() => pageTranslator(locale), [locale]);

  const value = useMemo(() => ({ locale, setLocale, t }), [locale, setLocale, t]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): Ctx {
  const ctx = useContext(I18nContext);
  if (!ctx) throw new Error("useI18n must be used within I18nProvider");
  return ctx;
}
