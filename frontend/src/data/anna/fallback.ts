import type { Listed } from "./catalog";

/** What the host's list said of our model (`DEFAULT_MODEL`) on 27 December 2026, for a page that has no list to go by:
 *  the host gives none, or not in time. It grows old, as prices and sizes move: it says ahead what an action will
 *  take and bounds what is asked, and nothing that was taken is ever counted by it. To write it again, read the list
 *  once and copy the entry. */
export const FALLBACK: Readonly<Listed & { price_in: number; price_out: number }> = {
  name: "Qwen3.8 Flash", price_in: 57.47, price_out: 180.08, window: 1_048_576, output: 131_072,
};
