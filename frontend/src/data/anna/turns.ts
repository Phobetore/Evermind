import type { DataSource } from "../contract";
import { unavailable } from "./pending";
import { revision } from "./story";

// Provisional: this edition answers with no model yet, so nothing is ever being written. What
// the interface still asks for is the revision of the story, which tells it when another device
// has changed the conversation. The plan that brings the model replaces this file.

export const turns: DataSource["turns"] = {
  start: unavailable,
  // Nothing is being written, so what is followed has already ended.
  follow: async (_conversationId, onEvent) => onEvent({ end: true }),
  stop: unavailable,
  state: async (conversationId, asking) => ({
    running: false,
    outcome: null,
    // Null for a conversation that is not there, as `get` has it.
    revision: await revision(conversationId, asking),
  }),
  impersonate: unavailable,
};
