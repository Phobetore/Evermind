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

/** How long before a figure stops being so it is worked out again, for the new one to be there in time. */
export const RENEWED_BEFORE_MS = 10_000;

/** The tokens a person types for a reply, most often. */
export const TYPED = 70;

/** The entries that reach the prompt with the turns of a lorebook's reading: `ids`, and what they take, in the engine's tokens. */
function loreIn({ entries, rules, budget, char, user }: Omit<LoreAhead, "recent" | "held">, turns: LoreAhead["recent"]): { ids: string; taken: number } {
  const matched = matchLore(entries, turns, rules, budget, char, user);
  return { ids: JSON.stringify(matched.map(({ id }) => id ?? "")), taken: matched.reduce((sum, entry) => sum + estimateTokens(entry.content || ""), 0) };
}
export const loreTaken = (lore: Omit<LoreAhead, "recent" | "held">, turns: LoreAhead["recent"]): number => loreIn(lore, turns).taken;

/** A key of an entry, as a text in lower case is looked at for it. */
type Key = { key: string; whole: boolean };

/** What a text typed does to the entries of a prompt: what it `adds`, in the engine's tokens, and whether it `changes` them,
 *  which one that takes the place of another does with nothing added. */
type Calls = { adds: number; changes: boolean };
const NONE: Calls = { adds: 0, changes: false };

/** The keys that may call an entry, and what each set of them found so far did; `before`: the entries with nothing typed. */
const called = new WeakMap<LoreAhead, { keys: Key[]; before: string | null; found: Map<string, Calls> }>();

/** What the entries this text calls do to the prompt: by the engine's own rule, which reads the whole lorebook, chains of
 *  entries among it. So it is asked only for a set of keys not met yet: at each key typed, the text alone is looked at for
 *  them. */
function loreCalled(lore: LoreAhead, text: string): Calls {
  let known = called.get(lore);
  if (!known) {
    const { entries, rules, char, user } = lore;
    const keys = entries.filter((entry) => entry.enabled).flatMap((entry) => [...entry.keys, ...(entry.secondary_keys ?? [])]
      .map((key) => ({ key: pyLower(rules === 2 ? pyStrip(substitute(key, char, user)) : key), whole: rules === 2 && (entry.whole_words ?? true) })))
      .filter(({ key }) => key);
    called.set(lore, (known = { keys, before: null, found: new Map() }));
  }
  const lower = pyLower(text);
  const found = known.keys.map(({ key, whole }, i) => (lower.includes(key) ? (whole && !keyMatches(key, lower, true) ? "" : `${i} `) : "")).join("");
  if (!found) return NONE;
  let calls = known.found.get(found);
  if (!calls) {
    const position = Math.max(0, ...lore.recent.map((turn) => turn.position)) + 1;
    const typing = (said: string) => loreIn(lore, [...lore.recent, { role: "user" as const, variants: [said], active_index: 0, position }]);
    known.before ??= typing("").ids;
    const { ids, taken } = typing(text);
    known.found.set(found, (calls = { adds: Math.max(0, taken - lore.held), changes: ids !== known.before }));
  }
  return calls;
}

/** What a reply takes with this text typed for it, asking nothing of anyone: a box may ask it at each key. As much as is
 *  most often typed adds nothing, or the figure would move at every word for less than it is rounded to. The entries of the
 *  lorebook it calls come with it. Past the room the prompt has left, older words of the story leave it for the message and
 *  for them, which are always sent whole. Either changes the prompt where it changes it, and what comes after is no longer
 *  what the model has just read. */
export function replyWith({ reply, typing: { price, ratio, room, story, again, lore } }: Pick<EnergyAhead, "reply" | "typing">, text: string): Energy {
  const { adds, changes } = lore && text ? loreCalled(lore, text) : NONE;
  const entries = adds * ratio;
  const words = estimateTokens(text) * ratio;
  const typed = Math.max(0, words - TYPED) + entries;
  const more = Math.max(Math.min(typed, room), typed - story) * price;
  const lost = again ? Math.max(changes ? again.lore : 0, words + entries > room ? again.older : 0) : 0;
  return { likely: reply.likely + more + lost, most: reply.most + more };
}

/** What the pen takes with this text begun in the box, which goes with its prompt and changes it before the turns of the story.
 *  Nothing more for blanks, which are not sent. */
export function penWith({ pen, typing: { price, ratio, pen: its } }: Pick<EnergyAhead, "pen" | "typing">, text: string): Energy {
  const begun = pyStrip(text);
  if (!begun) return pen;
  const { begun: around = 0, again = 0 } = its ?? {};
  const more = (estimateTokens(begun) + around) * ratio * price;
  return { likely: pen.likely + more + again, most: pen.most + more };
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

const written = (value: number) => (value > 0 ? figuresOf100(roundedUp(value)) : { rounded: 0, decimals: 0 });

/** Whether the first is said to be more than the second: two amounts written alike are the same to who reads them. */
export const saysMore = (value: number, than: number): boolean => written(value).rounded > written(than).rounded;

const formats = new Map<string, Intl.NumberFormat>();

/** What an action will take, as a number alone. */
export function energyNumber(value: number, locale: string): string {
  const { rounded, decimals } = written(value);
  const key = `${locale}\u0000${decimals}`;
  let format = formats.get(key);
  if (!format) formats.set(key, (format = new Intl.NumberFormat(locale, { minimumFractionDigits: decimals, maximumFractionDigits: decimals })));
  return format.format(rounded);
}

/** The same with the name of its unit. */
export const energyText = (value: number, locale: string, t: T): string => t("anna.energy", { amount: energyNumber(value, locale) });
