import type { Listed } from "./catalog";

/** What the host's list said of our model (`DEFAULT_MODEL`) on 27 December 2026, for a page that has no list to go by:
 *  the host gives none, or not in time. It grows old, as prices and sizes move: it says ahead what an action will
 *  take and bounds what is asked, and nothing that was taken is ever counted by it. To write it again, read the list
 *  once and copy the entry. */
export const FALLBACK: Readonly<Listed & { price_in: number; price_out: number }> = {
  name: "Qwen3.8 Flash", price_in: 57.47, price_out: 180.08, window: 1_048_576, output: 131_072,
};

/** What the host took on 2 January 2027 for a million tokens our model had just read, where it took `price_in` for those it
 *  read for the first time. Its list does not say it. To work it out again: send a prompt of some thousands of tokens twice
 *  within a minute, and read what the second took (`credits`), what it read (`input_tokens`), and how much of that again
 *  (`cache_read_tokens`), in the frame `context`; take from the first what the rest was read for and what was written for,
 *  and divide by the last. The probe has a step for it (`cacheShare`). */
export const FALLBACK_AGAIN = 6.0;
