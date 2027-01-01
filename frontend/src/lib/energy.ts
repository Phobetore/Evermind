// An amount of the browser edition's Energy as the page says it ahead of what will take it.

import { estimateTokens } from "@/engine";
import { matchLore } from "@/engine/chat";
import { keyMatches } from "@/engine/lorebook";
import { substitute } from "@/engine/macros";
import { pyLower, pyStrip } from "@/engine/text";
import type { Translate as T } from "@/i18n/I18nProvider";
import type { Energy, EnergyAhead, LoreAhead } from "@/types";
import { figuresOf100 } from "./money";

/** Above this much for one action, the person is asked first, and nothing they did not ask for leaves by itself. */
export const HEAVY = 20;

/** The tokens a person types for a reply, most often. */
export const TYPED = 70;

/** What the entries that reach the prompt take with the turns of a lorebook's reading, in the engine's tokens. */
export function loreTaken({ entries, rules, budget, char, user }: Omit<LoreAhead, "recent" | "held">, turns: LoreAhead["recent"]): number {
  return matchLore(entries, turns, rules, budget, char, user).reduce((sum, entry) => sum + estimateTokens(entry.content || ""), 0);
}

/** A key of an entry, as a text in lower case is looked at for it. */
type Key = { key: string; whole: boolean };

/** The keys that may call an entry, and what was added by each set of them found so far. */
const called = new WeakMap<LoreAhead, { keys: Key[]; added: Map<string, number> }>();

/** What the entries this text calls, and that the prompt does not carry, add to it, in the engine's tokens: by the engine's
 *  own rule, which reads the whole lorebook, chains of entries among it. So it is asked only for a set of keys not met yet:
 *  at each key typed, the text alone is looked at for them. */
function loreCalled(lore: LoreAhead, text: string): number {
  let known = called.get(lore);
  if (!known) {
    const { entries, rules, char, user } = lore;
    const keys = entries.filter((entry) => entry.enabled).flatMap((entry) => [...entry.keys, ...(entry.secondary_keys ?? [])]
      .map((key) => ({ key: pyLower(rules === 2 ? pyStrip(substitute(key, char, user)) : key), whole: rules === 2 && (entry.whole_words ?? true) })))
      .filter(({ key }) => key);
    called.set(lore, (known = { keys, added: new Map() }));
  }
  const lower = pyLower(text);
  const found = known.keys.map(({ key, whole }, i) => (lower.includes(key) ? (whole && !keyMatches(key, lower, true) ? "" : `${i} `) : "")).join("");
  let added = known.added.get(found);
  if (added === undefined) {
    const position = Math.max(0, ...lore.recent.map((turn) => turn.position)) + 1;
    const typed = { role: "user" as const, variants: [text], active_index: 0, position };
    known.added.set(found, (added = Math.max(0, loreTaken(lore, [...lore.recent, typed]) - lore.held)));
  }
  return added;
}

/** What a reply takes with this text typed for it, asking nothing of anyone: a box may ask it at each key. As much as is
 *  most often typed adds nothing, or the figure would move at every word for less than it is rounded to. The entries of the
 *  lorebook it calls come with it. Past the room the prompt has left, older words of the story leave it for the message and
 *  for them, which are always sent whole. */
export function replyWith({ reply, typing: { price, ratio, room, story, lore } }: Pick<EnergyAhead, "reply" | "typing">, text: string): Energy {
  const entries = lore && text ? loreCalled(lore, text) : 0;
  const typed = Math.max(0, estimateTokens(text) * ratio - TYPED) + entries * ratio;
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
