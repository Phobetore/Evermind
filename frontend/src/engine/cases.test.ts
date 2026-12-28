import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as defaults from "./defaults";
import * as engine from "./index";
import { isRecord } from "./llmJson";

// The cases in backend/tests/cases/ are written by the Python engine, which is the
// reference, and run by pytest too (backend/tests/test_recorded_cases.py). Each one
// names a function of that file's FUNCTIONS and gives its named arguments.

interface RecordedCase {
  fn: string;
  name: string;
  input: Record<string, unknown>;
  expected: unknown;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Run = (input: any) => unknown;

interface Adapter {
  // The functions of index.ts that the call reaches, so that none is left untested.
  covers: string[];
  run: Run;
}

const via = (covers: string[], run: Run): Adapter => ({ covers, run });

// From the name of a recorded function to the call that answers it here, through
// index.ts, the engine's only door. The input is the case's, as Python reads it: the
// adapter only passes its keys in order, or the whole of it where Python takes keywords.
const ADAPTERS: Record<string, Adapter> = {
  // The service raises on an answer that cannot be read: the case says null.
  memory_reply: via(["parseLlmJson", "planMemoryChanges"], (i) => {
    const parsed = engine.parseLlmJson(i.text);
    return parsed === null
      ? null
      : engine.planMemoryChanges(parsed, i.existing, i.top_position, {
          labels: i.labels,
          firstPosition: i.first_position,
          forgotten: i.forgotten,
        });
  }),
  consolidation_reply: via(["parseLlmJson", "planConsolidation"], (i) =>
    engine.planConsolidation(engine.parseLlmJson(i.text), i.groups),
  ),
  // The names come from defaults.ts, the texts from index.ts: one it stopped offering
  // would read as undefined, and fail the case.
  default_prompts: via([], () =>
    Object.fromEntries(Object.keys(defaults).map((name) => [name, (engine as Record<string, unknown>)[name]])),
  ),

  build_chat_payload: via(["buildChatPayload"], (i) => engine.buildChatPayload(i)),
  match_lore: via(["matchLore"], (i) =>
    engine.matchLore(i.entries, i.messages, i.rules, i.budget, i.char_name, i.user_name),
  ),
  key_matches: via(["keyMatches"], (i) => engine.keyMatches(i.key, i.text, i.whole_words)),
  strip_decorators: via(["stripDecorators"], (i) => engine.stripDecorators(i.content)),
  // A case that gives no max_facts leaves it undefined, which takes the default as Python does.
  select_facts: via(["selectFacts"], (i) =>
    engine.selectFacts(i.memories, i.token_budget, i.relevance_scores, i.max_facts),
  ),
  active_content: via(["activeContent"], (i) => engine.activeContent(i.message)),
  is_out_of_character: via(["isOutOfCharacter"], (i) => engine.isOutOfCharacter(i.message)),
  split_examples: via(["splitExamples"], (i) => engine.splitExamples(i.text)),
  speaking_name: via(["speakingName"], (i) => engine.speakingName(i.character)),
  opening_greetings: via(["openingGreetings"], (i) => engine.openingGreetings(i.character, i.persona_name, i.convo_id)),
  opening_variant: via(["openingVariant"], (i) =>
    engine.openingVariant(i.character, i.persona_name, i.convo_id, i.opening),
  ),

  substitute: via(["substitute"], (i) => engine.substitute(i.text, i.char_name, i.user_name)),
  substitute_original: via(["substituteOriginal"], (i) => engine.substituteOriginal(i.text, i.original)),
  has_original_macro: via(["hasOriginalMacro"], (i) => engine.hasOriginalMacro(i.text)),
  expand_macros: via(["expandMacros"], (i) => engine.expandMacros(i.text, i.char_name, i.user_name, i.seed)),
  estimate_tokens: via(["estimateTokens"], (i) => engine.estimateTokens(i.text)),
  strip_thought: via(["stripThought"], (i) => engine.stripThought(i.text)),
  trim_reply: via(["trimReply"], (i) => engine.trimReply(i.text, i.char_name, i.user_name)),
  reply_shown: via(["replyShown"], (i) => engine.replyShown(i.raw, i.char_name, i.sure)),
  words: via(["words"], (i) => engine.words(i.value)),
  is_movable: via(["isMovable"], (i) => engine.isMovable(i.fact)),
  movable_facts: via(["movableFacts"], (i) => engine.movableFacts(i.memories)),
  consolidation_groups: via(["consolidationGroups"], (i) => engine.consolidationGroups(i.memories, i.passes)),
  answer_texts: via(["answerTexts"], (i) => engine.answerTexts(i.parsed)),
  unreadable_facts: via(["unreadableFacts"], (i) => engine.unreadableFacts(i.parsed)),
  summary_after: via(["summaryAfter"], (i) => engine.summaryAfter(i.summary, i.own, i.parsed)),
  summary_passes: via(["summaryAfter"], (i) => {
    let summary: string = i.summary;
    const words: number[] = [];
    for (const parsed of i.answers) {
      summary = engine.summaryAfter(summary, i.own, parsed);
      const memory = summary.startsWith(i.own) ? summary.slice(i.own.length) : summary;
      words.push(memory.split(/\s+/).filter(Boolean).length);
    }
    return { memory_words: words, summary };
  }),

  build_impersonate_payload: via(["buildImpersonatePayload"], (i) => engine.buildImpersonatePayload(i)),
  build_extraction_payload: via(["buildExtractionPayload"], (i) => engine.buildExtractionPayload(i)),
  build_consolidation_payload: via(["buildConsolidationPayload"], (i) => engine.buildConsolidationPayload(i)),
  build_card_payload: via(["buildCardPayload"], (i) => engine.buildCardPayload(i)),

  parse_llm_json: via(["parseLlmJson"], (i) => engine.parseLlmJson(i.text)),
  partial_json: via(["partialJson"], (i) => {
    const [fields, writing] = engine.partialJson(i.text);
    return { fields, writing };
  }),

  clean_card_draft: via(["cleanCardDraft"], (i) => engine.cleanCardDraft(i.draft)),
  with_room_for_a_card: via(["withRoomForACard"], (i) => engine.withRoomForACard(i.connection, i.payload)),
  existing_fields: via(["existingFields"], (i) => engine.existingFields(i.existing)),
  card_progress: via(["cardProgress"], (i) => engine.cardProgress(i.text, i.existing)),
  // The failure by its kind alone, as the server's is recorded: its words are each edition's.
  card_job_end: via(["cardJobEnd"], (i) => {
    const end = engine.cardJobEnd({ ...i, error: i.error && { kind: i.error.kind } });
    return { draft: end.draft, missing: end.missing, unread: end.unread, error: end.failure };
  }),
  card_brief_fits: via(["cardBriefFits", "buildCardPayload"], (i) => {
    const brief = i.brief.repeat(i.times);
    const payload = engine.buildCardPayload({ prompt: brief, kind: i.kind, existing: i.existing });
    return engine.cardBriefFits(i.connection, payload, brief, i.existing, i.kind);
  }),
  card_fields_after: via(["cardFieldsAfter"], (i) => {
    const [fields, unread] = engine.cardFieldsAfter(i.text);
    return { fields, unread };
  }),

  continue_instruction: via([], () => engine.CONTINUE_INSTRUCTION),
  auto_title: via(["autoTitle"], (i) => engine.autoTitle(i.content)),
  branch_title: via(["branchTitle"], (i) => engine.branchTitle(i.title, i.taken)),
  join_continuation: via(["joinContinuation"], (i) => engine.joinContinuation(i.existing, i.body)),
  join_pen: via(["joinPen"], (i) => engine.joinPen(i.typed, i.text)),
  join_reply: via(["joinReply"], (i) => engine.joinReply(i.existing, i.body)),
  continuation_settled: via(["continuationSettled"], (i) => engine.continuationSettled(i.existing, i.body)),
  cut_repeat: via(["cutRepeat"], (i) => engine.cutRepeat(i.text)),
  cut_before_repeat: via(["cutBeforeRepeat"], (i) => engine.cutBeforeRepeat(i.text)),
  repeat_words: via(["repeatWords"], (i) => engine.repeatWords(i.text)),

  turn_shape: via(["turnShape"], (i) => engine.turnShape(i.messages, i.mode, i.content, i.client_id, i.message_mode)),
  saved_version: via(["savedVersion"], (i) =>
    engine.savedVersion(i.target, i.index, i.body, i.existing, i.continue_mode, i.ending, i.at_ceiling, i.sent, i.cut, i.repeated),
  ),
  fold_again: via(["foldAgain"], (i) =>
    engine.foldAgain(i.folded, i.wrote, i.continue_mode, i.stopped, i.silent, i.refused, i.first_role),
  ),
  turn_outcome: via(["turnOutcome"], (i) =>
    engine.turnOutcome(i.text, i.thought, i.stop, i.error_kind, i.stopped, i.continue_mode, i.wrote, i.said),
  ),
  turn_perf: via(["turnPerf"], (i) => engine.turnPerf(i.started_at, i.first_token_at, i.now, i.usage, i.text)),
  unanswered_meta: via(["unansweredMeta"], (i) => engine.unansweredMeta(i.meta, i.why)),
  title_given: via(["titleGiven"], (i) => engine.titleGiven(i.current, i.title)),
  turn_context: via(["turnContext"], (i) => engine.turnContext(i.stats, i.reserve, i.history_limit)),
  joins_turn: via(["joinsTurn"], (i) => engine.joinsTurn(i.running_mode, i.running_client_id, i.mode, i.client_id)),
  also_answered: via(["alsoAnswered"], (i) => engine.alsoAnswered(i.history, i.answering)),
  rewritten_meta: via(["rewrittenMeta"], (i) => engine.rewrittenMeta(i.meta, i.index)),
  continuation_shown: via(["continuationShown"], (i) => engine.continuationShown(i.existing, i.raw, i.sure)),
  text_added: via(["textAdded"], (i) => engine.textAdded(i.raw, i.existing, i.continue_mode, i.char_name, i.user_name)),
  stopped_at_repeat: via(["stoppedAtRepeat"], (i) => engine.stoppedAtRepeat(i.existing, i.added)),
  repeat_check_chars: via([], () => engine.REPEAT_CHECK_CHARS),
  pen_ceiling: via(["penCeiling"], (i) => engine.penCeiling(i.call)),
  pen_stopped_at_repeat: via(["penStoppedAtRepeat"], (i) => engine.penStoppedAtRepeat(i.typed, i.raw, i.char_name, i.user_name)),
  pen_outcome: via(["penOutcome"], (i) =>
    engine.penOutcome(i.raw, i.thought, i.stop, i.kept, i.own_room, i.char_name, i.user_name),
  ),

  card_excerpt: via(["cardExcerpt"], (i) => engine.cardExcerpt(i.description, i.name)),
  cards_found: via(["cardsFound", "tagFound"], (i) => engine.cardsFound(i.words, i.cards)),
  fold: via(["fold"], (i) => engine.fold(i.text)),
  holds: via(["holder"], (i) => engine.holder(i.words)(i.text)),
  excerpt: via(["excerpt"], (i) => engine.excerpt(i.text, i.words)),
  backdrop_request: via(["noWallpaper", "backdropWrites"], (i) =>
    engine.noWallpaper(i.row, i.fields) ? { refused: "no_wallpaper" } : { writes: engine.backdropWrites(i.row, i.fields) },
  ),
  new_picture: via(["newPicture"], (i) => engine.newPicture(i.backdrop)),
  cleared_backdrop: via([], () => engine.CLEARED_BACKDROP),

  way_of: via(["wayOf"], (i) => engine.wayOf(i.play_styles, i.way_id, i.default_id)),
  applied: via(["applied"], (i) => engine.applied(i.way, i.overrides)),
  level_of: via(["levelOf"], (i) => engine.levelOf(i.fields)),
  facts_budget: via(["factsBudget"], (i) => engine.factsBudget(i.reminders, i.budget)),
  lore_budget: via(["loreBudget"], (i) => engine.loreBudget(i.reminders, i.budget)),
  passage_budget: via(["passageBudget"], (i) => engine.passageBudget(i.reminders, i.budget)),
  outlook_entry: via(["outlookEntry"], (i) =>
    engine.outlookEntry(i.stats, i.ratio, i.history_limit, i.reply_room, i.cap_short),
  ),
  stand_in_passages: via(["standInPassages"], (i) => engine.standInPassages(i.tokens)),
  reply_reserve: via(["replyReserve"], (i) =>
    engine.replyReserve(i.model, i.family, i.anthropic, i.room, i.window, i.allowance),
  ),
  reply_ceiling: via(["replyCeiling"], (i) =>
    engine.replyCeiling(i.model, i.family, i.anthropic, i.room, i.window, i.allowance),
  ),
  outlook_without_ai: via(["outlookWithoutAi"], (i) =>
    engine.outlookWithoutAi(i.story, i.conversation, { onlyCurrent: i.only_current, passages: i.passages, window: i.window }),
  ),
};

// toStrictEqual tells two classes apart by their `.constructor`, and on an object with
// an own key of that name, as a model's answer may hold, that is a value: two equal
// ones would differ by being two objects. That key is compared here, the rest as usual.
expect.addEqualityTesters([
  function keyNamedConstructor(a, b, testers) {
    if (!isRecord(a) || !isRecord(b)) return undefined;
    if (!Object.hasOwn(a, "constructor") || !Object.hasOwn(b, "constructor")) return undefined;
    const { constructor: inA, ...restOfA } = a;
    const { constructor: inB, ...restOfB } = b;
    return this.equals(inA, inB, testers, true) && this.equals(restOfA, restOfB, testers, true);
  },
]);

// What the server's models refuse, how its lists are ordered, what a branch is given of its story,
// when a card's save is refused and how the memory keeps its cadence and its room, what a reply
// teaches of its model, what a call to one leaves and what the calls of a period add up to: the
// browser edition's own code answers those, in src/data/anna/cases.test.ts, which names the same
// files.
const PLAYED_BY_THE_PAGE = [
  "input_refusals.json", "list_orders.json", "branches.json", "card_saves.json", "memory_rules.json", "learning_rules.json",
  "calls_rules.json", "spending.json",
];
// And how a model's text is made whole, why an answer came with nothing written, and whether an image
// is of its type, which the browser edition sees to itself: the same file names them.
const FUNCTIONS_PLAYED_BY_THE_PAGE = ["whole_characters", "unwritten", "image_is_of_its_type"];

const dir = new URL("../../../backend/tests/cases/", import.meta.url);
const files = readdirSync(fileURLToPath(dir))
  .filter((name) => name.endsWith(".json") && !PLAYED_BY_THE_PAGE.includes(name))
  .sort();
const loaded = files.map((name) => ({
  name,
  cases: (JSON.parse(readFileSync(new URL(name, dir), "utf8")) as { cases: RecordedCase[] }).cases
    .filter((c) => !FUNCTIONS_PLAYED_BY_THE_PAGE.includes(c.fn)),
}));

describe("the recorded cases", () => {
  it("are found and read", () => {
    // A wrong path would otherwise run no case at all, and pass.
    expect(files).toContain("memory_changes.json");
    expect(files).toContain("llm_json.json");
    expect(loaded.reduce((n, file) => n + file.cases.length, 0)).toBeGreaterThan(300);
  });

  it("are compared strictly", () => {
    // A key left undefined is not a key left out, which is what Python does.
    expect({ tags: undefined }).not.toStrictEqual({});
    expect({ constructor: { a: 1 }, b: undefined }).not.toStrictEqual({ constructor: { a: 1 } });
    expect({ constructor: { a: 1 } }).not.toStrictEqual({ constructor: { a: 2 } });
    expect({ constructor: { a: 1 }, b: 2 }).toStrictEqual({ constructor: { a: 1 }, b: 2 });
  });

  it("every recorded function has its adapter, and every function index.ts offers is reached by one", () => {
    const recorded = new Set(loaded.flatMap((file) => file.cases.map((c) => c.fn)));
    expect([...recorded].sort()).toStrictEqual(Object.keys(ADAPTERS).sort());

    // Both ways: an adapter that names what index.ts does not offer would cover nothing.
    const offered = Object.entries(engine)
      .filter(([, value]) => typeof value === "function")
      .map(([name]) => name);
    const covered = new Set(Object.values(ADAPTERS).flatMap((adapter) => adapter.covers));
    expect([...covered].sort()).toStrictEqual(offered.sort());
  });
});

for (const { name, cases } of loaded) {
  describe(name, () => {
    for (const c of cases) {
      it(`${c.fn}: ${c.name}`, () => {
        expect(ADAPTERS[c.fn].run(c.input)).toStrictEqual(c.expected);
      });
    }
  });
}
