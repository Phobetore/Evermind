import { rewrittenMeta } from "@/engine/service";
import type { Message } from "@/types";
import type { DataSource } from "../contract";
import { DataError } from "../errors";
import { branch } from "./conversations";
import { checkWritable, refused, wholeNumber } from "./input";
import { rewind } from "./memories";
import { stopBeforeRemoving } from "./turns";
import { cut, edit, locate, read, storable, stored, type StoredMessage, shown } from "./story";

/** Pydantic's sentence for `active_index: int = Field(ge=0)`. */
const NOT_NEGATIVE = "Input should be greater than or equal to 0";

/** The message `id` at `position` on a fresh read of the story, or null when another window has
 *  cut it away meanwhile: the memory is then left alone, and the change of the story refuses.
 *  `newest` is told by the root, not by the last message read: a story whose last page is gone
 *  reads without its end. */
async function freshAt(conversationId: string, id: string, position: number): Promise<{ message: Message; newest: boolean } | null> {
  const got = await read(conversationId);
  const message = got?.messages.find((m) => m.id === id);
  if (!got || message?.position !== position) return null;
  return { message, newest: position === got.story.last_position };
}

/** Whether showing variant `chosen` of the message at `position` takes the memory back before it:
 *  only for the story's newest message, wherever it is kept, past the greeting, shown in other
 *  words than it is now. An edit is left out on purpose: a typo put right would undo every pass since. */
async function rereads(conversationId: string, id: string, position: number, chosen: number | null): Promise<Message | null> {
  if (chosen === null || position <= 0) return null;
  const fresh = await freshAt(conversationId, id, position);
  if (!fresh?.newest) return null;
  // Read through `shown`: an index out of range is refused by the edit, before anything is written.
  const now = fresh.message;
  return chosen < now.variants.length && chosen !== now.active_index ? now : null;
}

/** The messages of a story, by their identifier, as the routes of `/api/messages` treat them. The
 *  memory is taken back before the story changes, and the change is noted in the story's root for
 *  a memory that read it meanwhile. Stopped between the two, the story is as it was and the memory
 *  has let go of every pass after the message: asked again, the cut puts both right; otherwise the
 *  next pass reads the newest 40 turns only (MAX_TURNS_PER_RUN), and what the memory let go before
 *  them is not read again. */
export const messages: DataSource["messages"] = {
  /** With `content`, `active_index` names the variant the words go into, which is then shown, and
   *  loses the marks that say how the model's words ended there. */
  async update(id, changes) {
    checkWritable(changes);
    const asked = changes.active_index ?? null;
    const chosen = asked === null ? null : wholeNumber(asked);
    if (chosen !== null && chosen < 0) throw refused(NOT_NEGATIVE);
    const { conversationId, position } = await locate(id);
    const change = (message: StoredMessage): StoredMessage => {
      // The variants and the index as they are shown: an index the row holds out of the list is
      // the last, as the server reads it.
      const now = shown(message, conversationId);
      const index = chosen ?? now.active_index;
      if (index >= now.variants.length) {
        throw new DataError("Variant index out of range.", { kind: "variant_out_of_range", status: 400 });
      }
      const variants = [...now.variants];
      if (typeof changes.content !== "string") return { ...message, variants, active_index: chosen ?? message.active_index };
      variants[index] = changes.content;
      return { ...message, variants, active_index: chosen ?? message.active_index, meta: rewrittenMeta(message.meta, index) };
    };
    const newest = await rereads(conversationId, id, position, chosen);
    if (newest) {
      // An edit the story would refuse for its size must not have taken the memory back first.
      if (!storable({ ...change(stored(newest)), id, position })) {
        throw new DataError("Too large to be kept.", { kind: "value_too_large", resource: "message" });
      }
      await rewind(conversationId, position - 1, { ifRead: true });
    }
    return edit(conversationId, id, position, change);
  },
  // A branch is a new conversation: it is made where conversations are.
  branch,
  /** The message and everything after it. A message another window has cut away meanwhile leaves
   *  the memory as it is: the cut then refuses, and nothing has changed. */
  async removeFrom(id) {
    const { conversationId, position } = await locate(id);
    // A reply being written ends first, as the server ends it before it cuts the story.
    await stopBeforeRemoving(conversationId);
    if (await freshAt(conversationId, id, position)) await rewind(conversationId, position - 1);
    await cut(conversationId, id, position);
  },
};
