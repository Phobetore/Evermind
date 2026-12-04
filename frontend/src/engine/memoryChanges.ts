// What a model's answer changes in the memory of a conversation, step for step
// backend/app/prompting/memory_changes.py: the facts to add, to correct and to drop,
// and the summary to keep, decided from the answer alone. No storage, no model.
//
// Only a string is text (`textOf`): a `content` or a `replaces` that is a number, a
// list or null is absent, and so is one that cannot be written (a lone surrogate). Only
// an array is a list: a string would be read letter by letter. A new fact may be written
// as its bare text: some models write "facts" as a list of strings.

import { field, isRecord } from "./llmJson";
import { PY_WS, pyLower, pyStrip, pyWords, textOf } from "./text";

export const MAX_TURNS_PER_RUN = 40; // safety cap on turns fed to one extraction call

// A summary grows by a paragraph a pass, of at most PARAGRAPH_WORDS as the prompt asks.
// The memory's own part keeps within SUMMARY_WORDS with that paragraph in: when it
// would not, the same pass also shortens its start, all but the newest paragraph, to the
// 200 words the prompt asks. Written to those limits, that start and the two pieces
// after it hold about 360 words, ten under the point that asks for a shortening: a
// shortening every other pass. A model that writes even a twentieth longer is asked to
// shorten every pass. The cap holds only as well as the model keeps to the limits, and
// some do not write the shorter start they are asked for: past SUMMARY_LIMIT the oldest
// paragraphs go, all but the first, which tells how the story began.
export const SUMMARY_WORDS = 450;
export const PARAGRAPH_WORDS = 80;
export const NEWEST_PARAGRAPHS = 1;
export const EARLIER_WORDS = 200;
export const SUMMARY_LIMIT = 2 * SUMMARY_WORDS;

// How a pass names a fact it was given: F12, or [F12] as some models write it back.
const LABEL = new RegExp(String.raw`^\[?[${PY_WS}]*[Ff]([0-9]+)[${PY_WS}]*\]?$`);
// Or the whole line it was given, "F12 t24: ...", which some models copy back.
const LEADING_LABEL = new RegExp(String.raw`^\[?[${PY_WS}]*[Ff]([0-9]+)[${PY_WS}]*\]?(?=[${PY_WS}:])`);

const items = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** A fact as the conversation remembers it, in the order the repository looks one up:
 *  the pinned ones, then the oldest. */
export interface KnownFact {
  id: string;
  content: string;
  is_pinned: boolean;
  source: string;
}

export type MemoryPlan = {
  add: { content: string; source_position: number }[];
  update: Record<string, string>;
  delete: string[];
  summary: string | null;
};

/** The text of a new fact: an object's `content`, or a string itself. Anything else
 *  says nothing. */
const factText = (item: unknown): string =>
  typeof item === "string" ? textOf(item) : textOf(field(item, "content"));

/** Whether the model may correct, drop or merge a fact: it wrote it and nobody pinned it. */
export const isMovable = (fact: { is_pinned: boolean; source: string }): boolean =>
  !fact.is_pinned && fact.source === "auto";

/** The label a pass's prompt gives each fact, in the order it gives them, to its id. Built
 *  with the prompt: a fact added meanwhile, which the prompt did not show, takes no label
 *  from one. */
export const factLabels = (memories: readonly { id?: string }[]): Record<string, string | undefined> =>
  Object.fromEntries(memories.map((m, i) => [`F${i + 1}`, m.id]));

/** A text as it reads whatever its case and its spaces. */
export const sameWords = (text: string): string =>
  pyLower(pyWords(text).join(" "));

/** What a pass's answer is read with, beside the facts: the label of each fact it was given
 *  (to its id), the first turn it read, and the texts the person forgot. The labels are
 *  never left out: the prompt of `buildExtractionPayload` names each fact by one, built by
 *  `factLabels` from the very list it was given, and an answer read without them would
 *  take "F3" for a text. Null only for a prompt that gave none. */
export interface MemoryReading {
  labels: Readonly<Record<string, string | undefined>> | null;
  firstPosition?: number | null;
  forgotten?: readonly string[] | null;
}

