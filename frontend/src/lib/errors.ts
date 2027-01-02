import { DataError } from "@/data/errors";
import type { Translate } from "@/i18n/I18nProvider";

/** What is known about a failure: what a `DataError` holds, or how a reply failed. */
export interface Failure {
  kind?: string | null;
  resource?: string;
  status?: number;
  retryAfter?: number;
  message?: string;
  /** What the sentence for the kind is made of: a bound and a length, or the words that name it. */
  params?: Record<string, number | string>;
  /** A model server's own word for why it withheld an answer, shown as it wrote it. */
  reason?: string;
}

/** What a refusal for size of the Anna edition's storage is about, each with what to shorten.
 *  Read before `KIND_KEYS`: a resource this version does not know gets `errors.valueTooLarge`. */
const TOO_LARGE_KEYS: Record<string, string> = {
  card: "errors.tooLargeToKeep.card",
  portrait: "errors.tooLargeToKeep.portrait",
  lore_entry: "errors.tooLargeToKeep.lore_entry",
  message: "errors.tooLargeToKeep.message",
  memory: "errors.tooLargeToKeep.memory",
  conversation: "errors.tooLargeToKeep.conversation",
  story: "errors.tooLargeToKeep.story",
  persona: "errors.tooLargeToKeep.persona",
  settings: "errors.tooLargeToKeep.settings",
};

/** The sentence for each kind the server names, in `errors.*`. One with `{message}` in it quotes
 *  the server's words: Evermind cannot translate what a model's server wrote, only frame it. */
