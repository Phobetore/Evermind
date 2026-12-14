// How the interface names a way of playing and says what it rereads.

import type { Translate as T } from "@/i18n/I18nProvider";
import { BUILT_IN, levelOf } from "@/engine";
import type { Outlook, OutlookEntry, Way, WayFields, Ways } from "@/types";
import { pages } from "./estimate";

/** The way offered to new conversations, whose figures every estimate where an AI is chosen
 *  weighs; balanced if the list somehow lacks it, as the server plays an unknown way. */
export function offeredWay(ways: Ways): WayFields {
  return ways.ways.find((way) => way.id === ways.default) ?? (BUILT_IN.balanced as WayFields);
}

/** The ways whose name is the interface's: the four built in, and the settings brought over from
 *  before ways existed. */
const NAMED = new Set(["light", "balanced", "immersive", "maximum", "mine"]);

/** A way's name in the interface's language; a way a person named keeps that name. */
export function wayName(way: Pick<Way, "id" | "name">, t: T): string {
  if (way.name !== null) return way.name;
  return NAMED.has(way.id) ? t(`ways.names.${way.id}`) : way.id;
}

/** A way's name from its id alone, before the server has said more of it: null for a way a person
 *  made, whose name only the server holds. */
export function nameOfId(id: string, t: T): string | null {
  return NAMED.has(id) ? t(`ways.names.${id}`) : null;
}

/** The built-in ways, whose sentence is their own while they keep their own values. */
const SAID = new Set(["light", "balanced", "immersive", "maximum"]);

/** What Settings says of a way under its name: a built-in at its own values, its own sentence; a
 *  built-in changed, a copy or a way of one's own, a sentence made of its values, since the
 *  built-in's would tell values it no longer has. `modified`: a built-in changed. */
export function waySummary(way: Way, t: T): { text: string; modified: boolean } {
  if (way.built_in && SAID.has(way.id) && !way.overridden) {
    return { text: t(`ways.summary.${way.id}`), modified: false };
  }
  const reading = way.history_limit
    ? t("ways.made.reading", { count: way.history_limit })
    : t("ways.made.readingAll");
  const text = t("ways.made.sentence", {
    length: t(`ways.made.length.${way.reply_length}`),
    reading,
    reminders: t(`ways.made.reminders.${levelOf(way) ?? "custom"}`),
  });
  return { text, modified: way.built_in && way.overridden };
}

/** The messages the way asks to reread of this story: all of it when it rereads all. */
export function asked(entry: OutlookEntry): number {
  return entry.history_limit ? Math.min(entry.history_limit, entry.messages_total) : entry.messages_total;
}

/** The AI's reading capacity is full before the way's messages are all read. */
export function isFull(entry: OutlookEntry): boolean {
  return entry.messages_included < asked(entry);
}

/** What is sent, with what the turn keeps for the reply, is more than the AI reads at once: its card
 *  and reminders do not fit (the engine never cuts a card). From a server that does not say what it
 *  keeps, what is sent alone counts: the way's room is not what is kept, and a reply's room squeezed
 *  to fit is not this. */
export function overflows(entry: OutlookEntry): boolean {
  return entry.used_tokens + (entry.reply_kept ?? 0) > entry.context_size;
}

/** The chip of a conversation's way: its name, adjusted when it is, and how much it rereads when
 *  its reading capacity is full. `told` false: an AI whose capacity nobody told, read aloud as what
 *  is counted, with nothing said of a capacity. */
export function wayLabel(entry: Outlook["current"], t: T, told = true): { text: string; aria: string; full: boolean } {
  const name = wayName(entry.way, t);
  const label = entry.way.adjusted ? t("ways.chip.adjusted", { name }) : name;
  const full = isFull(entry);
  if (!full) return { text: label, aria: t("ways.chip.aria", { label }), full };
  const counts = { label, read: entry.messages_included, asked: asked(entry) };
  const aria = t(told ? "ways.chip.fullAria" : "ways.chip.untoldAria", { ...counts, count: counts.read });
  return { text: t("ways.chip.full", counts), aria, full };
}

/** The pages a prompt takes, "sent" for a row that says what goes with each message. */
export function pagesPart(tokens: number, t: T, sent = false): string {
  return t(sent ? "ways.reading.pagesSent" : "ways.reading.pages", { count: pages(tokens) });
}

/** None, the story's only message and more each have their own sentence when the AI rereads all it
 *  was asked; a single message a way asks of a longer story is one of more, said in its count. */
const howMany = (read: number, total: number) => (read === 0 ? "None" : read === 1 && total === 1 ? "One" : "");

/** French writes "qu'" before a name that begins with a vowel, and with a "y" said as one: before a
 *  consonant (Yves), not before a vowel (Yann). The other languages hold the same sentence under
 *  both keys. */
const ELIDED = /^(?:[aeiouàâäéèêëîïôöùûü]|y(?=[b-df-hj-np-tv-xzç]))/i;

/** The first line of what the AI reads: the pages sent and the messages reread. `name` null: no AI,
 *  or no capacity said, and then the messages alone. */
export function readingLine(entry: OutlookEntry, name: string | null, t: T): string {
  const full = isFull(entry);
  const counts = { read: entry.messages_included, asked: asked(entry), count: entry.messages_included };
  const many = howMany(counts.read, entry.messages_total);
  if (name === null) return t(full ? "ways.reading.lineNoSizeFull" : `ways.reading.lineNoSize${many}`, counts);
  const messages = t(`ways.reading.reread${full ? "Some" : many || "All"}`, counts);
  return t(`ways.reading.line${ELIDED.test(name) ? "Vowel" : ""}`, { name, pages: pagesPart(entry.used_tokens, t), messages });
}

/** A way's row in a sheet: the messages it rereads of the conversation's, then, when the AI's
 *  capacity is told (`tokens`), the pages sent. */
export function sheetRow(read: number, total: number, tokens: number | null, t: T): string {
  const messages = total === 0 ? t("ways.sheet.rowNone")
    : total === 1 && read === 1 ? t("ways.sheet.rowOnly")
      : t("ways.sheet.rowNoSize", { read, total });
  return tokens === null ? messages : t("ways.sheet.row", { messages, pages: pagesPart(tokens, t, true) });
}

/** What Light would reread with the conversation's AI, when that is more than it rereads now. */
export function lighterSaying(outlook: Outlook, t: T): string | null {
  const light = outlook.ways.find((entry) => entry.way.id === "light");
  if (!light || light.messages_included <= outlook.current.messages_included) return null;
  return t("ways.card.lighter", { name: wayName(light.way, t), count: light.messages_included });
}