/** The facts that consolidation may merge: neither pinned nor written by hand. */
export const movableFacts = <F extends { is_pinned: boolean; source: string }>(memories: F[]): F[] =>
  memories.filter(isMovable);

/** Every text that the changes of an extraction's answer can write. */
export function answerTexts(parsed: Record<string, unknown>): string[] {
  // A correction names the fact it replaces, so only an object is one.
  const corrections = items(field(parsed, "updated_facts")).filter((item) => typeof item !== "string");
  return [...items(field(parsed, "facts")), ...corrections].map(factText).filter((text) => text !== "");
}

/** Whether the answer names facts and not one of them can be read: no new fact with a
 *  text, no correction that is an object with a text, no drop that is a text. Its turns
 *  would count as read and what they said be lost, so it is no answer. Empty lists say
 *  the model found nothing new. */
export function unreadableFacts(parsed: Record<string, unknown>): boolean {
  const facts = items(field(parsed, "facts"));
  const corrections = items(field(parsed, "updated_facts"));
  const drops = items(field(parsed, "obsolete_facts"));
  if (!facts.length && !corrections.length && !drops.length) return false;
  return !(
    facts.some((fact) => factText(fact) !== "") ||
    corrections.some((c) => typeof c !== "string" && textOf(field(c, "content")) !== "") ||
    drops.some((drop) => textOf(drop) !== "")
  );
}

type Known = {
  id?: string;
  added?: { content: string; source_position: number };
  content: string;
  movable: boolean;
};

/** The changes an extraction's answer makes to `existing`, the facts as they are, each
 *  with its id. Each change is decided on what the ones before it leave, so the answer
 *  can correct or drop a fact it adds; a fact is named by its label in the prompt
 *  (`labels`, label to id) or by its text, which reaches the first fact of `existing`
 *  that says it. A new fact that names one it replaces is a correction, wherever the
 *  answer lists it. The model corrects or drops only a fact it wrote and nobody pinned,
 *  adds nothing in place of the others, and drops a fact it corrects into another fact's
 *  text. A new fact keeps the turn it gives, when that is one of the turns read
 *  (`firstPosition` to `topPosition`), and never says again what the person forgot
 *  (`forgotten`). Applied deletes, then updates, then adds, so an add never repeats what
 *  a fact says. */
export function planMemoryChanges(
  parsed: Record<string, unknown>,
  existing: KnownFact[],
  topPosition: number,
  reading: MemoryReading,
): MemoryPlan {
  let known: Known[] = existing.map((m) => ({ id: m.id, content: m.content, movable: isMovable(m) }));
  let adds: MemoryPlan["add"] = [];
  // Maps, since an id or a label is a key like any other, "__proto__" included.
  const updates = new Map<string, string>();
  const deletes: string[] = [];
  const named = new Map(Object.entries(reading.labels ?? {}));
  const firstPosition = reading.firstPosition ?? null;
  const takenOut = new Set((reading.forgotten ?? []).map(sameWords));

  // A whole number among the turns read. JSON gives 30.0 as 30, so Python reads it so too.
  const position = (item: unknown): number => {
    const turn = field(item, "turn");
    if (firstPosition === null || typeof turn !== "number" || !Number.isInteger(turn)) return topPosition;
    return firstPosition <= turn && turn <= topPosition ? turn : topPosition;
  };

  const add = (content: string, item?: unknown) => {
    if (!content || known.some((m) => m.content === content) || takenOut.has(sameWords(content))) return;
    const added = { content, source_position: position(item) };
    adds.push(added);
    known.push({ added, content, movable: true });
  };

  const labelled = (label: RegExpExecArray | null) => {
    const factId = label ? named.get(`F${BigInt(label[1])}`) : undefined;
    return factId === undefined || factId === null ? undefined : known.find((m) => m.id === factId);
  };

  // A line that starts like a label is a fact's text before it is that label's line.
  const find = (name: unknown) => {
    const wanted = textOf(name);
    return (
      labelled(LABEL.exec(wanted)) ??
      known.find((m) => m.content === wanted) ??
      labelled(LEADING_LABEL.exec(wanted))
    );
  };

  const correct = (fact: Known, content: string) => {
    fact.content = content;
    if (fact.added) fact.added.content = content;
    else updates.set(fact.id as string, content);
  };

  const drop = (fact: Known) => {
    known = known.filter((m) => m !== fact);
    if (fact.added) {
      adds = adds.filter((a) => a !== fact.added);
    } else {
      updates.delete(fact.id as string);
      deletes.push(fact.id as string);
    }
  };

  const replace = (item: unknown, newContent: string) => {
    const target = find(field(item, "replaces"));
    if (target === undefined) {
      add(newContent, item);
    } else if (target.movable) {
      if (known.some((m) => m !== target && m.content === newContent)) drop(target);
      else correct(target, newContent);
    }
  };

  for (const fact of items(field(parsed, "facts"))) {
    const content = factText(fact);
    if (textOf(field(fact, "replaces"))) {
      if (content) replace(fact, content);
    } else {
      add(content, fact);
    }
  }

  for (const update of items(field(parsed, "updated_facts"))) {
    const newContent = textOf(field(update, "content"));
    if (newContent) replace(update, newContent);
  }

  for (const obsolete of items(field(parsed, "obsolete_facts"))) {
    const target = find(obsolete);
    if (target && target.movable) drop(target);
  }

  return {
    add: adds,
    update: Object.fromEntries(updates),
    delete: deletes,
    summary: textOf(field(parsed, "summary")) || null,
  };
}