const KIND_KEYS: Record<string, string> = {
  locked: "errors.locked",
  wrong_password: "errors.wrongPassword",
  too_large: "errors.tooLarge",
  cross_origin: "errors.crossOrigin",
  unknown_host: "errors.unknownHost",
  png_without_card: "errors.pngWithoutCard",
  card_too_large: "errors.cardTooLarge",
  unrecognized_card_file: "errors.unrecognizedCardFile",
  // What the bytes show of a card that cannot be read: a JSON cut short, a PNG's card chunk spoiled.
  card_file_damaged: "errors.cardFileDamaged",
  png_card_damaged: "errors.pngCardDamaged",
  variant_out_of_range: "errors.variantOutOfRange",
  fact_exists: "errors.factExists",
  fact_empty: "errors.factEmpty",
  memory_busy: "errors.memoryBusy",
  facts_changed: "errors.factsChanged",
  conversation_changed: "errors.conversationChanged",
  // A card's form saved from the card as it read it, saved elsewhere since: the form offers the choice.
  card_changed: "characters.form.savedElsewhere",
  too_few_facts: "errors.tooFewFacts",
  file_too_large: "errors.fileTooLarge",
  unsupported_image: "errors.unsupportedImage",
  conversation_empty: "errors.conversationEmpty",
  no_connection: "errors.noConnection",
  // The model's server never answered, at the address the message holds.
  unreachable: "errors.modelUnreachable",
  model_connection_lost: "errors.modelNetworkError",
  model_auth_refused: "errors.modelAuthRefused",
  // A 402: the service wants credit, often for a reply with no ceiling, counted at its longest.
  model_no_credit: "errors.modelNoCredit",
  model_not_found: "errors.modelNotFound",
  model_rate_limited: "errors.modelRateLimited",
  model_error: "errors.modelError",
  model_no_text: "errors.modelNoText",
  model_empty: "errors.modelEmpty",
  model_unreadable: "errors.modelUnreadable",
  // The card assistant's: the model answered in words, often to refuse. The form quotes them after it.
  model_no_card: "errors.modelNoCard",
  // The card assistant's: the model reasoned and wrote not one character of answer.
  model_only_thought: "errors.modelOnlyThought",
  // The browser edition's alone: the same in all the room a reply may be sent, which another try would be sent again, and
  // take as much; and a list of the host's that holds no model it may ask for. A story taken to a server says neither: it
  // waits for its reply there, with no word of why none came.
  model_thinks_too_long: "anna.thinksTooLong",
  model_none_listed: "anna.noneListed",
  // A reply with nothing in it, which the model's server ended with `reason`, a word of its own.
  model_withheld: "errors.modelWithheld",
  // The model's server refused the prompt as too long, twice: the next try sends less.
  model_too_long: "errors.modelTooLong",
  empty_message: "errors.emptyMessage",
  nothing_to_regenerate: "errors.nothingToRegenerate",
  nothing_to_continue: "errors.nothingToContinue",
  // A reply that repeats itself is sent cut: what a continuation adds would be glued to its loop.
  reply_repeats: "errors.replyRepeats",
  turn_running: "errors.turnRunning",
  // A text refused for its length, wherever it was typed: `limit` is the bound, `length` its own.
  text_too_long: "errors.textTooLong",
  text_too_short: "errors.textTooShort",
  // A brief the card assistant's connection cannot hold along with the card: `needed` and `context`.
  brief_too_long: "errors.briefTooLong",
  // The same, where the card's own fields outgrow the context whatever the brief.
  card_too_long: "errors.cardTooLong",
  // The same, where the assistant's instructions and room for a card alone outgrow it: only a
  // larger context helps, so the sentence names no text to shorten.
  context_too_small: "errors.contextTooSmall",
  internal: "errors.internal",
  // A service's new address with no key typed: the saved key is only sent where it was given.
  key_needed: "errors.keyNeeded",
  service_in_use: "errors.serviceInUse",
  // A day of Spending out of the days the server reads, or a zone it cannot read.
  bad_period: "errors.badPeriod",
  // No answer from Evermind itself.
  network: "errors.unreachable",
  offline: "errors.offline",
  // The page's own: a message that got no answer, and that the server, answering since, does not
  // have; and one whose request is still on its way, which may yet arrive.
  not_sent: "errors.notSent",
  not_arrived: "chat.stream.notArrived",
  // The person's message a branch ends on, whose reply waits for them to ask for it: nothing failed.
  branch_end: "chat.branchEnd.text",
  // The Anna edition's storage: a value over what it keeps (its resource unknown), a full storage,
  // a change made elsewhere at the same time, a store this version cannot read, and what this
  // edition does not do yet.
  value_too_large: "errors.valueTooLarge",
  storage_full: "errors.storageFull",
  conflict: "errors.conflict",
  schema: "errors.schema",
  unavailable: "errors.unavailable",
  // The browser edition's: a reply whose window was closed longer than the host keeps what it wrote,
  // and a memory that waits for a part of its story that could not be read.
  window_closed: "errors.windowClosed",
  story_incomplete: "errors.storyIncomplete",
  // Its automatic memory stopped by itself, after failures in a row or before an update too dear: only a press of the
  // person's starts it again.
  memory_paused: "anna.memory.paused",
  memory_heavy: "anna.memory.heavy",
  // An import of what the browser edition exported. importWords.ts says more of some, by what is known.
  import_not_evermind: "errors.import.notEvermind",
  import_newer: "errors.import.newer",
  import_mixed: "errors.import.mixed",
  import_parts_missing: "errors.import.partsMissing",
  import_part_cut: "errors.import.partCut",
  import_damaged: "errors.import.damaged",
  import_no_room: "errors.import.noRoom",
  import_not_received: "errors.import.notReceived",
  import_running: "errors.import.runningWait",
  import_moved_on: "errors.import.movedOn",
  import_expired: "errors.import.expired",
  import_stale: "errors.import.stale",
  import_no_memory: "errors.import.noMemory",
  import_failed: "errors.import.failed",
  import_unsure: "errors.import.unsure",
};

/** What a "not_found" did not find. A resource this version has never heard of
 *  gets the sentence for any missing thing. */
