// The engine's only door: what the rest of the application may call. Nothing here is
// called yet; the cases of backend/tests/cases/ reach every function it offers.

export {
  buildChatPayload,
  matchLore,
  selectFacts,
  activeContent,
  isOutOfCharacter,
  speakingName,
  openingGreetings,
  splitExamples,
  stripThought,
  trimReply,
} from "./chat";
export { keyMatches, stripDecorators } from "./lorebook";
export {
  buildImpersonatePayload,
  buildExtractionPayload,
  buildConsolidationPayload,
  consolidationGroups,
  buildCardPayload,
  existingFields,
  words,
  MIN_FACTS_TO_CONSOLIDATE,
} from "./payloads";
export {
  planMemoryChanges,
  planConsolidation,
  isMovable,
  movableFacts,
  answerTexts,
  unreadableFacts,
  summaryAfter,
  MAX_TURNS_PER_RUN,
} from "./memoryChanges";
export { parseLlmJson, partialJson } from "./llmJson";
export { cleanCardDraft, withRoomForACard } from "./cardDraft";
export { cardProgress, cardJobEnd, cardBriefFits, CARD_FIELDS } from "./cardJob";
export { substitute, substituteOriginal, hasOriginalMacro, expandMacros } from "./macros";
export { estimateTokens } from "./tokens";
export { cardExcerpt, cardsFound, EXCERPT_RULE, tagFound } from "./excerpt";
export { noWallpaper, backdropWrites, newPicture, CLEARED_BACKDROP } from "./backdrop";
export {
  wayOf,
  applied,
  levelOf,
  factsBudget,
  loreBudget,
  passageBudget,
  outlookEntry,
  standInPassages,
  BUILT_IN,
  LEVELS,
  REPLY_ROOM,
  FIELDS,
  REMINDER_FIELDS,
} from "./ways";
export { replyReserve, replyCeiling } from "./reserve";
export {
  turnShape,
  savedVersion,
  continueJoiner,
  liveJoiner,
  foldAgain,
  turnOutcome,
  turnPerf,
  unansweredMeta,
  titleGiven,
  turnContext,
  joinsTurn,
} from "./service";
export { outlookWithoutAi } from "./outlook";
export * from "./defaults";
export { CONTINUE_INSTRUCTION, ROLE_REMINDER, autoTitle } from "./chat";
export type { PromptPayload, PromptStats, ChatInput, PromptMemory, PromptLoreEntry, GreetingCard } from "./chat";
export type { MemoryPlan, KnownFact } from "./memoryChanges";
export type { CardField, CardProgress, CardEnd, CardFailure, BriefRefusal } from "./cardJob";
export type { Length, Level, ReminderFields, WayFields, PlayStyles, PlayOverrides, Parts } from "./ways";
export type { ReserveModel, Ceiling } from "./reserve";
export type { TurnMessage, TurnShape, CeilingCut, TurnOutcome, TurnPerf, TurnContext } from "./service";
export type { OutlookStory, OutlookConversation, Reading } from "./outlook";
export type { Searched } from "./excerpt";
export type { BackdropRow, BackdropFields, BackdropWrites } from "./backdrop";