/** The paragraphs of a text, each stripped: what blank lines part. */
function paragraphs(text: string): string[] {
  const found: string[] = [];
  let lines: string[] = [];
  for (const line of text.split("\n")) {
    if (pyStrip(line)) {
      lines.push(line);
    } else if (lines.length) {
      found.push(pyStrip(lines.join("\n")));
      lines = [];
    }
  }
  if (lines.length) found.push(pyStrip(lines.join("\n")));
  return found;
}

const wordCount = (texts: readonly string[]): number =>
  texts.reduce((n, text) => n + pyWords(text).length, 0);

export type SummaryBlocks = { own: string; earlier: string[]; latest: string[] };

/** A conversation's summary as a pass reads it: what the person wrote (`own`), which
 *  starts it and stays as it is, then the memory's paragraphs. Once these and a pass's
 *  paragraph would pass `SUMMARY_WORDS`, all but the `NEWEST_PARAGRAPHS` are `earlier`,
 *  for the pass to shorten; the rest are `latest`. */
export function summaryBlocks(summary: string | null | undefined, own: string | null | undefined): SummaryBlocks {
  const whole = summary || "";
  const mine = own || "";
  const found = paragraphs(whole.startsWith(mine) ? whole.slice(mine.length) : whole);
  const cut =
    wordCount(found) + PARAGRAPH_WORDS > SUMMARY_WORDS ? Math.max(0, found.length - NEWEST_PARAGRAPHS) : 0;
  return { own: pyStrip(mine) ? mine : "", earlier: found.slice(0, cut), latest: found.slice(cut) };
}

/** The summary once a pass's answer is read: the person's words first, as they are,
 *  then the memory's paragraphs, then the one the pass wrote of the turns it read
 *  (`summary`, on one line). Its `earlier` takes the place of the paragraphs it was
 *  shown to shorten, when it was shown some, wrote something and wrote it shorter. With
 *  no new paragraph nothing changes. Past `SUMMARY_LIMIT` words the memory's oldest
 *  paragraphs go, the first and the new one kept: a model that never shortens what it is
 *  asked to would have it grow without end. */
export function summaryAfter(
  summary: string | null | undefined,
  own: string | null | undefined,
  parsed: Record<string, unknown>,
): string {
  const more = pyWords(textOf(field(parsed, "summary"))).join(" ");
  if (!more) return summary || "";
  const blocks = summaryBlocks(summary, own);
  let memory = [...blocks.earlier, ...blocks.latest];
  const shorter = pyWords(textOf(field(parsed, "earlier"))).join(" ");
  if (blocks.earlier.length && shorter && pyWords(shorter).length < wordCount(blocks.earlier)) {
    memory = [shorter, ...blocks.latest];
  }
  memory.push(more);
  while (memory.length > 2 && wordCount(memory) > SUMMARY_LIMIT) memory.splice(1, 1);
  return [blocks.own, ...memory].filter((part) => part !== "").join("\n\n");
}

