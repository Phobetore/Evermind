// What a screen of the browser edition says of a person's Energy beyond what one action takes.

import type { Translate as T } from "@/i18n/I18nProvider";
import type { Energy, EnergyAhead } from "@/types";
import { energyText, replyWith } from "./energy";

/** All that asking for a reply takes, as the page says it: with this text typed for it, and the update of the memory it
 *  will set off. */
export function replyInAll(ahead: EnergyAhead, text = ""): Energy {
  const reply = replyWith(ahead, text);
  return ahead.memory ? { likely: reply.likely + ahead.memory.likely, most: reply.most + ahead.memory.most } : reply;
}

/** All that the last reply written again takes, or the one the last message still waits for: of its own prompt, which its
 *  model may have just read. */
export const redoInAll = (ahead: EnergyAhead): Energy => replyInAll(ahead.redo ? { ...ahead, reply: ahead.redo } : ahead);

/** An automatic update of the memory, as the page says it: about what it is to take, then, once it is over, what it took,
 *  whether it wrote anything (`done`) or not (`unkept`): thrown away or unreadable, it was paid for all the same. */
export type MemoryUpdate = { amount: number; state: keyof typeof UPDATE_SAID };

const UPDATE_SAID = { running: "anna.memory.running", done: "anna.memory.done", unkept: "anna.memory.unkept" } as const;

export const updateSaid = ({ amount, state }: MemoryUpdate, locale: string, t: T): string =>
  t(UPDATE_SAID[state], { amount: energyText(amount, locale, t) });

/** What is left of it, with the name of its unit: always down, as what an action takes is always up (`energyNumber`), so
 *  that it is never said to be as much as an action that it does not cover. No cents from 10 up. */
export function energyLeft(value: number, locale: string, t: T): string {
  // Past what a sum of prices means, its last digits are those of the machine, which would take 0.29 to 0.28.
  const cents = Math.floor(Number((Math.max(0, value) * 100).toPrecision(12))) / 100;
  const [amount, decimals] = cents >= 10 ? [Math.floor(cents), 0] : [cents, cents > 0 ? 2 : 0];
  const written = new Intl.NumberFormat(locale, { minimumFractionDigits: decimals, maximumFractionDigits: decimals }).format(amount);
  return t("anna.energy", { amount: written });
}
