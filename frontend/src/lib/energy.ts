// An amount of the browser edition's Energy as the page says it ahead of what will take it.

import { estimateTokens } from "@/engine";
import type { Translate as T } from "@/i18n/I18nProvider";
import type { Energy, EnergyAhead } from "@/types";
import { figuresOf100 } from "./money";

/** Above this much for one action, the person is asked first, and nothing they did not ask for leaves by itself. */
export const HEAVY = 20;

/** The tokens a person types for a reply, most often. */
export const TYPED = 70;

/** What a reply takes with this text typed for it, asking nothing of anyone: a box may ask it at each key. As much as is
 *  most often typed adds nothing, or the figure would move at every word for less than it is rounded to. Past the room
 *  the prompt has left, older words of the story leave it for the message, which is always sent whole. */
export function replyWith({ reply, typing: { price, ratio, room, story } }: Pick<EnergyAhead, "reply" | "typing">, text: string): Energy {
  const typed = Math.max(0, estimateTokens(text) * ratio - TYPED);
  const more = Math.max(Math.min(typed, room), typed - story) * price;
  return { likely: reply.likely + more, most: reply.most + more };
}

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
