/** What the host counted of a reply's prompt, against what the edition's engine estimated it at: the
 *  last reply of a conversation, its `meta.usage` and its `meta.context`, read as the edition keeps
 *  them. No model is asked. */
import { data } from "@/data/anna/index";
import { amount } from "@/data/anna/model";
import type { PlainStep } from "../steps";
import { isObject } from "./shared";

export const usageVsEstimateStep: PlainStep = {
  name: "usageVsEstimate",
  input: "Conversation id",
  run: async (input?: string) => {
    const conversation = input?.trim();
    if (!conversation) throw new Error("No conversation id was typed.");
    const { messages = [] } = await data.conversations.get(conversation);
    const reply = messages.findLast((message) => message.role === "assistant") ?? null;
    const usage = isObject(reply?.meta.usage) ? reply.meta.usage : null;
    const context = isObject(reply?.meta.context) ? reply.meta.context : null;
    const counted = amount(usage?.prompt);
    const estimated = amount(context?.used_tokens);
    return {
      conversation, reply: reply && { id: reply.id, position: reply.position }, usage, context, counted, estimated,
      ratio: counted !== null && estimated ? Math.round((counted / estimated) * 1_000) / 1_000 : null,
    };
  },
};
