// An amount of the browser edition's Energy as the page says it ahead of what will take it.

import type { Translate as T } from "@/i18n/I18nProvider";
import { figuresOf100 } from "./money";

/** Above this much for one action, the person is asked first, and nothing they did not ask for leaves by itself. */
export const HEAVY = 20;

/** The least an action is said to take, when it takes anything. */
const LEAST = 0.01;

/** Two significant figures, as any estimate is said, and always up: what is taken is then what was said, or less. */
function roundedUp(value: number): number {
  const least = Math.max(value, LEAST);
  const scale = 10 ** (1 - Math.floor(Math.log10(least)));
  // Past what a sum of prices means, its last digits are those of the machine, which would take 0.07 to 0.08.
  return Math.ceil(Number((least * scale).toPrecision(12))) / scale;
}

const formats = new Map<string, Intl.NumberFormat>();

/** What an action will take, as a number alone. */
export function energyNumber(value: number, locale: string): string {
  const { rounded, decimals } = value > 0 ? figuresOf100(roundedUp(value)) : { rounded: 0, decimals: 0 };
  const key = `${locale}\u0000${decimals}`;
  let format = formats.get(key);
  if (!format) formats.set(key, (format = new Intl.NumberFormat(locale, { minimumFractionDigits: decimals, maximumFractionDigits: decimals })));
  return format.format(rounded);
}

/** The same with the name of its unit. */
export const energyText = (value: number, locale: string, t: T): string => t("spending.energy", { amount: energyNumber(value, locale) });