const NOT_FOUND_KEYS: Record<string, string> = {
  character: "errors.notFound.character",
  conversation: "errors.notFound.conversation",
  message: "errors.notFound.message",
  persona: "errors.notFound.persona",
  connection: "errors.notFound.connection",
  model: "errors.notFound.model",
  fact: "errors.notFound.fact",
  way: "errors.notFound.way",
};

/** The sentence to show for a failure, in the person's language. */
export function describeFailure(failure: Failure, t: Translate): string {
  const { kind, resource, status, message, params, reason } = failure;
  // A lorebook entry is named, so that the person finds which: by its keywords, else by its place.
  if (kind === "value_too_large" && resource === "lore_entry" && params) {
    if (typeof params.keywords === "string") return t("errors.tooLargeToKeep.lore_entry_keywords", params);
    if (typeof params.place === "number") return t("errors.tooLargeToKeep.lore_entry_place", params);
  }
  if (kind === "value_too_large" && resource && Object.hasOwn(TOO_LARGE_KEYS, resource)) return t(TOO_LARGE_KEYS[resource]);
  // The window closed was updating the memory, not writing a reply.
  if (kind === "window_closed" && resource === "memory") return t("errors.windowClosedMemory");
  // Read as the table for sizes is: a kind or a resource named like something every object has
  // (`constructor`) is not in the table.
  const known = kind && Object.hasOwn(KIND_KEYS, kind) ? KIND_KEYS[kind] : undefined;
  if (known) {
    // "At least 1 characters": the sentence for a bound too short takes the form its bound takes.
    const vars: Record<string, string | number> = { message: message ?? "", ...params };
    if (reason) vars.reason = reason;
    if (kind === "text_too_short" && params?.limit !== undefined) vars.count = params.limit;
    return t(known, vars);
  }
  if (kind === "not_found") {
    return t(resource && Object.hasOwn(NOT_FOUND_KEYS, resource) ? NOT_FOUND_KEYS[resource] : "errors.notFound.other");
  }
  // The Anna edition's storage asking to slow down: nobody made too many attempts, and nobody
  // measured a minute.
  if (kind === "rate_limited" && resource === "storage") return t("errors.storageBusy");
  if (kind === "rate_limited") {
    // The server counts seconds; a minute is what people read.
    const minutes = Math.max(1, Math.ceil((failure.retryAfter ?? 60) / 60));
    return t("errors.rateLimited", { minutes });
  }
  if (kind === "http_error") return t("errors.server", { status: status ?? 0 });
  // An answer that came without a kind of its own was not written by Evermind
  // for a person: it is FastAPI's own, or a proxy's, and its words are about
  // field names and routes. What it was is in its status.
  if (!kind && status !== undefined) {
    if (status === 422) return t("errors.invalid");
    if (status === 404) return t("errors.notFound.other");
    if (status >= 500) return t("errors.server", { status });
    if (status >= 400) return t("errors.unexpected");
  }
  // A kind this version does not know, or a failure that has no status, has
  // words of the server's to show, which beat a generic sentence.
  return message || t("errors.unexpected");
}

/** No answer came, which says nothing of whether what was asked for arrived. */
export const isUnanswered = (error: unknown) =>
  error instanceof DataError && (error.kind === "network" || error.kind === "offline");

const ADVICE = ["model_only_thought", "model_thinks_too_long", "model_none_listed", "model_withheld"];

/** A failure whose sentence says what to change, which takes longer to read than a passing note:
 *  the model reasoned through all its room, there is none to ask, or its server withheld the answer. */
export const isAdvice = (error: unknown) => error instanceof DataError && ADVICE.includes(error.kind ?? "");

/** The sentence to show for whatever a call to the server threw.
 *
 *  Anything but a `DataError` is a fault in the interface or the browser, in
 *  words that are not meant for a person: `fallback` says what failed, for a
 *  place that has something better than "Something went wrong." */
export function describeError(error: unknown, t: Translate, fallback?: string): string {
  if (error instanceof DataError) return describeFailure(error, t);
  return fallback ?? t("errors.unexpected");
}
