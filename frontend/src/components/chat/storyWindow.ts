import type { Message } from "@/types";

/** How many messages are drawn at first, and more each time more are asked for. */
export const DRAWN = 100;

/** The part of a story the page draws, by the positions of its first and last messages: positions
 *  stay those of their messages as others come after them or go. `first` null: the last DRAWN
 *  messages. `last` null: the window reaches the story's end and follows it, a message that comes
 *  being drawn with the rest. */
export type Span = { first: number | null; last: number | null };

/** Where a span falls among `messages`, in the story's order: drawn from `from` up to, not including,
 *  `to`. `atEnd` while the story's last message is drawn. `held` once `first` names a message the
 *  story still reaches; otherwise the window starts at the last DRAWN, as with `first` null. */
export function rangeOf(messages: readonly Message[], span: Span): { from: number; to: number; atEnd: boolean; held: boolean } {
  const count = messages.length;
  const found = span.first === null ? -1 : messages.findIndex((m) => m.position >= span.first!);
  const held = found >= 0;
  const from = held ? found : Math.max(0, count - DRAWN);
  let to = count;
  if (span.last !== null) {
    const last = span.last;
    to = messages.findLastIndex((m) => m.position <= last) + 1;
    // A window whose end is gone from before its start: the story was cut under it elsewhere.
    if (to <= from) to = Math.min(count, from + DRAWN);
  }
  return { from, to, atEnd: to >= count, held };
}

/** DRAWN messages from the one at `from`, following the end if they reach it. */
function spanFrom(messages: readonly Message[], from: number): Span {
  const to = Math.min(messages.length, from + DRAWN);
  return { first: messages[from].position, last: to >= messages.length ? null : messages[to - 1].position };
}

/** The first DRAWN messages. */
export function fromStart(messages: readonly Message[]): Span {
  return spanFrom(messages, 0);
}

/** DRAWN messages with the one at `index` in their middle; near the end, the last DRAWN. */
export function around(messages: readonly Message[], index: number): Span {
  return spanFrom(messages, Math.max(0, Math.min(index - DRAWN / 2, messages.length - DRAWN)));
}

/** The span cut to the story's last DRAWN messages, once it reaches the end with more drawn: for a view
 *  that follows the end at the story's foot, under which nothing drawn above is being read. Any other
 *  span is given back as it is. */
export function lastDrawn(messages: readonly Message[], span: Span): Span {
  const { from, to, atEnd } = rangeOf(messages, span);
  if (!atEnd || to - from <= DRAWN) return span;
  return { first: messages[messages.length - DRAWN].position, last: null };
}

/** The span with DRAWN more messages before it, its end where it was. */
export function withEarlier(messages: readonly Message[], span: Span): Span {
  const { from } = rangeOf(messages, span);
  return { first: messages[Math.max(0, from - DRAWN)].position, last: span.last };
}

/** The span with DRAWN more messages after it, following the end once it reaches it. */
export function withLater(messages: readonly Message[], span: Span): Span {
  const { from, to } = rangeOf(messages, span);
  const end = Math.min(messages.length, to + DRAWN);
  return { first: messages[from].position, last: end >= messages.length ? null : messages[end - 1].position };
}
