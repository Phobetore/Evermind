// The engine's only door: what the rest of the application may call. The cases of
// backend/tests/cases/ reach every function it offers.

export {
  buildChatPayload,
  matchLore,
  selectFacts,
  activeContent,
  isOutOfCharacter,
  speakingName,
  openingGreetings,
  openingVariant,
  splitExamples,
  stripThought,
  trimReply,
  joinContinuation,
  continuationSettled,
} from "./chat";
export { keyMatches, stripDecorators } from "./lorebook";
export {
  buildImpersonatePayload,
  buildExtractionPayload,
  buildConsolidationPayload,
  consolidationGroups,
  buildCardPayload,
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
export { cleanCardDraft, withRoomForACard, cardFieldsAfter } from "./cardDraft";
export { substitute, substituteOriginal, hasOriginalMacro, expandMacros } from "./macros";
export { estimateTokens } from "./tokens";
export { cutRepeat, cutBeforeRepeat, repeatWords } from "./repeats";
export { cardExcerpt, cardsFound, EXCERPT_RULE, fold, tagFound } from "./excerpt";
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
export { replyReserve } from "./reserve";
export { outlookWithoutAi } from "./outlook";
export * from "./defaults";
export { CONTINUE_INSTRUCTION, ROLE_REMINDER, TITLE_NUMBER, autoTitle, branchTitle } from "./chat";
export type { PromptPayload, PromptStats, ChatInput, PromptMemory, PromptLoreEntry, GreetingCard } from "./chat";
export type { MemoryPlan, KnownFact } from "./memoryChanges";
export type { Length, Level, ReminderFields, WayFields, PlayStyles, PlayOverrides, Parts } from "./ways";
export type { ReserveModel } from "./reserve";
export type { OutlookStory, OutlookConversation, Reading } from "./outlook";
export type { Searched } from "./excerpt";
export type { BackdropRow, BackdropFields, BackdropWrites } from "./backdrop";