/** The label an answer names a fact by: F12, [F12], or the whole line it was given. */
function labelOf(name: unknown): string | undefined {
  const wanted = textOf(name);
  const found = LABEL.exec(wanted) ?? LEADING_LABEL.exec(wanted);
  return found ? `F${BigInt(found[1])}` : undefined;
}

type ConsolidationFact = { id: string; content: string; source_position: number };

export type ConsolidationPlan = {
  groups: { group: number; replaces: string[]; facts: string[]; source_position: number }[];
  outdated: { id: string; at: number }[];
};

/** What a Condense's answer changes, given the `groups` of `consolidationGroups` it was
 *  sent, or null when it holds no group that can be read. A group it gives back, by its
 *  number, with a fact that can be read, has its facts replace those it was sent
 *  (`replaces`), at the newest turn among them: a cut or a branch then takes them away
 *  when it would have taken the newest away, and the next pass reads again what that
 *  cut leaves of the group's turns. A group it left out, or wrote nothing readable for,
 *  keeps its facts. Two may say the same thing: adding them drops the second. A fact it
 *  names as made false by a fact of a newer group (`outdated`) is set aside from that
 *  fact's turn, or from that of what replaced it, and its own group's merge does not
 *  replace it; no merge writes its words again. */
export function planConsolidation(
  parsed: Record<string, unknown> | null,
  groups: readonly { group: number; facts: readonly ConsolidationFact[] }[],
): ConsolidationPlan | null {
  const sent = new Map(groups.map((group) => [group.group, group]));
  const merged = new Map<number, string[]>();
  for (const item of items(field(parsed, "groups"))) {
    // A number it was sent: JSON gives 2.0 as 2, which Python reads as 2 too.
    const number = field(item, "group");
    if (typeof number !== "number" || !sent.has(number) || merged.has(number)) continue;
    const texts = items(field(item, "facts"))
      .map(factText)
      .filter((text) => text !== "");
    if (texts.length) merged.set(number, texts);
  }
  if (!merged.size) return null;
  const facts = groups.flatMap((group) => group.facts.map((m) => [group.group, m] as const));
  const labels = Object.keys(factLabels(facts.map(([, m]) => m)));
  const labelled = new Map(labels.map((label, i) => [label, facts[i]]));
  const found: [ConsolidationFact, (typeof facts)[number]][] = [];
  for (const item of items(field(parsed, "outdated"))) {
    if (!isRecord(item)) continue;
    const factLabel = labelOf(field(item, "fact"));
    const byLabel = labelOf(field(item, "by"));
    const old = factLabel === undefined ? undefined : labelled.get(factLabel);
    const by = byLabel === undefined ? undefined : labelled.get(byLabel);
    // A newer group tells of later turns than an older one: a fact older than the other.
    if (!old || !by || old[0] >= by[0]) continue;
    if (found.every(([o]) => o.id !== old[1].id)) found.push([old[1], by]);
  }
  // A merge that writes again what it found false would bring it back as a new fact: those
  // words are not written, and a merge left with nothing is no merge.
  const falseTexts = new Set(found.map(([o]) => o.content));
  for (const [number, texts] of [...merged]) {
    const kept = texts.filter((text) => !falseTexts.has(text));
    if (kept.length) merged.set(number, kept);
    else merged.delete(number);
  }
  const placed = groups
    .filter((group) => merged.has(group.group))
    .map((group) => ({
      group: group.group,
      replaces: group.facts.map((m) => m.id),
      facts: merged.get(group.group) as string[],
      source_position: Math.max(...group.facts.map((m) => m.source_position)),
    }));
  const at = new Map(placed.map((entry) => [entry.group, entry.source_position]));
  const outdated: ConsolidationPlan["outdated"] = found.map(([old, by]) => ({
    id: old.id,
    at: at.get(by[0]) ?? by[1].source_position,
  }));
  // Set aside rather than merged away: a cut or a branch before the newer turn gives it back.
  const gone = new Set(outdated.map((o) => o.id));
  for (const entry of placed) entry.replaces = entry.replaces.filter((id) => !gone.has(id));
  return { groups: placed, outdated };
}
